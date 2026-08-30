/**
 * THE DESIGN AND THE BOTS MUST AGREE ABOUT REACH.
 *
 * On 2026-08-13 they did not, and it cost a day. `.env` carried the untouched default
 * PLACEMENT_REACH=4.0 while verify-scaffold.mjs validated the walkway spacing at 4.5 — the value the
 * operator had confirmed the server uses. Half a block of disagreement, silent on both sides.
 *
 * What it produced: layer 4's far row sits 3.54 blocks from a bot on the floor. At 4.5 the budget is
 * 4.00 and it builds. At 4.0 the budget is 3.50 and it FAILS BY 0.04 BLOCKS. Layers 1-3 had enough
 * slack to hide it; layer 4 collapsed to a 4% hit rate, and the same bot on the same cells went to
 * 44% the moment the value matched. Every other explanation — reach walls, inverted build order,
 * pathfinder goals, sealed cells — was chasing that four hundredths.
 *
 * The deck spacing, the band depth, the "one catwalk per band" decision and the ladder step-off pads
 * are ALL derived from the reach number. If the bots run with a different one, the geometry that was
 * proved is not the geometry that gets built — which is the same class of failure as the `bothSides`
 * divergence, arriving through a config file instead of through code.
 *
 * So: one number, one source, checked.
 */
import { readFileSync, existsSync } from 'node:fs';

let failed = 0;
const ok = (label, condition) => {
  if (condition) console.log(`  ok   ${label}`);
  else { console.log(`  FAIL ${label}`); failed += 1; }
};

console.log('\n[the reach the design assumes is the reach the bots use]');

/* What the runtime will actually use: .env, else the code default. */
let envReach = null;
if (existsSync('.env')) {
  const m = /^PLACEMENT_REACH\s*=\s*([0-9.]+)/m.exec(readFileSync('.env', 'utf8'));
  if (m) envReach = Number(m[1]);
}
const codeDefault = (() => {
  const m = /placementReach:\s*num\('PLACEMENT_REACH',\s*([0-9.]+)\)/.exec(readFileSync('src/config.ts', 'utf8'));
  return m ? Number(m[1]) : null;
})();
const runtime = envReach ?? codeDefault;

/* What the geometry was proved against. */
const scaffoldAssumed = (() => {
  const m = /PLACEMENT_REACH\s*\?\?\s*([0-9.]+)/.exec(readFileSync('verify-scaffold.mjs', 'utf8'));
  return m ? Number(m[1]) : null;
})();

console.log(`  runtime (.env or config default): ${runtime}`);
console.log(`  design  (verify-scaffold)       : ${scaffoldAssumed}`);
console.log(`  code default                    : ${codeDefault}`);

ok('a reach value could be read from both sides', runtime !== null && scaffoldAssumed !== null);
ok(`the design and the runtime agree (${runtime} vs ${scaffoldAssumed})`, runtime === scaffoldAssumed);

/**
 * And the margin that actually decides it. This is the arithmetic that failed by 0.04: the far row of
 * a 3-deep band, from a bot standing on the floor, for every storage layer the floor has to serve.
 */
console.log('\n[the layers the floor must serve are inside the budget, with margin]');
{
  const EYE = 1.62;
  const BAND = 3.0;
  const budget = runtime - 0.5;
  /* Layers 1..4 are built from the floor; 5 and up are served by the first deck. */
  let worst = null;
  for (let L = 1; L <= 4; L += 1) {
    const dy = (L + 0.5) - (1 + EYE);
    const d = Math.hypot(BAND, dy);
    if (worst === null || d > worst.d) worst = { L, d };
  }
  const margin = budget - worst.d;
  console.log(`  worst floor-served cell: layer ${worst.L} at ${worst.d.toFixed(2)}, budget ${budget.toFixed(2)}`);
  ok(`layer ${worst.L} is reachable from the floor (margin ${margin.toFixed(2)})`, margin >= 0);
  /* 0.04 of margin is what "passing" looked like the day it broke. Demand something real. */
  ok(`the margin is not knife-edge (${margin.toFixed(2)} >= 0.25)`, margin >= 0.25);
}

console.log(`\n${failed === 0 ? 'reach agrees end to end' : `${failed} FAILED`}`);
process.exit(failed === 0 ? 0 : 1);
