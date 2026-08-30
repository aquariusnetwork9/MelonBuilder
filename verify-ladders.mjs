/**
 * Offline proof that the ladders can actually be placed, and placed the right way round.
 *
 * A ladder is the first block in this build with a blockstate that matters, and it breaks the two
 * assumptions every other placement here rests on:
 *
 *   1. QUARTZ NEEDS NOTHING TO HOLD IT. A ladder needs a solid block behind it, so a shaft whose
 *      column has a gap is a shaft that ends there.
 *   2. FACING COMES FROM THE CLICKED FACE. It does not — vanilla reads a ladder's facing off the
 *      bot's GAZE (LadderBlock.getStateForPlacement walks getNearestLookingDirections and takes the
 *      first horizontal one whose opposite can survive). Hoppers work the other way, which is
 *      exactly the sort of near-miss that ships.
 *
 * The second one is only dangerous where more than one facing would survive, so this measures that
 * directly rather than asserting it: on a bare shaft the quartz column is the single solid
 * neighbour and any gaze works, but at the deck levels the operator's step-off pads put quartz on
 * both sides and three facings survive. Those four levels per shaft are the only ones a bot ever
 * dismounts at, so they are the ones that must not be guessed.
 */
import { readFileSync } from 'node:fs';
import { readLitematic, localIndex } from './dist/plan/litematic.js';
import { lookDirectionFor } from './dist/blocks.js';

let passed = 0;
let failed = 0;
const ok = (label, condition) => {
  if (condition) { passed += 1; console.log(`  ok   ${label}`); }
  else { failed += 1; console.log(`  FAIL ${label}`); }
};
const eq = (label, actual, expected) =>
  ok(actual === expected ? label : `${label} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`,
     actual === expected);

const FILE = process.env.LADDER_SCHEMATIC
  ?? 'out/schematics/MelonBank_stash_10k_walkways_LADDERS_cw90.litematic';

console.log('\n[1. the gaze rule is the opposite of the facing]');
{
  eq('facing west is placed looking east', lookDirectionFor({ facing: 'west' }), 'east');
  eq('facing east is placed looking west', lookDirectionFor({ facing: 'east' }), 'west');
  eq('facing north is placed looking south', lookDirectionFor({ facing: 'north' }), 'south');
  eq('facing south is placed looking north', lookDirectionFor({ facing: 'south' }), 'north');
  /* A block with no facing must fall through to "look at the cell", not to a bogus direction. */
  eq('a block with no blockstate is not aimed', lookDirectionFor(undefined), null);
  eq('a blockstate without facing is not aimed', lookDirectionFor({ type: 'left' }), null);
}

const schem = await readLitematic(FILE);
const region = schem.regions[0];
const { size } = region;
const nameAt = (x, y, z) => {
  if (x < 0 || y < 0 || z < 0 || x >= size.x || y >= size.y || z >= size.z) return '';
  return region.palette[region.indices[localIndex(size, x, y, z)]].name.replace('minecraft:', '');
};
const entryAt = (x, y, z) => region.palette[region.indices[localIndex(size, x, y, z)]];
/** A ladder is not a support: you cannot hang a ladder on a ladder. */
const supports = (x, y, z) => {
  const n = nameAt(x, y, z);
  return n !== '' && !n.endsWith('air') && n !== 'water' && n !== 'ladder';
};
const BEHIND = { north: [0, 0, 1], south: [0, 0, -1], east: [-1, 0, 0], west: [1, 0, 0] };

const ladders = [];
for (let y = 0; y < size.y; y += 1) {
  for (let z = 0; z < size.z; z += 1) {
    for (let x = 0; x < size.x; x += 1) {
      if (nameAt(x, y, z) === 'ladder') ladders.push({ x, y, z, e: entryAt(x, y, z) });
    }
  }
}

console.log(`\n[2. every ladder in ${FILE.split('/').pop()} can survive where it is]  ${ladders.length} ladder(s)`);
{
  ok('the schematic actually contains ladders', ladders.length > 0);
  let missingFacing = 0;
  let unsupported = 0;
  for (const l of ladders) {
    const facing = l.e.properties?.facing;
    if (facing === undefined || BEHIND[facing] === undefined) { missingFacing += 1; continue; }
    const [dx, dy, dz] = BEHIND[facing];
    if (!supports(l.x + dx, l.y + dy, l.z + dz)) unsupported += 1;
  }
  eq('every ladder carries a facing the game recognises', missingFacing, 0);
  eq('every ladder has a solid block behind it to hang on', unsupported, 0);
}

