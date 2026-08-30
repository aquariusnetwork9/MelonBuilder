/**
 * A STANDING-SPOT SEARCH MEASURED FROM THE TARGET MUST BE DEEP ENOUGH TO SEE THE GROUND.
 *
 * This is the invariant that cost 2026-08-13. `standingSpotFor` in src/chests.ts looked for somewhere
 * to stand by sweeping `dy` from -2 to +2 AROUND THE CHEST. The floor of the 10k sits at y137 (feet)
 * and a chest on layer L sits at y(136+L), so the floor is at dy = 1-L:
 *
 *     layer 1  dy  0   inside the box        layer 4  dy -3   OUTSIDE
 *     layer 2  dy -1   inside the box        layer 5  dy -4   OUTSIDE
 *     layer 3  dy -2   inside the box        layer 6  dy -5   OUTSIDE
 *
 * From layer 4 up, the ground the bot was standing on was not a candidate. The only spots in range
 * were the module tops three to five blocks over its head, which a walking bot cannot climb to, so
 * every approach died with "Took to long to decide path to goal" — A* burning four seconds proving
 * there is no route. Layers 1-3 completed; layer 4 ran at 0-4% for a day and was diagnosed, wrongly,
 * as a reach problem, a build-order problem, and a pathfinder problem in turn.
 *
 * THE RULE, stated so it cannot regress: a spot can only help if the target is within reach of it,
 * and reach is a sphere. So a useful spot may be up to the full reach budget BELOW the target, and a
 * search shallower than that is guaranteed to miss standable ground for any target more than that
 * far above it. Depth must be at least the budget.
 *
 * Hover searches are exempt and correct at +/-4: flying needs no floor, so its box is symmetric by
 * nature. This checks the WALKING searches — the ones that require standable ground.
 */
import { readFileSync } from 'node:fs';

let failed = 0;
const ok = (label, condition) => {
  if (condition) console.log(`  ok   ${label}`);
  else { console.log(`  FAIL ${label}`); failed += 1; }
};

const src = readFileSync('src/chests.ts', 'utf8');

console.log('\n[the walking spot search can see the ground]');

/* The configured depth, as the code will actually run it. */
const depth = (() => {
  const m = /CHEST_SPOT_SEARCH_BELOW'\]\s*\?\?\s*([0-9]+)/.exec(src);
  return m ? Number(m[1]) : null;
})();
const reach = (() => {
  const m = /^PLACEMENT_REACH\s*=\s*([0-9.]+)/m.exec(readFileSync('.env', 'utf8'));
  return m ? Number(m[1]) : 4.5;
})();
const budget = reach - 0.5;

console.log(`  search depth below the target : ${depth}`);
console.log(`  reach budget                  : ${budget}`);

ok('the search depth is configurable and readable', depth !== null);
ok(`the search reaches at least the full budget (${depth} >= ${Math.ceil(budget)})`,
  depth !== null && depth >= Math.ceil(budget));

/**
 * And the concrete consequence, layer by layer — the table that made the bug obvious once it was
 * written down. Every storage layer the FLOOR can physically serve must have the floor inside the box.
 */
console.log('\n[every layer the floor can reach has the floor inside the search box]');
{
  const FLOOR_FEET = 137;
  const EYE = 1.62;
  let checked = 0;
  let missed = 0;
  for (let L = 1; L <= 21; L += 1) {
    const chestY = 136 + L;
    /* Can a bot on the floor physically reach this layer at all? (3 = band depth) */
    const dyToCell = (chestY + 0.5) - (FLOOR_FEET + EYE);
    const reachable = Math.hypot(3, dyToCell) <= budget;
    if (!reachable) continue; // this layer needs a deck; the floor is irrelevant to it
    checked += 1;
    const dyToFloor = FLOOR_FEET - chestY;
    if (depth === null || -depth > dyToFloor) {
      missed += 1;
      console.log(`  FAIL layer ${L}: floor is at dy ${dyToFloor}, box only reaches -${depth}`);
    }
  }
  console.log(`  ${checked} layer(s) are physically floor-servable at reach ${reach}`);
  ok(`the floor is visible for every one of them (${missed} blind)`, missed === 0);
}

/**
 * The step-up bound is the other half and they are not interchangeable. Widening the box alone sends
 * the bot to unclimbable module tops again; bounding alone leaves it with nothing to pick. Both, or
 * neither.
 */
/**
 * AND THE OPPOSITE MISTAKE, WHICH THIS FILE ITSELF ONCE ASSERTED AS CORRECT.
 *
 * A "step-up bound" was added alongside the fix — discard any spot more than one block above the
 * bot's feet, on the theory that a walking bot cannot climb further. An adversarial review killed it
 * before it shipped, and this check exists so it cannot come back:
 *
 *   - It is a closed loop. The bound reads the bot's CURRENT position, and the only thing that moves
 *     the bot is the walk that happens AFTER a spot is chosen. Discarding high spots means the bot is
 *     never offered the deck, so it never stands on the deck, so it is never within one block of it.
 *     From the floor that makes layers 8-21 — most of the build — unbuildable, reported as "walled
 *     in", which blames the schematic.
 *   - The premise is false anyway: mineflayer-pathfinder climbs ladders at cost 1, and this build has
 *     ladder shafts precisely so the fleet can reach the decks.
 *
 * Reachability belongs to the pathfinder. This function only says what is IN REACH.
 */
console.log('\n[reachability is left to the pathfinder, not guessed here]');
{
  ok('no step-up bound discards spots before the pathfinder is asked',
    !/feetY \+ climb/.test(src) && !/CHEST_MAX_STEP_UP'\]\s*\?\?/.test(src));
  ok('the sweep is not silently anchored to the bot height', !/const feetY = Math\.round\(here\.y\)/.test(src));
}

console.log(`\n${failed === 0 ? 'the spot search can see the ground and respects the climb' : `${failed} FAILED`}`);
process.exit(failed === 0 ? 0 : 1);
