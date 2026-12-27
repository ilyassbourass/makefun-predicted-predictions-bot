// Live prediction-market bot for predicted-predictions-week-01 (Node 22+, stdlib only).
// Venue: https://api.predicted.gg binary YES contracts (asset_class "prediction",
// TIF gtc, cash-funded in full, no leverage). predicted.gg serves no quotes, so
// mids come from Polymarket's public books (no key); PRICE_FEED_URL overrides.
//
// Contract selection (when TRADE_SYMBOLS is unset): once a day, up to 8 open
// Polymarket YES contracts, most-traded first, mid in [0.15, 0.85], spread <= 0.05,
// ending at least 8 days out (so picks stay unresolved through the race and count
// at mark on the deadline). Held contracts keep trading after repick days.
//
// Strategy (buy YES or flat):
//   - Momentum: fast MA (4 ticks) vs slow MA (12) at 60s polls; diff > +0.4% buys
//     up to 8% of equity in that contract (single order <= 20% equity, venue cap 25%);
//     diff <= 0 sells the position. Cash check before every buy; total deployed <= 60%.
//   - Exits: -30% contract stop, +35% take-profit (relative to entry mid), daily halt.
//   - Probes: if no race order for 10h, one tiny $150 buy on the flattest picked
//     contract (mid nearest 0.5) so the >=10 window-fills gate holds in dead tape;
//     probe exits at +8% / -12% / 12h.
// Risk: UTC daily loss halt at -2% of day-start equity (no new buys, flatten attempts);
//   no entries after RACE_END-12h; flatten attempts from RACE_END-30min; exit at RACE_END.
// Tags: "mf1.<commit8>.<n>", commit8 from `git rev-parse HEAD` at startup (env wins),
//   n persisted to bot-state.json BEFORE each POST. Key: CT_API_KEY env only.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ASSET_CLASS = 'prediction';
const TIF = 'gtc';
const RACE_START = Date.parse(process.env.RACE_START || '2026-12-26T23:47:00Z');
const RACE_END = Date.parse(process.env.RACE_END || '2027-01-02T23:47:00Z');
const ENTRY_CUTOFF_MS = 12 * 3600_000;
const FLATTEN_MS = 30 * 60_000;
const SIGNAL_THRESHOLD = 0.004;
const TARGET_FRAC = 0.08;
const MAX_ORDER_FRAC = 0.20;
const MAX_DEPLOYED_FRAC = 0.60;
const STOP_FRAC = -0.30;
const TAKE_PROFIT_FRAC = 0.35;
const PROBE_USD = 150;
const PROBE_IDLE_MS = 10 * 3600_000;
const DAILY_HALT_FRAC = -0.02;
const TRADED_SUFFIX = '_YES.POLYMARKET';
const PICKS = 8;
const DAY_MS = 86_400_000;

const here = dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const STATE_PATH = join(here, 'bot-state.json');

