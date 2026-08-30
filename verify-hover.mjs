/**
 * Offline proof of the Control-mode flight arithmetic.
 *
 * A routing bug here does not look like a bug. It looks like a bot that flies into a chest bank
 * twenty layers up, gets teleported back by the server, flies into it again, and does that until the
 * pass times out — with every individual position packet perfectly well-formed. The failure is in the
 * geometry, so the geometry is proved against a synthetic world before anything takes off.
 *
 * Every coordinate below is invented and local to a test.
 */
import {
  ARRIVE_EPSILON,
  BODY_HEIGHT,
  BODY_WIDTH,
  DEFAULT_HORIZONTAL_SPEED,
  DEFAULT_VERTICAL_SPEED,
  OBSERVED_HORIZONTAL_SPEED,
  OBSERVED_VERTICAL_SPEED,
  advanceToward,
  bodyCells,
  candidateRouteTo,
  candidateRoutes,
  clearCeiling,
  eyeDistance,
  legIsClear,
  routeTo,
  sampleLeg,
  pickDiverse,
  searchRoute,
} from './dist/flight/hovergeometry.js';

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
const close = (label, actual, expected, tolerance = 1e-9) =>
  ok(
    Math.abs(actual - expected) <= tolerance
      ? label
      : `${label} (got ${actual}, want ${expected} +/- ${tolerance})`,
    Math.abs(actual - expected) <= tolerance,
  );

const p = (x, y, z) => ({ x, y, z });
/** Nothing solid anywhere — open sky. */
const OPEN = () => false;

console.log('\n[1. the rates come from the capture, and the defaults sit under them]');
{
  eq('observed vertical rate is the measured 1.5 blocks/tick', OBSERVED_VERTICAL_SPEED, 1.5);
  eq('observed horizontal rate is the measured 2.07 blocks/tick', OBSERVED_HORIZONTAL_SPEED, 2.07);
  ok('the default vertical speed does not exceed what was observed to work', DEFAULT_VERTICAL_SPEED <= OBSERVED_VERTICAL_SPEED);
  ok('the default horizontal speed does not exceed what was observed to work', DEFAULT_HORIZONTAL_SPEED <= OBSERVED_HORIZONTAL_SPEED);
  eq('the hitbox is 1.20.1 vanilla: 0.6 wide', BODY_WIDTH, 0.6);
  eq('the hitbox is 1.20.1 vanilla: 1.8 tall', BODY_HEIGHT, 1.8);
}

console.log('\n[2. one tick of movement]');
{
  const straightUp = advanceToward(p(0, 0, 0), p(0, 50, 0), 1, 1);
  close('a pure climb moves exactly the vertical budget', straightUp.next.y, 1);
  eq('...and nothing horizontally', straightUp.next.x, 0);
  ok('...and is not there yet', !straightUp.arrived);

  const straightDown = advanceToward(p(0, 50, 0), p(0, 0, 0), 1, 1);
  close('a pure descent moves the vertical budget downward', straightDown.next.y, 49);

  /**
   * The budgets are SEPARATE, matching a real client: jump and forward are different keys, and
   * holding both moves you diagonally at the sum rather than at some shared cap. A shared cap would
   * make every ascent slower than the rate it advertises.
   */
  const diagonal = advanceToward(p(0, 0, 0), p(100, 100, 0), 1, 1);
  close('a diagonal spends the full horizontal budget', diagonal.next.x, 1);
  close('...and the full vertical budget in the same tick', diagonal.next.y, 1);

  const flat = advanceToward(p(0, 0, 0), p(3, 0, 4), 1, 1);
  close('horizontal movement is normalised over x and z together', Math.hypot(flat.next.x, flat.next.z), 1);
  close('...and keeps the bearing', flat.next.x / flat.next.z, 3 / 4);
}

