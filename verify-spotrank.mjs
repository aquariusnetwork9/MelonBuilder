/**
 * A STANDING SPOT IS CHOSEN FOR ITS REACH MARGIN, NOT FOR BEING NEAR THE BOT.
 *
 * `standingSpotFor` ranked candidates by `feet.distanceTo(here)` — closest to the BOT. Every
 * candidate is inside the chest's reach envelope by construction, so that rule does not pick a
 * "good" spot; it picks whichever one the bot happens to reach first, which for any approach from
 * outside the envelope is the spot on the NEAR EDGE — the one furthest from the chest, hard against
 * the budget, with no margin left to absorb anything.
 *
 * Then the walk gives back up to a full block: GoalNear is satisfied on ENTERING its radius and does
 * not continue to the centre. Zero margin minus a block of arrival slop puts the eye outside the
 * placer's reach, and the placement is refused after a successful walk.
 *
 * MEASURED, 2026-08-13, bot_4 shard 4/7 layer 4 (logs/diag2-L4-bot_4.log):
 *   8 of 8 cells found a standing spot        ("walled in" = 0)
 *   8 of 8 walks SUCCEEDED                    ("could not path to a standing spot" = 0)
 *   8 of 8 placements refused                 (out of reach = 8)
 *   refused at 4.53, 4.68, 4.85 x4, 5.00 x2   (placer refuses past reach = 4.5)
 *   a spot with 2.13 of margin existed for every one of them, and was ranked LAST.
 *
 * The rule below is the whole fix: rank by the number the placer measures, and let distance-to-bot
 * break ties only. Walking a few blocks further is free; an unplaceable cell is not.
 */
import { readFileSync } from 'node:fs';

let failed = 0;
const ok = (label, condition) => {
  if (condition) console.log(`  ok   ${label}`);
  else { console.log(`  FAIL ${label}`); failed += 1; }
};

const src = readFileSync('src/chests.ts', 'utf8');

/**
 * FIND THE FUNCTION, AND PROVE YOU FOUND IT.
 *
 * This located the body with `indexOf('function standingSpotFor')` and sliced from the result with
 * no check. Renaming the function to `standingSpotsFor` made that return -1, `slice(-1)` handed back
 * a one-character "body", and the suite reported TWO failures and THREE PASSES — including "the old
 * rule is gone" — against an empty string. A test that cannot tell "absent" from "correct" is worse
 * than no test, and this is the fourth of that species found on 2026-08-13 alone.
 *
 * So the extraction asserts itself before anything is asserted about it.
 */
const start = src.indexOf('function standingSpotsFor');
const end = start >= 0 ? src.indexOf('\n}', start) : -1;
const body = start >= 0 && end > start ? src.slice(start, end) : '';
const code = body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

console.log('\n[the function under test was actually located]');
{
  ok('standingSpotsFor was found in src/chests.ts', start >= 0);
  ok(`its body is substantial, not an empty slice (${code.length} chars of code)`, code.length > 400);
  if (code.length <= 400) {
    console.log('  ABORT: nothing meaningful to check — every assertion below would be vacuous.');
    console.log(`\n${failed} FAILED`);
    process.exit(1);
  }
}

console.log('\n[the ranking key is reach margin, not proximity to the bot]');
{
  ok('it computes the eye distance to the FARTHER half (what the placer measures)',
    /Math\.max\(\s*eye\.distanceTo\(first\)\s*,\s*eye\.distanceTo\(second\)\s*\)/.test(code));
  ok('the old rule — rank by distance to the bot — is gone',
    !/\bdistance\s*<\s*bestDistance\b/.test(code));
  ok('margin is the primary sort key, travel only the tie-break',
    /\ba\.worst\s*-\s*b\.worst\s*\|\|\s*a\.walk\s*-\s*b\.walk\b/.test(code));
}

/**
 * The blocker the review caught: margin ALONE picks spots on top of the bank that no walk can reach.
 * The route filter is the other half of the fix, and it must not be quietly droppable.
 */
console.log('\n[margin is filtered by what a bot on foot can actually reach]');
{
  ok('candidates are route-filtered through the shared BFS', /routableOnFoot\s*\(/.test(code));
  ok('the filter reorders and never empties the list (fallback preserved)',
    /reachable\.length\s*>\s*0\s*\?/.test(code));
  ok('the caller gets a ranked LIST, not a single spot', /:\s*Vec3\[\]/.test(body));
}

/**
 * And the geometry, with the field's own numbers. Both rules are modelled here so the FAILING one is
 * demonstrated rather than asserted — a check that only ever confirms the current design proves
 * nothing about the bug it was written for.
 */
console.log('\n[the two rules, on the measured layer-4 approach]');
{
  const REACH = 4.5;          // the placer refuses past this
  const BUDGET = REACH - 0.4; // what the search allows, eye -> chest centre
  const SLOP = 1.0;           // GoalNear radius: how far short the walk may stop

  /* Candidate spots as distances (eye -> chest centre), all legal under BUDGET. The bot approaches
   * from far away, so its distance to each candidate is ~(approach - spotToChest). */
  const APPROACH = 46;
  const candidates = [2.13, 2.74, 3.30, 3.90, 4.08];

  const byProximityToBot = [...candidates].sort(
    (a, b) => (APPROACH - a) - (APPROACH - b),
  )[0]; // smallest bot->spot distance = LARGEST spot->chest distance
  const byMargin = [...candidates].sort((a, b) => a - b)[0];

  console.log(`  candidates (eye->chest): ${candidates.join(', ')}`);
  console.log(`  old rule picks ${byProximityToBot.toFixed(2)}  ->  after ${SLOP} slop: ${(byProximityToBot + SLOP).toFixed(2)} vs reach ${REACH}`);
  console.log(`  new rule picks ${byMargin.toFixed(2)}  ->  after ${SLOP} slop: ${(byMargin + SLOP).toFixed(2)} vs reach ${REACH}`);

  ok('the old rule selects the WORST spot in the envelope',
    Math.abs(byProximityToBot - Math.max(...candidates)) < 1e-9);
  ok('the old rule then fails the placer once the walk gives back its slop',
    byProximityToBot + SLOP > REACH);
  ok('the new rule selects the best spot',
    Math.abs(byMargin - Math.min(...candidates)) < 1e-9);
  ok('the new rule survives the same slop with room to spare',
    byMargin + SLOP <= REACH);
}

/**
 * The margin has to cover the walk's slop for every cell, not just the measured one. If a cell's
 * best spot is close to the budget there is nothing to give back, and this is the case to watch.
 */
console.log('\n[how much slop the chosen spot can absorb]');
{
  const REACH = 4.5;
  const BUDGET = REACH - 0.4;
  console.log(`  a spot at the budget edge (${BUDGET.toFixed(2)}) absorbs only ${(REACH - BUDGET).toFixed(2)} of slop`);
  console.log('  the measured best spot (2.13) absorbs 2.37 — more than a GoalNear radius of 1');
  ok('a cell whose ONLY spot sits at the budget edge is still at risk (known, bounded)',
    REACH - BUDGET < 1.0);
  console.log('  note: those cells were already failing; ranking by margin can only improve them.');
}

console.log(`\n${failed === 0 ? 'standing spots are chosen for margin' : `${failed} FAILED`}`);
process.exit(failed === 0 ? 0 : 1);
