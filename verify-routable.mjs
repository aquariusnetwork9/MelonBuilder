/**
 * THE ROUTE FLOOD MUST MODEL THE WALK THAT WILL ACTUALLY RUN.
 *
 * `routableOnFoot` decides which standing spots the chest driver is allowed to choose. If it models
 * a different bot than the one that walks, it either hides good spots (and the driver falls back to
 * a ranking review already rejected) or invents impossible ones (and the bot burns a think timeout
 * plus a 45s deadline reaching for them).
 *
 * Two disagreements were found on 2026-08-13 and both are checked here BY CALLING THE FUNCTION, not
 * by grepping its source. Every other test written that day asserted on source text, and three of
 * them passed while the thing they checked was broken — one against an empty string.
 *
 *   1. LADDERS WERE WALLS. minecraft-data gives `ladder` boundingBox 'block' on the pinned 1.20.1,
 *      so the flood's solidity test rejected every rung. The operator's four spines were four solid
 *      columns to it, and no route could ever go up one — which would have made layers 5-21
 *      unreachable while reporting them "walled in".
 *
 *   2. THE DROP BOUND WAS 3; THE WALK RUNS AT 24. A bot standing on a finished bank (documented as
 *      the normal way a pass starts) was declared stranded, the filter returned nothing, and the
 *      driver silently fell back to the unfiltered ranking.
 */
import { readFileSync } from 'node:fs';
import mcDataLoader from 'minecraft-data';
import { Vec3 } from 'vec3';
import { routableOnFoot } from './dist/blockers.js';

const mcData = mcDataLoader('1.20.1');
const boundingBoxOf = (name) => mcData.blocksByName[name]?.boundingBox ?? 'empty';

let failed = 0;
const ok = (label, condition) => {
  if (condition) console.log(`  ok   ${label}`);
  else { console.log(`  FAIL ${label}`); failed += 1; }
};

/** A world is a Map of "x,y,z" -> block name; everything else is air. */
const makeBot = (cells, feet) => ({
  entity: { position: { x: feet.x + 0.5, y: feet.y, z: feet.z + 0.5 } },
  blockAt: (p) => {
    const name = cells.get(`${p.x},${p.y},${p.z}`) ?? 'air';
    return { name, boundingBox: boundingBoxOf(name), position: p };
  },
});

const key = (v) => `${v.x},${v.y},${v.z}`;

/**
 * A spine to a deck, with NO other way up: the floor and the deck are separated by open air, so the
 * only route to the deck is through the climbable column. Running the identical geometry with the
 * spine made of stone is the control — if that is also "reachable", the test proves nothing.
 */
const spineWorld = (spineBlock) => {
  const cells = new Map();
  for (let x = -6; x <= 6; x += 1) for (let z = -2; z <= 2; z += 1) cells.set(`${x},136,${z}`, 'stone'); // floor, feet y137
  for (let y = 137; y <= 141; y += 1) {
    cells.set(`0,${y},0`, spineBlock);          // the shaft
    cells.set(`1,${y},0`, 'quartz_block');      // its support wall
  }
  for (let x = 2; x <= 5; x += 1) for (let z = -2; z <= 2; z += 1) cells.set(`${x},140,${z}`, 'stone'); // deck, feet y141
  return cells;
};

console.log('\n[a ladder is a route; a stone column is not]');
{
  const deckSpot = new Vec3(2, 141, 0);
  const start = { x: -3, y: 137, z: 0 };

  const withLadder = routableOnFoot(makeBot(spineWorld('ladder'), start), [deckSpot], { maxDrop: 24 });
  const withStone = routableOnFoot(makeBot(spineWorld('stone'), start), [deckSpot], { maxDrop: 24 });

  console.log(`  spine of ladder -> deck reachable: ${withLadder.has(key(deckSpot))}`);
  console.log(`  spine of stone  -> deck reachable: ${withStone.has(key(deckSpot))}  (control)`);

  ok('a floor-to-deck ladder spine IS a route', withLadder.has(key(deckSpot)));
  ok('the same geometry in stone is NOT (so the ladder is what made it work)', !withStone.has(key(deckSpot)));
}

console.log('\n[a rung is not a floor, and not a wall]');
{
  /* Standing on top of a ladder is not a thing. A spot whose only support is a rung must be rejected. */
  const cells = new Map();
  for (let x = -4; x <= 4; x += 1) cells.set(`${x},136,0`, 'stone');
  cells.set('0,137,0', 'ladder');
  const onTopOfRung = new Vec3(0, 138, 0);
  const reached = routableOnFoot(makeBot(cells, { x: -2, y: 137, z: 0 }), [onTopOfRung], { maxDrop: 24 });
  ok('a cell supported only by the top of a rung is not offered', !reached.has(key(onTopOfRung)));
}

console.log('\n[the flood drops as far as the walk it filters for]');
{
  /* Bot on a pillar with a sheer 4-block drop to the floor: beyond a 3-drop, inside a 24-drop. */
  const cells = new Map();
  for (let x = -6; x <= 6; x += 1) for (let z = -2; z <= 2; z += 1) cells.set(`${x},136,${z}`, 'stone');
  for (let y = 137; y <= 140; y += 1) cells.set(`0,${y},0`, 'stone'); // pillar, top face y140 -> feet y141
  const floorSpot = new Vec3(3, 137, 0);
  const start = { x: 0, y: 141, z: 0 };

  const tight = routableOnFoot(makeBot(cells, start), [floorSpot], { maxDrop: 3 });
  const real = routableOnFoot(makeBot(cells, start), [floorSpot], { maxDrop: 24 });

  console.log(`  maxDrop 3  -> reachable: ${tight.has(key(floorSpot))}`);
  console.log(`  maxDrop 24 -> reachable: ${real.has(key(floorSpot))}`);

  ok('a 4-block sheer drop is NOT routable at maxDrop 3', !tight.has(key(floorSpot)));
  ok('it IS routable at the drop the chest walk actually uses', real.has(key(floorSpot)));
}

/**
 * And the numbers must stay tied together. The bug was one bare literal in one call while a second
 * call defaulted to something else; a constant only helps if every site uses it.
 */
console.log('\n[one drop bound, every site]');
{
  const src = readFileSync('src/chests.ts', 'utf8');
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  ok('applyTravelRules uses the constant, not a literal',
    /applyTravelRules\(\s*movements\s*,\s*CHEST_WALK_MAX_DROP\s*\)/.test(code));
  /* [\s\S]{0,200}? not [^)]* — the call contains `ranked.map((c) => c.feet)`, whose inner paren ends
   * a negated-) class immediately. The same nested-paren mistake has now been made three times in
   * one day's verifiers; it is why a source regex is the weakest kind of assertion available. */
  ok('routableOnFoot is told the same bound',
    /routableOnFoot\([\s\S]{0,200}?maxDrop:\s*CHEST_WALK_MAX_DROP/.test(code));
  ok('recordBlocker floods under the same bound', /CHEST_WALK_MAX_DROP,\s*\)/.test(code));
  ok('no bare 24 left in a travel-rules call', !/applyTravelRules\(\s*movements\s*,\s*\d+\s*\)/.test(code));
}

console.log(`\n${failed === 0 ? 'the route flood models the walk it filters for' : `${failed} FAILED`}`);
process.exit(failed === 0 ? 0 : 1);