console.log('\n[3. arrival is exact, not asymptotic]');
{
  /**
   * An arrival test against a target you only ever approach is a hang: the loop waits for a distance
   * that halves forever. The last tick must LAND on the destination and say so.
   */
  const nearly = advanceToward(p(0, 0, 0), p(0.3, 0.2, 0.1), 1, 1);
  ok('a destination inside one tick reports arrived', nearly.arrived);
  eq('...and lands exactly on it (x)', nearly.next.x, 0.3);
  eq('...and lands exactly on it (y)', nearly.next.y, 0.2);
  eq('...and lands exactly on it (z)', nearly.next.z, 0.1);

  const horizontalOnly = advanceToward(p(0, 0, 0), p(0.5, 30, 0), 1, 1);
  ok('horizontal in reach but vertical not: NOT arrived', !horizontalOnly.arrived);
  eq('...horizontal still lands exactly', horizontalOnly.next.x, 0.5);
  close('...while vertical spends its whole budget', horizontalOnly.next.y, 1);

  const verticalOnly = advanceToward(p(0, 0, 0), p(30, 0.5, 0), 1, 1);
  ok('vertical in reach but horizontal not: NOT arrived', !verticalOnly.arrived);
  eq('...vertical still lands exactly', verticalOnly.next.y, 0.5);

  ok('the arrival epsilon is well inside a block', ARRIVE_EPSILON < 0.5 && ARRIVE_EPSILON > 0);
}

console.log('\n[4. a climb terminates in the number of ticks you would expect]');
{
  let here = p(0, 0, 0);
  const target = p(0, 21, 0);
  let ticks = 0;
  for (; ticks < 1000; ticks += 1) {
    const step = advanceToward(here, target, DEFAULT_HORIZONTAL_SPEED, DEFAULT_VERTICAL_SPEED);
    here = step.next;
    if (step.arrived) break;
  }
  eq('a 21-block climb at 1.0/tick arrives on the 21st tick', ticks, 20);
  eq('...exactly at the target', here.y, 21);

  /** The full-height case: floor to ceiling of a 27-layer bank, which standing cannot do at all. */
  let tall = p(0, 0, 0);
  let tallTicks = 0;
  for (; tallTicks < 1000; tallTicks += 1) {
    const step = advanceToward(tall, p(0, 27, 0), DEFAULT_HORIZONTAL_SPEED, DEFAULT_VERTICAL_SPEED);
    tall = step.next;
    if (step.arrived) break;
  }
  ok('a full 27-layer bank is one climb of under two seconds', tallTicks * 0.05 < 2);
}

console.log('\n[5. the body occupies the cells it actually overlaps]');
{
  const centred = bodyCells(p(10.5, 64, 20.5));
  ok('a body at a cell centre stays in one column', centred.every((c) => c.x === 10 && c.z === 20));
  ok('...and spans the feet cell', centred.some((c) => c.y === 64));
  ok('...and the head cell', centred.some((c) => c.y === 65));
  ok('...and nothing above the head', centred.every((c) => c.y <= 65));
  ok('...and nothing below the feet', centred.every((c) => c.y >= 64));

  /**
   * THE FALSE POSITIVE THAT WOULD REFUSE GOOD ROUTES. A body sitting exactly on a cell boundary must
   * not claim the cell beyond it — a bot flying between cell centres crosses boundaries constantly,
   * and a spurious "blocked" there closes off open aisles.
   */
  const onBoundary = bodyCells(p(11.0, 64, 20.5));
  ok('a body on an x boundary overlaps both neighbouring columns', new Set(onBoundary.map((c) => c.x)).size === 2);
  const flushY = bodyCells(p(10.5, 64.0, 20.5));
  ok('a body flush with a floor does not claim the cell below it', flushY.every((c) => c.y >= 64));
}