function loadState() {
  try {
    if (existsSync(STATE_PATH)) {
      const s = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
      return { seq: s.seq | 0, entries: s.entries || {}, lastOrderAt: s.lastOrderAt || 0, probes: s.probes || {}, dayKey: s.dayKey || '', dayStartEquity: s.dayStartEquity || 0, haltedDay: s.haltedDay || '' };
    }
  } catch { /* fresh */ }
  return { seq: 0, entries: {}, lastOrderAt: 0, probes: {}, dayKey: '', dayStartEquity: 0, haltedDay: '' };
}
function saveState(st) { writeFileSync(STATE_PATH, JSON.stringify(st)); }
function resolveCommit8() {
  const env = (process.env.RACE_COMMIT8 || process.env.COMMIT8 || '').trim().toLowerCase();
  if (/^[0-9a-f]{8}$/.test(env)) return env;
  const head = execFileSync('git', ['-C', resolve(here, '..'), 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(head)) throw new Error('git HEAD is not a full sha');
  return head.slice(0, 8);
}
async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init, signal: AbortSignal.timeout(30_000),
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${apiKey}`, ...(init.headers || {}) },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}
async function fetchJson(url, init = {}) {
  const res = await fetch(url, { ...init, headers: { accept: 'application/json', ...(init.body ? { 'content-type': 'application/json' } : {}), ...(init.headers || {}) }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}
function log(msg) { console.log(`[${new Date().toISOString()}] ${msg}`); }
function utcDay(now) { return new Date(now).toISOString().slice(0, 10); }

// predicted.gg symbol for one side of a Polymarket market, from its slug the way
// the venue names it (token id only disambiguates over-long names).
function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}
async function findContracts(symbols) {
  const wanted = new Set(symbols); const found = new Map();
  const list = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));
  for (let offset = 0; offset < 500 && found.size < wanted.size; offset += 100) {
    const markets = await fetchJson(`https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`);
    for (const m of markets) {
      const tokens = list(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      for (const [i, side] of ['YES', 'NO'].entries()) {
        const symbol = contractSymbol(m.slug, side, tokens[i]);
        if (wanted.has(symbol)) found.set(symbol, { symbol, token: tokens[i], volume: Number(m.volume24hr) || 0, endsAt: Date.parse(m.endDate) });
      }
    }
    if (markets.length < 100) break;
  }
  return found;
}
async function fetchBooks(tokens) {
  const books = new Map();
  if (!tokens.length) return books;
  const docs = await fetchJson('https://clob.polymarket.com/books', { method: 'POST', body: JSON.stringify(tokens.map((t) => ({ token_id: t }))) });
  for (const doc of docs) {
    const bids = (doc.bids || []).map((l) => Number(l.price)).filter(Number.isFinite);
    const asks = (doc.asks || []).map((l) => Number(l.price)).filter(Number.isFinite);
    if (bids.length && asks.length) { const bid = Math.max(...bids), ask = Math.min(...asks); books.set(doc.asset_id, { bid, ask, mid: (bid + ask) / 2 }); }
  }
  return books;
}
async function pickContracts(state) {
  const listed = []; let cursor = '';
  do {
    const page = await apiJson(state.baseUrl, state.apiKey, `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    for (const i of page.items || []) if (i.tradable && !i.close_only && String(i.symbol).endsWith(TRADED_SUFFIX)) listed.push(i.symbol);
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor);
  if (!listed.length) return [];
  const contracts = [...(await findContracts(listed)).values()]
    .filter((c) => c.endsAt > Date.now() + 8 * DAY_MS).sort((a, b) => b.volume - a.volume);
  const books = await fetchBooks(contracts.map((c) => c.token));
  const picks = contracts.filter(({ token }) => {
    const b = books.get(token);
    return b && b.mid >= 0.15 && b.mid <= 0.85 && b.ask - b.bid <= 0.05;
  }).slice(0, PICKS);
  for (const c of picks) state.tokens.set(c.symbol, c.token);
  return picks.map((c) => c.symbol);
}
async function currentSymbols(state, positions) {
  if (state.symbols.length) return state.symbols;
  if (Date.now() >= state.nextPick) {
    try {
      const picks = await pickContracts(state);
      if (picks.length) { state.picks = picks; state.nextPick = Date.now() + DAY_MS; log(`picked ${picks.length}: ${picks.join(', ')}`); }
      else log('no contract picked yet; retrying next cycle');
    } catch (e) { log(`picking failed, retry next cycle: ${e.message}`); }
  }
  const held = [...positions].filter(([s, p]) => p.qty > 0 && s.endsWith(TRADED_SUFFIX)).map(([s]) => s);
  return [...new Set([...held, ...state.picks])];
}
async function fetchPrices(state, symbols) {
  const unknown = symbols.filter((s) => !state.tokens.has(s));
  if (unknown.length && Date.now() >= state.nextLookup) {
    for (const [sym, c] of await findContracts(unknown)) state.tokens.set(sym, c.token);
    state.nextLookup = Date.now() + 900_000;
  }
  const known = symbols.filter((s) => state.tokens.has(s));
  const books = await fetchBooks(known.map((s) => state.tokens.get(s)));
  const prices = new Map(); const spreads = new Map();
  for (const s of known) { const b = books.get(state.tokens.get(s)); if (b) { prices.set(s, b.mid); spreads.set(s, b.ask - b.bid); } }
  return { prices, spreads };
}
function ma(xs) { return xs.reduce((a, b) => a + b, 0) / xs.length; }
function signalOf(hist) {
  if (hist.length < 12) return null;
  const diff = (ma(hist.slice(-4)) - ma(hist.slice(-12))) / ma(hist.slice(-12));
  return diff > SIGNAL_THRESHOLD ? 1 : diff < -SIGNAL_THRESHOLD ? -1 : 0;
}
async function sendOrder(state, order) {
  state.persist.seq += 1;
  saveState(state.persist);
  order.client_order_id = `mf1.${state.commit8}.${state.persist.seq}`;
  const acc = await apiJson(state.baseUrl, state.apiKey, '/v1/orders', { method: 'POST', body: JSON.stringify(order) });
  state.persist.lastOrderAt = Date.now(); saveState(state.persist);
  log(`${order.side} ${order.notional || order.qty} ${order.symbol} id=${order.client_order_id} ${acc.order?.status || 'accepted'}`);
  return acc;
}
async function stepInner(state) {
  const now = Date.now();
  if (now >= RACE_END) { log('race end reached; exiting'); state.done = true; return; }
  if (now < RACE_START) { log('before race start; waiting'); return; }
  const p = state.persist;
  const [account, posList] = await Promise.all([
    apiJson(state.baseUrl, state.apiKey, '/v1/account'),
    apiJson(state.baseUrl, state.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity || 0); const cash = Number(account.cash || 0);
  if (!(equity > 0)) throw new Error('equity unavailable');
  const day = utcDay(now);
  if (p.dayKey !== day) { p.dayKey = day; p.dayStartEquity = equity; if (p.haltedDay !== day) p.haltedDay = ''; saveState(p); }
  const halted = p.haltedDay === day || (p.dayStartEquity > 0 && equity / p.dayStartEquity - 1 <= DAILY_HALT_FRAC);
  if (halted && p.haltedDay !== day) { p.haltedDay = day; saveState(p); log(`daily loss halt (equity ${equity}); no new buys today`); }
  const positions = new Map((posList.items || []).map((x) => [String(x.symbol), { qty: Number(x.qty || 0), qtyText: String(x.qty || '0'), avg: Number(x.avg_cost || 0) || null }]));
  const symbols = await currentSymbols(state, positions);
  if (!symbols.length) { log('no symbols yet'); return; }
  let prices, spreads;
  try { ({ prices, spreads } = await fetchPrices(state, symbols)); } catch (e) { log(`price source failed, cycle skipped: ${e.message}`); return; }
  const deployed = [...positions.entries()].reduce((sum, [s, pos]) => sum + Math.max(0, pos.qty) * (prices.get(s) || pos.avg || 0), 0);
  const entriesAllowed = now < RACE_END - ENTRY_CUTOFF_MS && !halted;
  let probeUsed = false;
  for (const symbol of symbols) {
    const price = prices.get(symbol);
    if (!price) continue;
    const pos = positions.get(symbol) || { qty: 0, qtyText: '0', avg: null };
    const last = state.history.get(symbol);
    const hist = last && now - last.at <= 4 * state.pollSec * 1000 ? last.prices : [];
    hist.push(price); if (hist.length > 32) hist.shift();
    state.history.set(symbol, { at: now, prices: hist });
    if (pos.qty > 0 && !p.entries[symbol]) p.entries[symbol] = { price: pos.avg || price, at: now, probe: false };
    const entry = p.entries[symbol];
    const ret = entry ? price / entry.price - 1 : 0;
    const sig = signalOf(hist);
    const exitReason = !entry ? null
      : entry.probe ? (ret >= 0.08 || ret <= -0.12 || now - entry.at > 12 * 3600_000 ? 'probe-exit' : null)
      : ret <= STOP_FRAC ? 'stop' : ret >= TAKE_PROFIT_FRAC ? 'take-profit' : null;
    const wantFlat = exitReason || halted || now >= RACE_END - FLATTEN_MS || (!entry?.probe && (sig === 0 || sig === -1));
    if (pos.qty > 0 && wantFlat) {
      try {
        await sendOrder(state, { symbol, asset_class: ASSET_CLASS, side: 'sell', type: 'market', qty: pos.qtyText, time_in_force: TIF });
        delete p.entries[symbol]; saveState(p);
      } catch (e) { log(`${symbol} flatten refused: ${e.message}`); }
      continue;
    }
    if (!entriesAllowed) continue;
    if (sig === 1) {
      const currentValue = Math.max(0, pos.qty) * price;
      const delta = Math.min(equity * TARGET_FRAC - currentValue, cash, equity * MAX_ORDER_FRAC, Math.max(0, equity * MAX_DEPLOYED_FRAC - deployed));
      if (delta > equity * 0.01) {
        try {
          await sendOrder(state, { symbol, asset_class: ASSET_CLASS, side: 'buy', type: 'market', notional: delta.toFixed(2), time_in_force: TIF });
          if (!pos.qty) p.entries[symbol] = { price, at: now, probe: false };
          saveState(p);
        } catch (e) { log(`${symbol} buy refused: ${e.message}`); }
      }
      continue;
    }
    if (pos.qty === 0 && !probeUsed && now - (p.lastOrderAt || 0) > PROBE_IDLE_MS && (spreads.get(symbol) ?? 1) <= 0.05 && price >= 0.2 && price <= 0.8) {
      try {
        await sendOrder(state, { symbol, asset_class: ASSET_CLASS, side: 'buy', type: 'market', notional: PROBE_USD.toFixed(2), time_in_force: TIF });
        p.entries[symbol] = { price, at: now, probe: true }; p.probes[symbol] = now; saveState(p); probeUsed = true;
        log(`${symbol} exploratory probe opened`);
      } catch (e) { log(`${symbol} probe refused: ${e.message}`); }
    }
  }
}
async function main() {
  const apiKey = (process.env.CT_API_KEY || '').trim();
  if (!apiKey) throw new Error('CT_API_KEY env required (set locally by launcher, never commit)');
  const state = {
    baseUrl: process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg',
    apiKey, commit8: resolveCommit8(), done: false,
    symbols: (process.env.TRADE_SYMBOLS || '').split(',').map((s) => s.trim()).filter(Boolean),
    pollSec: Math.max(10, Number(process.env.POLL_INTERVAL_SEC || 60)),
    history: new Map(), persist: loadState(), picks: [], nextPick: 0, tokens: new Map(), nextLookup: 0,
  };
  log(`predictions bot start commit8=${state.commit8} seq0=${state.persist.seq} mode=${state.symbols.length ? 'fixed ' + state.symbols.join(',') : 'daily picks'} window=${new Date(RACE_START).toISOString()}..${new Date(RACE_END).toISOString()}`);
  const once = process.env.ONCE === '1';
  while (!state.done) {
    try { await stepInner(state); } catch (e) { log(`cycle error: ${e.message}`); }
    if (once) break;
    await new Promise((r) => setTimeout(r, state.pollSec * 1000));
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
