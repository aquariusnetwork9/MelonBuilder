/**
 * Offline proof of hopper facing.
 *
 * A hopper facing the wrong way is the quietest defect in the build: it is the right block in the
 * right cell with the right name, it looks correct from every angle a survey checks, and it moves
 * items into the wrong container — or into nothing at all. 15,044 of them, so the rule is
 * transcribed from vanilla and proved in both directions before any go in.
 */
import {
  HOPPER_FACINGS,
  faceForHopperFacing,
  hopperFacingFromFace,
  hopperMatches,
  isHopperFacing,
} from './dist/plan/hoppers.js';
import { DIRECTION_ID, airPlaceFields } from './dist/airplace.js';
import { Vec3 } from 'vec3';

let passed = 0;
let failed = 0;
const ok = (label, condition) => {
  if (condition) { passed += 1; console.log(`  ok   ${label}`); }
  else { failed += 1; console.log(`  FAIL ${label}`); }
};
const eq = (label, actual, expected) =>
  ok(actual === expected ? label : `${label} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`,
     actual === expected);

const HORIZONTALS = ['north', 'south', 'east', 'west'];

console.log('\n[1. what a hopper can face]');
{
  ok('the four compass directions are valid', HORIZONTALS.every((f) => isHopperFacing(f)));
  ok('down is valid', isHopperFacing('down'));
  /** There is no hopper facing up: the Y axis collapses to DOWN in getStateForPlacement. */
  ok('UP is not a hopper facing', !isHopperFacing('up'));
  eq('exactly five facings exist', HOPPER_FACINGS.length, 5);
}

console.log('\n[2. the clicked face is the opposite of the facing]');
{
  /**
   * FACING = clickedFace.getOpposite(). So to get a hopper facing north you click the SOUTH face —
   * and the hopper ends up pointing back at whatever you clicked, which is the whole mnemonic.
   */
  eq('facing north is clicked on south', faceForHopperFacing('north'), 'south');
  eq('facing south is clicked on north', faceForHopperFacing('south'), 'north');
  eq('facing east is clicked on west', faceForHopperFacing('east'), 'west');
  eq('facing west is clicked on east', faceForHopperFacing('west'), 'east');
  /** Either vertical face collapses to DOWN; up is chosen as the one a player would click. */
  eq('facing down is clicked on up', faceForHopperFacing('down'), 'up');
}

console.log('\n[3. the rule inverts cleanly — both directions agree]');
{
  /**
   * The two functions are written independently rather than one calling the other, so this is a real
   * cross-check: if either transcription of the vanilla rule is wrong, the round trip breaks.
   */
  ok(
    'every facing survives a round trip through its clicked face',
    HOPPER_FACINGS.every((facing) => hopperFacingFromFace(faceForHopperFacing(facing)) === facing),
  );
  eq('clicking up yields a downward hopper', hopperFacingFromFace('up'), 'down');
  eq('clicking down ALSO yields a downward hopper', hopperFacingFromFace('down'), 'down');
  ok(
    'no clicked face ever produces an upward hopper',
    ['up', 'down', ...HORIZONTALS].every((face) => hopperFacingFromFace(face) !== 'up'),
  );
  let threw = false;
  try { hopperFacingFromFace('sideways'); } catch { threw = true; }
  ok('a bogus face throws rather than guessing', threw);
}

console.log('\n[4. it composes with air placement]');
{
  /**
   * The pay-off: a hopper needs no neighbour and no pre-existing target. FACING is decided at
   * placement time from the face we name, so a hopper pointing into empty air is legal and starts
   * working the moment a container appears. That removes the ordering constraint the hopper pass was
   * assumed to have — chests first, bank by bank — entirely.
   */
  const target = new Vec3(40, 70, -15);
  for (const facing of HOPPER_FACINGS) {
    const face = faceForHopperFacing(facing);
    const fields = airPlaceFields(target, face);
    ok(`${facing}: addressed at the target cell itself`,
      fields.location.x === 40 && fields.location.y === 70 && fields.location.z === -15);
    eq(`${facing}: carries the right direction ordinal`, fields.direction, DIRECTION_ID[face]);
    eq(`${facing}: and that ordinal maps back to the facing we wanted`,
      hopperFacingFromFace(face), facing);
  }
}

console.log('\n[5. comparing plan against world]');
{
  ok('a matching hopper matches', hopperMatches('north', { name: 'hopper', facing: 'north' }));
  ok('a hopper facing the wrong way does NOT match', !hopperMatches('north', { name: 'hopper', facing: 'south' }));
  ok('a chest is not a hopper', !hopperMatches('north', { name: 'chest', facing: 'north' }));
  ok('a hopper with no facing read does not match', !hopperMatches('north', { name: 'hopper' }));
  ok('air does not match', !hopperMatches('down', { name: 'air' }));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