console.log('\n[6. leg sampling is fine enough to catch a one-block obstacle]');
{
  const samples = sampleLeg(p(0, 0, 0), p(10, 0, 0), 0.2);
  eq('both ends are sampled', samples.length, 51);
  eq('...starting at the start', samples[0].x, 0);
  eq('...ending at the end', samples[samples.length - 1].x, 10);

  const degenerate = sampleLeg(p(5, 5, 5), p(5, 5, 5), 0.2);
  ok('a zero-length leg still yields a sample', degenerate.length >= 1);

  /**
   * The obstacle that matters is one block. Every solid thing in this build — chest, quartz, hopper —
   * is a full cell, so a sampling gap of a fifth of a block cannot step over one.
   */
  const wallAtX5 = (x) => x === 5;
  ok('a single solid block on a 10-block leg is found', !legIsClear(p(0.5, 64, 0.5), p(9.5, 64, 0.5), (x) => wallAtX5(x)));
  ok('an unobstructed leg is clear', legIsClear(p(0.5, 64, 0.5), p(9.5, 64, 0.5), OPEN));
}

console.log('\n[7. an unloaded chunk is not empty, it is unknown]');
{
  /**
   * This is the one asymmetry worth being deliberate about. `solid` is asked a question the world may
   * not be able to answer, and the safe answer to "is there a block here" when the chunk has not
   * arrived is YES. Treating unknown as air is how a bot flies at twenty blocks a second into a wall
   * it never saw.
   */
  const unknownIsSolid = (x) => x > 3; // stand-in for blockAt() === null
  ok('a leg into unknown ground is refused', !legIsClear(p(0.5, 64, 0.5), p(9.5, 64, 0.5), unknownIsSolid));
}

console.log('\n[8. routing: cheapest candidate first, sidesteps last]');
{
  const routes = candidateRoutes(p(0, 64, 0), p(10, 84, 10));
  eq('the straight line is tried first', routes[0].length, 1);
  eq('vertical-first is tried second', routes[1][0].y, 84);
  ok('...without moving horizontally on the first leg', routes[1][0].x === 0 && routes[1][0].z === 0);
  eq('horizontal-first is tried third', routes[2][0].y, 64);
  ok('...arriving at the destination column', routes[2][0].x === 10 && routes[2][0].z === 10);
  ok('every candidate ends at the destination', routes.every((r) => r[r.length - 1].x === 10 && r[r.length - 1].y === 84));

  /**
   * THE GAP THE FIRST REAL FLIGHT FOUND. For a pure vertical move the first three candidates are the
   * same straight line — same start, same end, and both "intermediate" waypoints collapse onto one of
   * the two. So a bot underneath a chest bank had no route at all and reported the destination
   * enclosed. On this site that is most of the floor, not an edge case.
   */
  const straightUp = candidateRoutes(p(0.5, 64, 0.5), p(0.5, 84, 0.5));
  ok(
    'a pure climb: none of the first three candidates ever leaves the vertical line',
    straightUp.slice(0, 3).every((route) => route.every((point) => point.x === 0.5 && point.z === 0.5)),
  );
  ok('...so sidestep candidates must exist beyond them', straightUp.length > 3);
  ok(
    'every sidestep starts by moving horizontally at the CURRENT height',
    straightUp.slice(3).every((r) => r[0].y === 64 && (r[0].x !== 0.5 || r[0].z !== 0.5)),
  );
  ok(
    '...then climbs in the new column',
    straightUp.slice(3).every((r) => r[1].y === 84 && r[1].x === r[0].x && r[1].z === r[0].z),
  );
  ok('...then comes back across at height', straightUp.slice(3).every((r) => r[2].x === 0.5 && r[2].z === 0.5 && r[2].y === 84));
  const sidestepDistance = (route) => Math.abs(route[0].x - 0.5) + Math.abs(route[0].z - 0.5);
  ok(
    'sidesteps are tried nearest-first',
    sidestepDistance(straightUp[3]) < sidestepDistance(straightUp[straightUp.length - 1]),
  );
  ok('all four bearings are offered at the nearest distance', new Set(straightUp.slice(3, 7).map((r) => `${r[0].x},${r[0].z}`)).size === 4);
}

