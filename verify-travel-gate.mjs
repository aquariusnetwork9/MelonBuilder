/**
 * STRAIGHT-LINE HOPS ARE FOR MISSING CHUNKS ONLY.
 *
 * `walkTowardUntilLoaded` walks to a waypoint 32 blocks along the straight line to the target, at
 * the bot's own Y. That is safe across an open quartz floor, where every such point is standable —
 * and it is exactly wrong on a walkway network, where the point between two catwalks is thin air.
 * A* reports no route, the hop closes no ground, and the trip is abandoned before it starts:
 * "stopped closing ground after 1 hop(s)", 5 times in 4 targets, on the 2026-08-13 section test.
 *
 * The block driver had the guard and placed 2,950 walkway blocks at a 100% hit rate, walking, on the
 * same site the same night the hopper pass could not cross it. Same world, same catwalks, one
 * missing condition — the third time this month a fix landed in one driver and not its siblings
 * (see verify-movements.mjs for the last one). So it stops being something to remember.
 *
 * The rule: any call to walkTowardUntilLoaded must be guarded by !isPositionLoaded on the SAME
 * target. If the chunk is already here, there is nothing to fetch — use the pathfinder.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = new URL('./src/', import.meta.url).pathname.replace(/^\//, '');

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...walk(path));
    else if (entry.endsWith('.ts')) out.push(path);
  }
  return out;
}

/** Blank comments but keep line count, so reported lines still point at the source. */
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''));
}

let failed = 0;
let checked = 0;
const pass = (m) => console.log(`  ok   ${m}`);
const fail = (m) => {
  console.log(`  FAIL ${m}`);
  failed += 1;
};

console.log('[every straight-line hop is gated on the chunk actually being missing]');

for (const file of walk(ROOT)) {
  const shown = file.replace(/\\/g, '/').split('/src/')[1];
  // world.ts DEFINES the helper; it is the callers that must gate.
  if (shown === 'world.ts') continue;
  const lines = stripComments(readFileSync(file, 'utf8'));

  lines.forEach((line, i) => {
    if (!/await walkTowardUntilLoaded\(/.test(line)) return;
    checked += 1;
    // The guard is the `if (...)` this call sits inside — look back far enough to cover a
    // multi-line condition, and stop at the previous statement so a neighbouring gate can't vouch.
    const before = lines.slice(Math.max(0, i - 14), i).join('\n');
    const cond = before.slice(before.lastIndexOf('if ('));
    if (/!isPositionLoaded\(/.test(cond)) {
      pass(`${shown}:${i + 1} hops only when the chunk is missing`);
    } else {
      fail(
        `${shown}:${i + 1} hops toward a target whose chunk may already be loaded — ` +
          'on a walkway this aims at thin air and abandons the trip',
      );
    }
  });
}

console.log('\n[every pathfinder.goto has a deadline, not just a think budget]');
/**
 * `thinkTimeout` bounds the SEARCH. It does nothing about the WALK: once A* returns a path, `goto`
 * resolves only when the bot arrives, and if it never arrives the promise never settles — no error,
 * no log line, no progress, until the ten minute stall watchdog recycles the pass.
 *
 * The chest pass shipped without one and it read as a pathfinding bug for weeks. Live on 2026-08-13,
 * bot_5 logged "the bot is holding 880" and then nothing for five minutes, standing on a block it
 * had just placed. There are many ways to never arrive on this site — nudged by another bot, the
 * route invalidated by a block placed underneath, a goal cell someone else filled, oscillating on a
 * one-block step — and none of them should cost a pass.
 */
let gotos = 0;
let unbounded = 0;
for (const file of walk(ROOT)) {
  const shown = file.replace(/\\/g, '/').split('/src/')[1];
  const lines = stripComments(readFileSync(file, 'utf8'));
  lines.forEach((line, i) => {
    if (!/pathfinder\??\.goto\(/.test(line)) return;
    gotos += 1;
    // A deadline is a Promise.race or a withTimeout near the call — and it can sit on EITHER side of
    // it. inventory.ts assigns the goto to a variable and races it two lines later, which an
    // upward-only window reported as unbounded. A checker that cries wolf gets ignored, and this one
    // guards a failure mode that costs a whole pass in silence.
    const window = lines.slice(Math.max(0, i - 6), i + 7).join('\n');
    if (/Promise\.race\(|withTimeout\(/.test(window)) {
      pass(`${shown}:${i + 1} races the walk against a deadline`);
    } else {
      unbounded += 1;
      failed += 1;
      fail(`${shown}:${i + 1} awaits goto with no deadline — if the bot never arrives, the pass hangs silently`);
    }
  });
}
console.log(`  ${gotos} goto site(s), ${unbounded} unbounded`);

console.log(`\n${checked} hop site(s) checked — ${failed === 0 ? 'all gated' : `${failed} FAILED`}`);
process.exit(failed === 0 ? 0 : 1);
