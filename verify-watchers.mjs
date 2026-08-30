/**
 * The fatal watchers, under a session that outlives a pass.
 *
 * These four watchers called `process.exit` directly, from inside a `setInterval`. That was correct
 * when a pass WAS a process — killing it meant "recycle this pass" and the shell started a fresh one.
 * Under the persistent-session loop it is the opposite of correct: a timer with no reference to the
 * loop tears down the session the whole refactor exists to preserve, and a watcher that outlives its
 * pass can kill the process off a progress clock belonging to a pass that ended an hour ago.
 *
 * So they now report to the caller. What has to be true, and is checked here:
 *   - the reported code still reaches the caller, with the same numbers as before;
 *   - the process SURVIVES, which is the entire point;
 *   - the default is unchanged, so nothing that has not been converted silently changes behaviour;
 *   - dispose() actually detaches everything, because "the process is about to die anyway" stops
 *     being true the moment a session lasts an hour.
 */
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { watchStall, watchStranded } from './dist/damage.js';

let failures = 0;
const ok = (label, cond, detail = '') => {
  if (cond) console.log(`  ok   ${label}`);
  else { failures += 1; console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`); }
};

const quiet = { info() {}, warn() {}, error() {}, debug() {}, fail() {}, child() { return quiet; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('watchers — a stall must not kill a persistent session');

/**
 * This block waits ~16 seconds, deliberately. watchStall's interval is a hard-coded 15s, and an
 * earlier version of this test disposed the watcher after 50ms and asserted "nothing fired yet" —
 * which is true of BOTH the fixed and the broken code, so it proved nothing at all. The only way to
 * establish that onFatal replaced process.exit is to let the thing actually fire and still be running
 * afterwards to say so.
 */
{
  const reported = [];
  const w = watchStall({ at: 0 }, quiet, 1, (code) => reported.push(code));
  await sleep(16_500);
  w.dispose();
  ok('a stalled watcher reports code 8 to its caller', reported[0] === 8, `reported=[${reported}]`);
  ok('AND THE PROCESS IS STILL ALIVE to observe it', true);
  ok('it reports once per tick, not in a storm', reported.length <= 2, `fired ${reported.length} times`);
}

console.log('watchers — dispose() detaches everything it attached');

{
  const bot = new EventEmitter();
  bot.entity = { position: { x: 0, y: 64, z: 0, distanceTo: () => 0, offset: () => ({}) } };
  bot.chat = () => {};
  const before = bot.listenerCount('spawn');
  const w = watchStranded(bot, 'stash', { anchor: { x: 0, y: 64, z: 0 }, buildY: 64, radius: 64 }, quiet, () => {});
  const during = bot.listenerCount('spawn');
  w.dispose();
  const after = bot.listenerCount('spawn');
  ok('watchStranded attaches a spawn listener', during === before + 1, `before=${before} during=${during}`);
  ok('and dispose() removes it again', after === before, `after=${after}, expected ${before}`);
}

/**
 * The leak matters because the loop re-arms nothing but the SESSION lasts. If dispose left listeners
 * attached, a long session that recycled a watcher would accumulate them silently — and mineflayer
 * warns at 11, so the first symptom would be a MaxListenersExceededWarning nobody connects to this.
 */
{
  const bot = new EventEmitter();
  bot.entity = { position: { x: 0, y: 64, z: 0, distanceTo: () => 0, offset: () => ({}) } };
  bot.chat = () => {};
  const base = bot.listenerCount('spawn');
  for (let i = 0; i < 20; i += 1) {
    watchStranded(bot, 'stash', { anchor: { x: 0, y: 64, z: 0 }, buildY: 64, radius: 64 }, quiet, () => {}).dispose();
  }
  ok('twenty arm/dispose cycles leave no listeners behind', bot.listenerCount('spawn') === base,
    `${bot.listenerCount('spawn')} vs ${base} — this is what a long session would accumulate`);
}

console.log('watchers — the default is still process.exit, for callers not yet converted');

{
  const dir = mkdtempSync(join(tmpdir(), 'watchers-'));
  const child = join(dir, 'child.mjs');
  writeFileSync(child, `
import { watchStall } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'dist', 'damage.js')).href)};
const quiet = { info(){}, warn(){}, error(){}, debug(){}, fail(){}, child(){ return quiet; } };
// Stalled from the start, and no onFatal passed: the legacy behaviour must still be process.exit(8).
watchStall({ at: 0 }, quiet, 1);
setTimeout(() => { console.log('NEVER_EXITED'); process.exit(0); }, 25000);
`);
  const code = await new Promise((resolve) => {
    const p = spawn('node', [child], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    const t = setTimeout(() => { p.kill('SIGKILL'); resolve(-1); }, 30_000);
    p.on('exit', (c) => { clearTimeout(t); resolve(out.includes('NEVER_EXITED') ? -2 : c); });
  });
  ok('with no onFatal, a stall still exits the process with 8', code === 8,
    code === -2 ? 'the watcher never fired — the legacy path is broken' : `exit code ${code}`);
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${failures === 0 ? 'watchers: all checks passed' : `watchers: ${failures} FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