console.log('\n[8b. the sidestep actually rescues a blocked climb]');
{
  /**
   * An overhang above the bot and open air above that, with a clear column two blocks east. The
   * straight climb is impossible, the flight is perfectly possible, and the destination is NOT inside
   * the obstruction — which is the distinction that makes this a routing problem rather than an
   * impossible request.
   */
  const overhang = (x, y) => y >= 66 && y <= 70 && x <= 1;
  const rescued = routeTo(p(0.5, 64, 0.5), p(0.5, 84, 0.5), overhang);
  ok('a climb blocked overhead routes sideways instead of giving up', rescued !== null);
  ok('...via three legs', rescued !== null && rescued.length === 3);
  ok('...stepping clear of the bank first', rescued !== null && rescued[0].x > 1);
  ok('...and still ending at the requested destination', rescued !== null && rescued[2].x === 0.5 && rescued[2].y === 84);

  /** Boxed in on every side as well as above: no sidestep helps, and null is the honest answer. */
  const lid = (x, y) => y === 66;
  eq('a lid that extends everywhere is still reported blocked', routeTo(p(0.5, 64, 0.5), p(0.5, 84, 0.5), lid), null);
}

console.log('\n[8d. the search rescues what the fixed candidates cannot]');
{
  /**
   * A DENSE BANK WITH ONE WAY THROUGH — the case that broke flight in production, where 60 of 60
   * pairs had a hover spot in reach and no candidate route reached it. A wall across the whole
   * neighbourhood with a single gap: no straight line works, no axis-first route works, and no
   * sidestep works, because every one of them starts by moving into the wall.
   */
  // The gap is TWO tall, because the body is 1.8 and occupies the feet cell and the one above it.
  // A one-block hole in a wall is not a doorway, and the search is right to refuse it.
  // The gap is TWO tall, because the body is 1.8 and occupies the feet cell and the one above it —
  // a one-block hole in a wall is not a doorway. It is also well off the straight line, so no fixed
  // candidate stumbles onto it: reaching it requires actually looking for it.
  const wallWithOneGap = (x, y, z) => x === 3 && !((y === 64 || y === 65) && z === 5);
  const from = p(0.5, 64, 0.5);
  const to = p(6.5, 64, 0.5);

  ok('none of the fixed candidates get through', candidateRoutes(from, to).every((legs) => {
    let cursor = from;
    for (const leg of legs) {
      if (!legIsClear(cursor, leg, wallWithOneGap)) return true;
      cursor = leg;
    }
    return false;
  }));

  const found = searchRoute(from, to, wallWithOneGap);
  ok('the search finds a way through the gap', found !== null);
  ok('...ending exactly on the destination', found !== null &&
    found[found.length - 1].x === 6.5 && found[found.length - 1].z === 0.5);
  ok('...and routeTo now returns it rather than null', routeTo(from, to, wallWithOneGap) !== null);

  /** Straight runs collapse: a clear 10-block hop is one leg, not ten. */
  const straight = searchRoute(p(0.5, 64, 0.5), p(10.5, 64, 0.5), OPEN);
  ok('a clear straight run collapses to a single leg', straight !== null && straight.length === 1);

  /** Genuinely sealed still says so — the search must not invent a route through solid rock. */
  eq('a sealed destination is still null', searchRoute(p(0.5, 64, 0.5), p(6.5, 64, 0.5), () => true), null);
  eq('a destination inside a block is refused', searchRoute(p(0.5, 64, 0.5), p(6.5, 64, 0.5), (x) => x === 6), null);
}