console.log('\n[3. the shafts are continuous — a gap is a climb that ends]');
{
  const columns = new Map();
  for (const l of ladders) {
    const k = `${l.x},${l.z}`;
    if (!columns.has(k)) columns.set(k, []);
    columns.get(k).push(l.y);
  }
  let broken = 0;
  for (const [, ys] of columns) {
    ys.sort((a, b) => a - b);
    for (let i = 1; i < ys.length; i += 1) if (ys[i] !== ys[i - 1] + 1) broken += 1;
  }
  ok(`${columns.size} shaft(s), tallest ${Math.max(...[...columns.values()].map((v) => v.length))} cells`,
    columns.size > 0);
  eq('no shaft has a gap in it', broken, 0);
}

console.log('\n[4. where the gaze actually decides — the reason placement aims]');
{
  /**
   * How many facings would survive at each ladder. Where it is 1, any gaze produces the right block
   * and the aiming code is belt-and-braces. Where it is more than 1, the gaze IS the answer, and a
   * placement that looked at the target instead would be a coin flip.
   */
  let ambiguous = 0;
  const byLevel = new Map();
  for (const l of ladders) {
    let survivable = 0;
    for (const [facing, [dx, dy, dz]] of Object.entries(BEHIND)) {
      if (supports(l.x + dx, l.y + dy, l.z + dz)) survivable += 1;
    }
    if (survivable > 1) { ambiguous += 1; byLevel.set(l.y, (byLevel.get(l.y) ?? 0) + 1); }
  }
  console.log(`  ${ambiguous} of ${ladders.length} ladder(s) have more than one survivable facing` +
    `, by level ${JSON.stringify(Object.fromEntries([...byLevel].sort((a, b) => a[0] - b[0])))}`);
  ok('the ambiguous ones exist, so aiming is load-bearing rather than decorative', ambiguous > 0);
  /* And they are the deck levels — where the pads are, and the only levels a bot steps off at. */
  const decks = (process.env.SCAFFOLD_LEVELS ?? '5,10,15,19').split(',').map(Number);
  const offDeck = [...byLevel.keys()].filter((y) => !decks.includes(y));
  eq(`ambiguity is confined to the deck levels${offDeck.length ? ` — also at ${offDeck.join(',')}` : ''}`,
    offDeck.length, 0);
}

console.log('\n[5. the aim actually reaches the server before the placement — the delivery, not the maths]');
{
  /**
   * SECTION [1] PASSED WHILE THE FEATURE WAS BROKEN, and that is the whole reason this exists.
   *
   * `lookDirectionFor` was correct. The bot still hung ladders backwards, because the gaze never got
   * onto the wire: mineflayer's `bot.look(yaw, pitch, force=true)` writes NO packet — it sets yaw
   * locally and returns, and rotation only leaves on the next physics tick. `block_place` was written
   * in the same synchronous turn, so the server resolved the facing against the PREVIOUS rotation.
   *
   * A pure-function test cannot see that; only the ordering in the source can. So this asserts the
   * shape placement.ts:219 has used since the chests — look, settle, then place — directly on the
   * text of the placement path. If someone removes the settle, this fails instead of the build
   * quietly filling with unclimbable ladders.
   */
  const src = readFileSync('src/blocks.ts', 'utf8');
  const start = src.indexOf('async function placeBlock');
  const body = start >= 0 ? src.slice(start, src.indexOf('\n}', start)) : '';
  ok('placeBlock() was found in src/blocks.ts', body.length > 0);

  const look = body.indexOf('bot.look(');
  const settle = body.indexOf('waitForTicks(ROTATION_SETTLE_TICKS)');
  const click = body.indexOf('_placeBlockWithOptions(');
  const airPlace = body.indexOf("_client.write('block_place'");

  ok('the oriented path uses an explicit yaw (bot.look), not lookAt at the target', look >= 0);
  ok('a rotation settle follows the look', settle > look && look >= 0);

  /**
   * AN ORIENTED BLOCK MUST CLICK ITS SUPPORT, NOT AIR-PLACE — and this replaces the earlier
   * "don't race a lookAt into a block_place" check, which had become wrong.
   *
   * Operator, 2026-08-13: "you cant air place ladders, so it needs quartz first." Air placement works
   * by addressing a cell that is AIR: correct for quartz, which needs nothing to hold it, and
   * impossible for a ladder, whose canSurvive demands a solid face behind it. The logs are the proof
   * — a bot drew 256 ladders, air-placed at every cell, and placed zero.
   *
   * The air-place write is still RIGHT for orientation-free blocks, so banning the call outright
   * fails the correct code (it did). What must hold is the ordering: look, settle, then a real click
   * for oriented cells, with air-place confined to the other branch.
   */
  ok('oriented blocks are placed by clicking their support (_placeBlockWithOptions)', click > 0);
  ok('the settle happens BEFORE that click', settle >= 0 && click > settle);
  ok('the air-place path still exists, for orientation-free blocks', airPlace >= 0);
  ok('air-place is not on the oriented path', !(airPlace > settle && airPlace < click));

}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
