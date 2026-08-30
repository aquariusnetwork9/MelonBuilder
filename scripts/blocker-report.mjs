/**
 * WHAT ACTUALLY STOPS THE BOTS — aggregated, with coordinates.
 *
 * Operator, 2026-08-13: "if the log shows 500 path failures, I want to know if a block was in the
 * way, or if the chunk info failed to load. SOMETHING is causing path failures."
 *
 * That question was previously unanswerable: the drivers printed "out of reach: N" and "unreachable:
 * N", which are counts of a verdict with the evidence discarded. src/blockers.ts now records the
 * evidence per cell; this turns the pile into the answer.
 *
 * The split that matters most is the one the operator named — A BLOCK IN THE WAY versus THE CHUNK
 * NEVER ARRIVED. They look identical in a tally and have opposite fixes: one is geometry (the
 * schematic seals its own cells, or the scaffold does), the other is loading (render distance, chunk
 * pruning, or a bot that started work before the world showed up). Guessing wrong costs a day.
 *
 * Prints world coordinates. Run it locally; do not paste the output around.
 */
import { readFileSync, existsSync } from 'node:fs';

const LOG = process.env.BLOCKER_LOG ?? 'logs/blockers.jsonl';
const SINCE_HOURS = Number(process.argv[2] ?? 24);
const SHOW = Number(process.env.SHOW ?? 12);

if (!existsSync(LOG)) {
  console.log(`no ${LOG} yet — it is written as bots hit refusals; run a pass first`);
  process.exit(0);
}

const rows = [];
for (const line of readFileSync(LOG, 'utf8').split('\n')) {
  if (!line.trim()) continue;
  try { rows.push(JSON.parse(line)); } catch { /* torn last line */ }
}

const cutoff = Date.now() - SINCE_HOURS * 3600_000;
const recent = rows.filter((r) => Date.parse(r.at) >= cutoff);
if (recent.length === 0) {
  console.log(`no blockers recorded in the last ${SINCE_HOURS}h (${rows.length} older)`);
  process.exit(0);
}

console.log(`\n${recent.length} refusal(s) in the last ${SINCE_HOURS}h\n`);

const tally = (fn) => {
  const m = new Map();
  for (const r of recent) {
    const k = fn(r);
    if (k === undefined || k === null) continue;
    m.set(k, (m.get(k) ?? 0) + 1);
  }
  return [...m].sort((a, b) => b[1] - a[1]);
};

console.log('BY KIND');
for (const [k, n] of tally((r) => r.kind)) console.log(`  ${String(n).padStart(5)}  ${k}`);

/* THE question: a block in the way, or the world not loaded? */
console.log('\nBLOCK IN THE WAY vs CHUNK NOT LOADED');
let unloaded = 0;
let occupied = 0;
let noFloor = 0;
let noHeadroom = 0;
let tooFar = 0;
for (const r of recent) {
  for (const [why, n] of Object.entries(r.rejectionCounts ?? {})) {
    if (/not loaded/i.test(why)) unloaded += n;
    else if (/occupied/i.test(why)) occupied += n;
    else if (/no floor/i.test(why)) noFloor += n;
    else if (/no headroom/i.test(why)) noHeadroom += n;
    else if (/past reach|standable but/i.test(why)) tooFar += n;
  }
}
const total = unloaded + occupied + noFloor + noHeadroom + tooFar || 1;
const pct = (n) => `${((n / total) * 100).toFixed(1)}%`;
console.log(`  ${String(unloaded).padStart(7)}  ${pct(unloaded).padStart(6)}  chunk not loaded — the bot could not SEE the world there`);
console.log(`  ${String(occupied).padStart(7)}  ${pct(occupied).padStart(6)}  occupied — a block is physically in the standing spot`);
console.log(`  ${String(noFloor).padStart(7)}  ${pct(noFloor).padStart(6)}  no floor — nothing to stand on (open air)`);
console.log(`  ${String(noHeadroom).padStart(7)}  ${pct(noHeadroom).padStart(6)}  no headroom — a block at head height`);
console.log(`  ${String(tooFar).padStart(7)}  ${pct(tooFar).padStart(6)}  standable, but past the reach budget`);

/* The finding that changes what you fix: could the bot have stood somewhere and simply did not? */
const hadSpot = recent.filter((r) => (r.usableStandingSpots ?? 0) > 0);
console.log(`\nCOULD IT HAVE WORKED ANYWAY?`);
console.log(`  ${hadSpot.length} of ${recent.length} refusals had a usable standing spot within reach.`);
if (hadSpot.length > 0) {
  console.log('  -> those are NOT geometry failures. The bot had somewhere legal to stand and did not');
  console.log('     get there: a pathing/approach bug, not a sealed cell.');
}

console.log('\nWHAT IS ACTUALLY IN THE CELL');
for (const [k, n] of tally((r) => r.inCellNow).slice(0, 8)) console.log(`  ${String(n).padStart(5)}  ${k}`);

console.log('\nBY ITEM / ACCOUNT');
for (const [k, n] of tally((r) => `${r.item} / ${r.account}`).slice(0, 8)) console.log(`  ${String(n).padStart(5)}  ${k}`);

console.log(`\nWORST CELLS (coordinates — for flying to and looking at)`);
const byCell = new Map();
for (const r of recent) {
  const k = r.worldFlat;
  if (!byCell.has(k)) byCell.set(k, { n: 0, r });
  byCell.get(k).n += 1;
}
for (const [coord, { n, r }] of [...byCell].sort((a, b) => b[1].n - a[1].n).slice(0, SHOW)) {
  console.log(`  ${String(n).padStart(4)}x  ${coord.padEnd(26)} want ${String(r.item).padEnd(13)} now ${String(r.inCellNow).padEnd(13)} ${r.kind}`);
  if (r.nearestUsable) {
    const u = r.nearestUsable.at;
    console.log(`         could have stood at ${u.x} ${u.y} ${u.z} (${r.nearestUsable.distance} away) — so this is an approach failure`);
  } else {
    const faces = Object.entries(r.faces ?? {}).map(([f, b]) => `${f}=${b}`).join(' ');
    console.log(`         no usable spot. faces: ${faces}`);
  }
}
