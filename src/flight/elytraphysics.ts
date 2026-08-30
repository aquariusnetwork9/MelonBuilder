/**
 * Vanilla elytra physics, one tick at a time. PURE — no mineflayer, no vec3, no clock.
 *
 * WHY THIS EXISTS. The first live flight failed and the operator's diagnosis was blunt and correct:
 * mineflayer "sucks at using fireworks fast enough". Its physics loop, its item-use round trip and
 * its control-state model are all in the path between deciding to boost and the boost happening, and
 * on a 5,000-block leg that latency compounds into a glide that decays faster than it is sustained.
 * On 6b6t the working answer — ZenithProxy, Meteor — is to drive the position stream directly.
 *
 * A NOTE ON WHAT THIS IS AND IS NOT. An earlier comment in elytra.ts argued against packet-level
 * movement on the grounds that ViaVersion rewrites it. That was weak: position packets are the most
 * stable part of the protocol and translate faithfully. More importantly it framed this as a bypass,
 * which it is not. Nothing here fakes a movement the game would refuse. It is vanilla's own elytra
 * integration, run by the bot instead of by a player's client, so the positions it produces are the
 * positions a real player gliding the same line would produce. That is precisely what makes it
 * acceptable to a server that validates movement — the flight is legitimate, only the pilot is code.
 *
 * Constants are vanilla's (stable 1.9 → 1.21). Gravity 0.08, drag (0.99, 0.98, 0.99), the lift term
 * keyed on cos²(pitch), and the firework boost that pulls velocity toward 1.5 × the look vector.
 */

