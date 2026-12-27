// Sandbox entrypoint for predicted-predictions-week-01 (program/v1, Node 22, standard library only).
// Copies PREDICTED.json from the repository root (/bot) to /output/PREDICTED.json.
// Live trading runs on your own infrastructure using starter/node/bot.mjs or starter/python/main.py;
// this sandbox runs with no network and env_secrets: false.

import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(OUTPUT_DIR, { recursive: true });
try {
  const bindFile = join(BOT_DIR, 'PREDICTED.json');
  const bindData = JSON.parse(readFileSync(bindFile, 'utf8')) as { handle?: unknown; order?: unknown };
  if (typeof bindData.handle !== 'string' || bindData.handle.length === 0 || !bindData.order) {
    throw new Error('PREDICTED.json is missing its agent handle or bind order');
  }
  copyFileSync(bindFile, join(OUTPUT_DIR, 'PREDICTED.json'));
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}
