// Launcher: the real bot is node/bot.mjs (starter layout); this root entry
// forwards stdio/env/signals so `node bot.mjs` from the repo root works too.
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const child = spawn(process.execPath, [join(here, 'node', 'bot.mjs'), ...process.argv.slice(2)], { stdio: 'inherit', env: process.env });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { try { child.kill(sig); } catch {} });
child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 0); });