console.log('\n[8e. a rubber-band is not an arrival]');
{
  /**
   * THE BUG THIS EXISTS TO PREVENT, transcribed as a state machine.
   *
   * A server correction voids the current move, so the correction handler clears the destination —
   * and the wait loop used `destination === null` as its ARRIVAL condition, so a rubber-banded flight
   * exited by the front door reporting success. The caller then placed a chest from wherever the
   * server had dumped the bot, 16 blocks from where it thought it was.
   *
   * The rule: `disturbed` is checked FIRST, and arrival is never the fall-through case.
   */
  const decide = (disturbed, destinationCleared, pastDeadline) => {
    if (disturbed) return 'rubber-banded';
    if (destinationCleared) return 'arrived';
    if (pastDeadline) return 'timeout';
    return 'waiting';
  };

  eq('a clean arrival is an arrival', decide(false, true, false), 'arrived');
  eq('a correction is a rubber-band, NOT an arrival', decide(true, true, false), 'rubber-banded');
  eq('...even though the correction cleared the destination too', decide(true, true, false), 'rubber-banded');
  eq('a correction outranks a deadline', decide(true, false, true), 'rubber-banded');
  eq('an arrival outranks a deadline reached in the same tick', decide(false, true, true), 'arrived');
  eq('still in flight keeps waiting', decide(false, false, false), 'waiting');
  eq('nothing happening past the deadline times out', decide(false, false, true), 'timeout');

  ok(
    'no combination involving a disturbance ever reports arrived',
    [true].flatMap((d) => [true, false].flatMap((c) => [true, false].map((t) => decide(d, c, t))))
      .every((verdict) => verdict !== 'arrived'),
  );
}

console.log('\n[8c. headroom is a measurement, not a route]');
{
  eq('open sky reports the full limit', clearCeiling(p(0.5, 64, 0.5), 20, OPEN), 20);
  /**
   * A body is 1.8 tall, so feet at 64 already occupy the cell at 65. A slab at 70 stops the feet at
   * 68 — one short of 69, where the head would be inside it.
   */
  eq('a ceiling at 70 leaves 4 blocks of headroom from 64', clearCeiling(p(0.5, 64, 0.5), 20, (x, y) => y === 70), 4);
  eq('a block immediately overhead reports no headroom', clearCeiling(p(0.5, 64, 0.5), 20, (x, y) => y === 66), 0);
  eq('unknown chunks report no headroom rather than open sky', clearCeiling(p(0.5, 64, 0.5), 20, () => true), 0);
}

console.log('\n[9. routing against a build]');
{
  const open = routeTo(p(0.5, 64, 0.5), p(0.5, 84, 0.5), OPEN);
  ok('an open climb routes straight up', open !== null && open.length === 1);

  /**
   * THE SHAPE OF THIS BUILD: open aisle shafts with chest banks beside them. A bot in the aisle
   * needing height in the same aisle must go up, not diagonally through the bank next to it.
   */
  const bankAtX2 = (x, y) => x === 2 && y >= 64 && y <= 90;
  const around = routeTo(p(0.5, 64, 0.5), p(0.5, 84, 0.5), bankAtX2);
  ok('a climb in a clear shaft ignores a bank one column over', around !== null && around.length === 1);

  /** A ceiling directly overhead: the straight line fails, and so does climbing first. */
  const lidAt70 = (x, y) => y === 70;
  const blocked = routeTo(p(0.5, 64, 0.5), p(0.5, 84, 0.5), lidAt70);
  ok('a solid lid overhead is reported as blocked, not routed through', blocked === null);

  /**
   * The case vertical-first exists for: the destination is up and across, the diagonal cuts a corner
   * through a bank, but the shaft above is open and the run across at height is clear.
   */
  const corner = (x, y, z) => x >= 1 && x <= 3 && y <= 70 && z === 0;
  const detour = routeTo(p(0.5, 64, 0.5), p(5.5, 84, 0.5), corner);
  ok('a corner-cutting diagonal falls back to a two-leg route', detour !== null && detour.length === 2);
  ok('...and the first leg is the climb', detour !== null && detour[0].y === 84 && detour[0].x === 0.5);

  /** Sealed in: nothing works, and saying so beats searching harder. */
  const sealed = (x, y, z) => !(x === 0 && y === 64 && z === 0);
  eq('a wholly enclosed destination returns null', routeTo(p(0.5, 64, 0.5), p(40.5, 84, 40.5), sealed), null);
}

