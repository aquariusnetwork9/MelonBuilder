/**
 * Offline proof of air-placement addressing.
 *
 * Ordinary placement names a NEIGHBOUR of the target; air placement names the TARGET. Confusing the
 * two is a one-cell error that no per-placement check catches — the packet is well formed, the server
 * accepts it, a chest appears, and it is in the wrong cell. Multiply by 18,816.
 *
 * The direction ordinals are equally unforgiving: they are vanilla's Direction.values() order, and
 * getting them wrong silently changes which neighbour vanilla inspects for a force-pair, which turns
 * planned doubles into singles or pairs them with the wrong chest.
 *
 * Every coordinate below is invented and local to a test.
 */
import { Vec3 } from 'vec3';

import {
  DIRECTION_ID,
  DIRECTION_VECTOR,
  SINGLE_SAFE_FACE,
  airPlaceFields,
  faceFromPartnerToTarget,
  isHorizontalFace,
} from './dist/airplace.js';
import { faceForPartnerPlacement } from './dist/plan/chests.js';

let passed = 0;
let failed = 0;
const ok = (label, condition) => {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${label}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${label}`);
  }
};
const eq = (label, actual, expected) =>
  ok(
    actual === expected ? label : `${label} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`,
    actual === expected,
  );

const FACES = ['down', 'up', 'north', 'south', 'west', 'east'];
const HORIZONTALS = ['north', 'east', 'south', 'west'];

console.log('\n[1. direction ordinals are vanilla Direction.values() order]');
{
  /**
   * DOWN, UP, NORTH, SOUTH, WEST, EAST. Transcribed, not derived — an off-by-one here changes which
   * neighbour the server inspects for a force-pair.
   */
  eq('down is 0', DIRECTION_ID.down, 0);
  eq('up is 1', DIRECTION_ID.up, 1);
  eq('north is 2', DIRECTION_ID.north, 2);
  eq('south is 3', DIRECTION_ID.south, 3);
  eq('west is 4', DIRECTION_ID.west, 4);
  eq('east is 5', DIRECTION_ID.east, 5);
  eq('every face has an id and no more', Object.keys(DIRECTION_ID).length, 6);
  ok('the ids are exactly 0..5', new Set(Object.values(DIRECTION_ID)).size === 6 &&
    Object.values(DIRECTION_ID).every((v) => v >= 0 && v <= 5));
}

console.log('\n[2. face vectors match Minecraft axes]');
{
  /** +X east, +Z south, +Y up. North is NEGATIVE z — the one people invert. */
  eq('north is -z', DIRECTION_VECTOR.north.z, -1);
  eq('south is +z', DIRECTION_VECTOR.south.z, 1);
  eq('west is -x', DIRECTION_VECTOR.west.x, -1);
  eq('east is +x', DIRECTION_VECTOR.east.x, 1);
  eq('up is +y', DIRECTION_VECTOR.up.y, 1);
  ok('every face vector is a unit step on one axis', FACES.every((f) => {
    const v = DIRECTION_VECTOR[f];
    return Math.abs(v.x) + Math.abs(v.y) + Math.abs(v.z) === 1;
  }));
  ok('opposite faces cancel', DIRECTION_VECTOR.north.z + DIRECTION_VECTOR.south.z === 0 &&
    DIRECTION_VECTOR.west.x + DIRECTION_VECTOR.east.x === 0 &&
    DIRECTION_VECTOR.up.y + DIRECTION_VECTOR.down.y === 0);
}

console.log('\n[3. only horizontal faces can force-pair]');
{
  /**
   * The safety property the whole design leans on. ChestBlock.getStateForPlacement guards the
   * force-pair branch with `direction1.getAxis().isHorizontal()`, so a vertical face cannot pair with
   * anything — whatever the neighbours are, and whether or not the bot is sneaking.
   */
  ok('the four compass faces are horizontal', HORIZONTALS.every((f) => isHorizontalFace(f)));
  ok('up is not', !isHorizontalFace('up'));
  ok('down is not', !isHorizontalFace('down'));
  ok('the face used for guaranteed singles is vertical', !isHorizontalFace(SINGLE_SAFE_FACE));
}

console.log('\n[4. the packet addresses the TARGET, not a neighbour]');
{
  const target = new Vec3(100, 64, -200);
  for (const face of FACES) {
    const fields = airPlaceFields(target, face);
    ok(
      `${face}: location is the target cell itself`,
      fields.location.x === 100 && fields.location.y === 64 && fields.location.z === -200,
    );
    eq(`${face}: direction carries that face's ordinal`, fields.direction, DIRECTION_ID[face]);
  }

  const fields = airPlaceFields(target, 'down');
  eq('the main hand is used', fields.hand, 0);
  eq('insideBlock is false', fields.insideBlock, false);
  eq('a sequence is carried (1.19+)', typeof fields.sequence, 'number');
}

