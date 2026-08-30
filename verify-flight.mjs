/**
 * Offline proof of the packet elytra flight physics.
 *
 * This is the module with the least forgiving failure mode in the project. It drives the position
 * stream directly, so an error does not throw — it flies a real account into terrain, or backwards,
 * or straight into a server correction loop, several thousand blocks from anywhere, carrying a kit a
 * human handed over by hand. None of that is debuggable in flight. So the integration is a pure
 * function and the whole envelope is flown here, on a clock that costs nothing.
 *
 * The invariants below are qualitative on purpose. Asserting exact velocities would only prove the
 * code matches itself; what matters is that a wing behaves like a wing — it sinks when level, gains
 * speed when it dives, trades speed for height when it climbs, and goes where it is pointed.
 */
import {
  applyBoost,
  lookVector,
  pitchFor,
  stepElytra,
  toProtocolAngles,
  yawToward,
} from './dist/flight/elytraphysics.js';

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
const close = (label, actual, expected, tolerance = 1e-6) =>
  ok(
    Math.abs(actual - expected) <= tolerance ? label : `${label} (got ${actual}, want ~${expected})`,
    Math.abs(actual - expected) <= tolerance,
  );

const horiz = (v) => Math.hypot(v.x, v.z);

console.log('\n[1. the angle conventions]');
{
  // mineflayer yaw is atan2(-dx,-dz): facing +X (east) is -pi/2. Getting this wrong flies backwards.
  const east = lookVector(-Math.PI / 2, 0);
  close('yaw -pi/2 looks east (+X)', east.x, 1, 1e-9);
  close('...with no z component', east.z, 0, 1e-9);

  const south = lookVector(Math.PI, 0);
  close('yaw pi looks south (+Z)', south.z, 1, 1e-9);

  // mineflayer pitch is POSITIVE-UP. A sign error here dives when told to climb.
  close('positive pitch looks up', lookVector(0, 0.5).y, Math.sin(0.5), 1e-9);
  ok('the look vector stays a unit vector', Math.abs(Math.hypot(...Object.values(lookVector(1.1, 0.3))) - 1) < 1e-9);

  /**
   * The wire conversion must match mineflayer's own (physics.js): protocol yaw is `180 - yaw°`, NOT
   * `yaw°`. The two differ by a half turn, so the wrong one flies precisely backwards while every
   * distance calculation in the process still reports correct steering.
   */
  const wire = toProtocolAngles(-Math.PI / 2, 0.5);
  close('east becomes protocol yaw 270', wire.yaw, 270, 1e-9);
  close('pitch flips sign for the wire', wire.pitch, (-0.5 * 180) / Math.PI, 1e-9);
  close('south becomes protocol yaw 0', toProtocolAngles(Math.PI, 0).yaw, 0, 1e-9);
}

console.log('\n[2. a wing behaves like a wing]');
{
  const still = { position: { x: 0, y: 1000, z: 0 }, velocity: { x: 0, y: 0, z: 0 } };

  // Level flight sinks slowly: lift cancels most of gravity but never all of it.
  const level = stepElytra(still, -Math.PI / 2, 0);
  ok('a level wing sinks', level.velocity.y < 0);
  ok('...but far slower than a free fall', level.velocity.y > -0.08);

  // Diving converts altitude into forward speed — this is what makes a glide fast.
  let diving = { position: { x: 0, y: 1000, z: 0 }, velocity: { x: 0.8, y: -0.2, z: 0 } };
  const beforeDive = horiz(diving.velocity);
  for (let t = 0; t < 20; t += 1) diving = stepElytra(diving, -Math.PI / 2, -0.4);
  ok('a dive gains horizontal speed', horiz(diving.velocity) > beforeDive);
  ok('...and loses altitude', diving.position.y < 1000);

  // Climbing trades that speed back for height.
  let climbing = { position: { x: 0, y: 1000, z: 0 }, velocity: { x: 1.6, y: 0, z: 0 } };
  const beforeClimb = horiz(climbing.velocity);
  for (let t = 0; t < 20; t += 1) climbing = stepElytra(climbing, -Math.PI / 2, 0.5);
  ok('a nose-up climb gains altitude', climbing.position.y > 1000);
  ok('...paid for out of horizontal speed', horiz(climbing.velocity) < beforeClimb);

  // An unpowered glide settles rather than diverging.
  let gliding = { position: { x: 0, y: 2000, z: 0 }, velocity: { x: 1, y: 0, z: 0 } };
  for (let t = 0; t < 400; t += 1) gliding = stepElytra(gliding, -Math.PI / 2, -0.05);
  ok('an unpowered glide reaches a steady speed, not infinity', horiz(gliding.velocity) < 5);
  ok('...and is still moving', horiz(gliding.velocity) > 0.1);
}