export interface Vec3Like {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface FlightState {
  readonly position: Vec3Like;
  readonly velocity: Vec3Like;
}

/** Vanilla's per-tick downward acceleration for a living entity. */
export const GRAVITY = 0.08;
/** Per-axis drag applied after every elytra tick. */
export const DRAG = { x: 0.99, y: 0.98, z: 0.99 } as const;
/** The firework boost pulls velocity toward this multiple of the look vector. */
export const BOOST_TARGET = 1.5;
export const BOOST_ADD = 0.1;

/**
 * Unit look vector for a mineflayer yaw/pitch pair.
 *
 * MINEFLAYER'S PITCH IS POSITIVE-UP; the protocol's is positive-down. Getting that backwards
 * produces a bot that dives when told to climb, which is both the most likely mistake here and the
 * hardest to spot from a log — so the two conventions are converted in exactly one place, this one.
 */
export function lookVector(yaw: number, pitch: number): Vec3Like {
  const cosPitch = Math.cos(pitch);
  return {
    x: -Math.sin(yaw) * cosPitch,
    y: Math.sin(pitch),
    z: -Math.cos(yaw) * cosPitch,
  };
}

const length = (v: Vec3Like): number => Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
const horizontal = (v: Vec3Like): number => Math.sqrt(v.x * v.x + v.z * v.z);

/**
 * One tick of vanilla's elytra branch of `LivingEntity.travel`.
 *
 * The three shaping terms, in the order vanilla applies them:
 *
 *  1. LIFT — gravity is scaled by `-1 + 0.75·cos²(pitch)`, so a level wing cancels most of the fall
 *     and a steep one cancels almost none.
 *  2. SINK-TO-SPEED — while descending, a tenth of the downward motion is redirected along the look
 *     vector. This is why a glide accelerates as it falls.
 *  3. PULL-UP — with the nose above the horizon, horizontal speed is traded for climb at 3.2×. This
 *     is the term that makes a rocket-boosted climb possible at all, and the one that misbehaves if
 *     the pitch sign convention is wrong.
 *
 * Then velocity is steered toward the look bearing at 10% per tick, and drag is applied.
 */
export function stepElytra(state: FlightState, yaw: number, pitch: number): FlightState {
  const look = lookVector(yaw, pitch);
  // Vanilla works in protocol pitch (positive down); ours is positive up.
  const protocolPitch = -pitch;

  const lookHoriz = horizontal(look);
  const speedHoriz = horizontal(state.velocity);
  const lookLen = length(look);

  let cosSq = Math.cos(protocolPitch);
  cosSq = cosSq * cosSq * Math.min(1, lookLen / 0.4);

  let { x: vx, y: vy, z: vz } = state.velocity;

  // 1. Lift.
  vy += GRAVITY * (-1 + cosSq * 0.75);

  // 2. Sinking converts altitude into forward motion.
  if (vy < 0 && lookHoriz > 0) {
    const traded = vy * -0.1 * cosSq;
    vy += traded;
    vx += (look.x * traded) / lookHoriz;
    vz += (look.z * traded) / lookHoriz;
  }

  // 3. Nose up trades forward motion for climb.
  if (protocolPitch < 0 && lookHoriz > 0) {
    const traded = speedHoriz * -Math.sin(protocolPitch) * 0.04;
    vy += traded * 3.2;
    vx -= (look.x * traded) / lookHoriz;
    vz -= (look.z * traded) / lookHoriz;
  }

  // Steer the existing speed toward where we are looking.
  if (lookHoriz > 0) {
    vx += ((look.x / lookHoriz) * speedHoriz - vx) * 0.1;
    vz += ((look.z / lookHoriz) * speedHoriz - vz) * 0.1;
  }

  vx *= DRAG.x;
  vy *= DRAG.y;
  vz *= DRAG.z;

  return {
    velocity: { x: vx, y: vy, z: vz },
    position: {
      x: state.position.x + vx,
      y: state.position.y + vy,
      z: state.position.z + vz,
    },
  };
}

/**
 * The per-tick firework boost, applied while a rocket is burning.
 *
 * Vanilla adds `look·0.1 + (look·1.5 − velocity)·0.5` every tick the rocket is attached, which pulls
 * velocity toward 1.5 blocks/tick along the look vector rather than simply adding to it. That
 * distinction matters: it means a boost is worth most when it is fired while slow or off-bearing,
 * and that holding the nose steady during the burn is what converts rockets into distance.
 */
export function applyBoost(velocity: Vec3Like, yaw: number, pitch: number): Vec3Like {
  const look = lookVector(yaw, pitch);
  return {
    x: velocity.x + look.x * BOOST_ADD + (look.x * BOOST_TARGET - velocity.x) * 0.5,
    y: velocity.y + look.y * BOOST_ADD + (look.y * BOOST_TARGET - velocity.y) * 0.5,
    z: velocity.z + look.z * BOOST_ADD + (look.z * BOOST_TARGET - velocity.z) * 0.5,
  };
}

/**
 * Pitch to hold, in mineflayer's positive-up radians.
 *
 * Climb hard while below the target, hold a shallow nose-down at altitude — a slight descent is what
 * keeps a glide fast, because term 2 above converts it straight back into forward speed.
 *
 * The climb angle is capped well short of vertical on purpose: past roughly 40° the pull-up term
 * takes more horizontal speed than the boost replaces, and the bot mushes upward losing ground
 * speed. Steeper is not faster.
 */
export function pitchFor(currentY: number, targetY: number): number {
  const error = targetY - currentY;
  if (error > 30) return 0.6;
  if (error > 5) return 0.35;
  if (error < -30) return -0.35;
  if (error < -5) return -0.15;
  return -0.05;
}

/** Yaw that points from `here` at `there`, in mineflayer's convention (atan2(-dx, -dz)). */
export function yawToward(here: Vec3Like, there: Vec3Like): number {
  return Math.atan2(-(there.x - here.x), -(there.z - here.z));
}

/**
 * Protocol degrees for the wire, matching mineflayer's own conversion in physics.js exactly.
 *
 * `180 − yaw°` is not a tidier way to write `yaw°`; the two differ by a half turn, and using the
 * wrong one flies the bot precisely backwards while every distance check and log line reports it
 * steering correctly. Pitch flips sign because mineflayer's is positive-up and the protocol's is
 * positive-down.
 */
export function toProtocolAngles(yaw: number, pitch: number): { yaw: number; pitch: number } {
  return { yaw: 180 - (yaw * 180) / Math.PI, pitch: (-pitch * 180) / Math.PI };
}