console.log('\n[5. the cursor sits on the named face]');
{
  /**
   * Chests ignore the cursor, but an implausible one is exactly what an anticheat looks at. Each
   * component must stay inside the block, and the axis of the named face must be pinned to its edge.
   */
  for (const face of FACES) {
    const f = airPlaceFields(new Vec3(0, 0, 0), face);
    ok(
      `${face}: cursor stays within the block`,
      [f.cursorX, f.cursorY, f.cursorZ].every((c) => c >= 0 && c <= 1),
    );
    const v = DIRECTION_VECTOR[face];
    const onAxis = v.x !== 0 ? f.cursorX : v.y !== 0 ? f.cursorY : f.cursorZ;
    const sign = v.x !== 0 ? v.x : v.y !== 0 ? v.y : v.z;
    eq(`${face}: cursor is flush with that face`, onAxis, sign > 0 ? 1 : 0);
  }
}

console.log('\n[6. an unknown face is refused, not guessed]');
{
  let threw = false;
  try {
    airPlaceFields(new Vec3(0, 0, 0), 'sideways');
  } catch {
    threw = true;
  }
  ok('a bogus face throws rather than silently defaulting', threw);
}

console.log('\n[7. naming the partner: air placement reproduces the ordinary rule]');
{
  /**
   * THE ASSERTION THE DOUBLE CHESTS DEPEND ON.
   *
   * Vanilla inspects `getClickedPos().relative(direction.getOpposite())` for a force-pair partner,
   * and getClickedPos() is the TARGET under both routes — a solid neighbour makes replaceClicked
   * false and resolves to `N.relative(F)`, an empty target makes it true and resolves to the target
   * directly. So the face to send is the one pointing FROM the partner TO the target, which is
   * exactly the face an ordinary placement clicks.
   */
  const target = new Vec3(10, 70, 10);
  for (const [partner, expected] of [
    [new Vec3(9, 70, 10), 'east'],
    [new Vec3(11, 70, 10), 'west'],
    [new Vec3(10, 70, 9), 'south'],
    [new Vec3(10, 70, 11), 'north'],
    [new Vec3(10, 69, 10), 'up'],
    [new Vec3(10, 71, 10), 'down'],
  ]) {
    eq(`a partner to the ${expected === 'east' ? 'west' : 'other side'} names ${expected}`, faceFromPartnerToTarget(target, partner), expected);
  }

  eq('a non-adjacent partner has no face', faceFromPartnerToTarget(target, new Vec3(12, 70, 10)), null);
  eq('a diagonal partner has no face', faceFromPartnerToTarget(target, new Vec3(11, 70, 11)), null);
  eq('the target is not its own partner', faceFromPartnerToTarget(target, target), null);

  /**
   * Round trip: stepping from the target along the OPPOSITE of the named face must land back on the
   * partner. That is literally what candidatePartnerFacing computes, so if this holds the server
   * inspects the cell we intend.
   */
  ok(
    'the named face always steps back to the partner',
    [
      new Vec3(9, 70, 10), new Vec3(11, 70, 10), new Vec3(10, 70, 9),
      new Vec3(10, 70, 11), new Vec3(10, 69, 10), new Vec3(10, 71, 10),
    ].every((partner) => {
      const face = faceFromPartnerToTarget(target, partner);
      const v = DIRECTION_VECTOR[face];
      const back = target.offset(-v.x, -v.y, -v.z);
      return back.equals(partner);
    }),
  );
}

console.log('\n[8. it agrees with the existing force-pair planner]');
{
  /**
   * `faceForPartnerPlacement` already computes the clicked face for an ordinary force-pair, and has
   * 208 assertions behind it. Air placement must ask for the SAME face — if these two ever disagree,
   * one of them is pairing the wrong neighbour.
   */
  for (const facing of HORIZONTALS) {
    for (const clickedFace of HORIZONTALS) {
      for (const type of ['left', 'right']) {
        const first = { x: 0, y: 64, z: 0, facing, type };
        const second = { x: DIRECTION_VECTOR[clickedFace].x, y: 64, z: DIRECTION_VECTOR[clickedFace].z, facing, type: type === 'left' ? 'right' : 'left' };
        const plan = { first, second, clickedFace };

        for (const which of ['first', 'second']) {
          const planned = faceForPartnerPlacement(plan, which);
          const target = which === 'first' ? new Vec3(first.x, first.y, first.z) : new Vec3(second.x, second.y, second.z);
          const partner = which === 'first' ? new Vec3(second.x, second.y, second.z) : new Vec3(first.x, first.y, first.z);
          const derived = faceFromPartnerToTarget(target, partner);
          eq(`${facing}/${clickedFace}/${which}: air face matches the planner`, derived, planned);
        }
      }
    }
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