console.log('\n[3. the firework boost]');
{
  const yaw = -Math.PI / 2; // east
  const boosted = applyBoost({ x: 0, y: 0, z: 0 }, yaw, 0);
  ok('a boost from rest accelerates along the look vector', boosted.x > 0.7);
  close('...and adds nothing sideways', boosted.z, 0, 1e-9);

  // Vanilla PULLS velocity toward 1.5x look rather than adding to it, so boosting while already
  // fast is worth less than boosting while slow. That is why the flyer boosts on speed, not a timer.
  const fromRest = applyBoost({ x: 0, y: 0, z: 0 }, yaw, 0).x - 0;
  const fromFast = applyBoost({ x: 1.4, y: 0, z: 0 }, yaw, 0).x - 1.4;
  ok('a boost is worth more when slow than when already fast', fromRest > fromFast);

  const upward = applyBoost({ x: 0, y: 0, z: 0 }, yaw, 0.6);
  ok('boosting nose-up drives the bot upward', upward.y > 0);
}

console.log('\n[4. the pitch controller]');
{
  ok('far below target climbs hard', pitchFor(300, 1000) >= 0.5);
  ok('just below target climbs gently', pitchFor(985, 1000) > 0 && pitchFor(985, 1000) < 0.5);
  // A deadband, so the bot is not sawing the nose up and down around the target altitude.
  ok('within a few blocks of target it stops correcting', Math.abs(pitchFor(998, 1000)) < 0.1);
  ok('far above target descends', pitchFor(1400, 1000) < 0);
  ok('at target holds a shallow nose-down to keep speed', pitchFor(1000, 1000) < 0 && pitchFor(1000, 1000) > -0.1);

  /**
   * THE CASE THAT GROUNDED THE FIRST LIVE FLIGHT. The bot launched from an obsidian roof at y319
   * with a configured cruise of 320, so it was already "at altitude" and pitched down into the roof
   * it was standing on. The controller is not at fault — the target was — but the regression worth
   * pinning is that being AT the target must never command a climb, and being below it always must.
   */
  ok('a target above the roof commands a climb', pitchFor(319, 720) > 0);
}

console.log('\n[5. flying the whole envelope]');
{
  // Mirrors the driver's loop exactly, so this is the flight the bot will actually make.
  const fly = (ticks, target, cruiseY, start) => {
    let state = { position: { ...start }, velocity: { x: 0, y: 0.42, z: 0 } };
    let boost = 0;
    let since = 99;
    let rockets = 0;
    // Infinity, not start.y: seeded with the launch altitude it could never rise above it, so the
    // "did it sink back onto the roof" assertion would have been unfalsifiable.
    let lowest = Infinity;
    for (let t = 0; t < ticks; t += 1) {
      const yaw = yawToward(state.position, target);
      const pitch = pitchFor(state.position.y, cruiseY);
      if (boost <= 0 && since >= 12 && horiz(state.velocity) < 1.8) {
        boost = 28;
        since = 0;
        rockets += 1;
      }
      let velocity = state.velocity;
      if (boost > 0) {
        velocity = applyBoost(velocity, yaw, pitch);
        boost -= 1;
      }
      since += 1;
      state = stepElytra({ position: state.position, velocity }, yaw, pitch);
      lowest = Math.min(lowest, state.position.y);
    }
    return { ...state, rockets, lowest };
  };

  // Launching from the obsidian roof the operator described, heading east to the departure radius.
  const start = { x: 0, y: 319, z: 0 };
  const CRUISE = 469; // launch altitude + 150, which is what the bootstrap computes from a roof
  const TICKS = 4_000; // 200 seconds
  const flight = fly(TICKS, { x: 5_500, y: CRUISE, z: 0 }, CRUISE, start);

  ok('it travels east, not west', flight.position.x > 0);
  ok('it covers the 5.5k departure leg inside 200s', flight.position.x >= 5_500);
  ok('it holds the bearing', Math.abs(flight.position.z) < 200);
  ok('it climbs to the cruise altitude', flight.position.y > CRUISE - 60);
  ok('it never sinks back to the roof it launched from', flight.lowest > 319);
  ok("it stays under 6b6t's 1500 ceiling", flight.position.y < 1_500);
  // 191 rockets is what the live account was handed; the leg must fit inside that with room spare.
  ok(`the leg fits in a handed-over kit (used ${flight.rockets})`, flight.rockets < 150);

  // The same flight westward, to prove the steering is not accidentally sign-locked.
  const west = fly(TICKS, { x: -5_500, y: CRUISE, z: 0 }, CRUISE, start);
  ok('it flies west when told to', west.position.x <= -5_500);

  // And on an axis it did not start on.
  const north = fly(TICKS, { x: 0, y: CRUISE, z: -5_500 }, CRUISE, start);
  ok('it flies north when told to', north.position.z <= -5_500);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