console.log('\n[9a. over the roof: the any-distance route]');
{
  /**
   * A tall wall between the endpoints, open sky above y=90. Threading through would need the search;
   * going over is a fixed candidate that works however far apart the endpoints are — which is what
   * start-of-pass transits need, and what burned two home-teleport recoveries before it existed.
   */
  const wall = (x, y) => x === 5 && y < 90;
  const over = candidateRouteTo(p(0.5, 64, 0.5), p(10.5, 64, 0.5), wall, 0.2, 92);
  ok('a route exists once a cruise height is known', over !== null);
  ok('...and it goes over the top', over !== null && over.some((leg) => leg.y === 92));
  ok('...ending exactly at the destination', over !== null && over[over.length - 1].y === 64);

  eq('without a cruise height the fixed candidates fail', candidateRouteTo(p(0.5, 64, 0.5), p(10.5, 64, 0.5), wall), null);
  const below = candidateRoutes(p(0.5, 64, 0.5), p(10.5, 64, 0.5), 50);
  ok('a cruise height below the endpoints is refused, not flown into the ground',
    below.every((route) => route.every((leg) => leg.y >= 50)));
  ok('...by not offering a roof candidate at all', below.length === candidateRoutes(p(0.5, 64, 0.5), p(10.5, 64, 0.5)).length);
}

console.log('\n[9b. candidate spots spread across sides, not six cells in one pocket]');
{
  /**
   * THE FAILURE THIS PREVENTS: the six best-scoring hover spots for a cell are usually six
   * neighbours in one pocket, reached by one route — so when that route is blocked, all six retries
   * fail identically and "try the other side" never tried any other side.
   */
  const pocket = [
    p(1, 64, 0), p(1.2, 64, 0), p(1, 64.5, 0), p(1.4, 64, 0.2), p(1, 65, 0),   // one cluster
    p(-4, 64, 0),                                                               // the far side
    p(0, 70, 0),                                                                // above
  ];
  const spread = pickDiverse(pocket, 3, 2.5);
  eq('three spots come back', spread.length, 3);
  eq('the best of the cluster survives', spread[0], pocket[0]);
  ok('the far side is among them', spread.includes(pocket[5]));
  ok('above is among them', spread.includes(pocket[6]));

  const all = pickDiverse(pocket, 7, 2.5);
  eq('asking for more than diversity allows tops up from the best rest', all.length, 7);
  ok('best-first order is preserved among the diverse picks', all[0] === pocket[0]);
  eq('an empty list stays empty', pickDiverse([], 5, 2.5).length, 0);
}

console.log('\n[10. reach is measured from the eye, as the server measures it]');
{
  /**
   * The whole point of hovering is putting the eye within reach of a chest that no standing position
   * can reach. Reach is eye-to-block, and the eye is 1.62 above the feet — measuring from the feet
   * overstates the reach of anything above the bot and understates anything below.
   */
  close('a block level with the feet is measured from 1.62 above them', eyeDistance(p(0, 64, 0), p(0, 64, 0)), 1.62);
  close('a block at eye height is exactly its horizontal distance away', eyeDistance(p(0, 64, 0), p(4, 65.62, 0)), 4);

  const feet = p(0.5, 64, 0.5);
  const above = eyeDistance(feet, p(0.5, 68.5, 0.5));
  const below = eyeDistance(feet, p(0.5, 59.5, 0.5));
  ok('a chest above and one below at equal block distance are NOT equally far from the eye', Math.abs(above - below) > 1);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
