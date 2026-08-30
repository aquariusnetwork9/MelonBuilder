// Verification of the orientation math and tower generation.
// Run from C:\Users\hellj\StashBuilder after `npx tsc --build`.
import { Vec3 } from 'vec3';
import {
  OPPOSITE, HORIZONTALS, vectorFor,
  yawLookingAt, yawForChestFacing,
  clickedFaceForHopperFacing, hopperFacingFromClickedFace,
  generatePlacements,
} from './dist/geometry.js';
import { validateGeometry, maxSquareFootprint, scaffoldColumnFor } from './dist/builder.js';
import { scrub } from './dist/logger.js';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
};

// --- 1. mineflayer yaw convention: yaw = atan2(-dx, -dz) --------------------------------------
console.log('\n[1] yawLookingAt matches mineflayer atan2(-dx,-dz)');
// Compare as ANGLES, not as raw numbers: yawLookingAt normalises into [0, 2pi) while atan2 returns
// (-pi, pi], so south and east legitimately differ by 2pi while pointing the same way.
const TAU = 2 * Math.PI;
const sameAngle = (a, b) => {
  let d = (a - b) % TAU;        // (-2pi, 2pi)
  if (d < 0) d += TAU;          // [0, 2pi)
  return d < 1e-9 || TAU - d < 1e-9;
};
for (const dir of HORIZONTALS) {
  const v = vectorFor(dir);
  const expected = Math.atan2(-v.x, -v.z);
  check(`look ${dir}`, sameAngle(yawLookingAt(dir), expected),
    `${yawLookingAt(dir)} vs ${expected}`);
}
check('north == 0', Math.abs(yawLookingAt('north') - 0) < 1e-9);
check('west == pi/2', Math.abs(yawLookingAt('west') - Math.PI / 2) < 1e-9);
check('south == pi', Math.abs(yawLookingAt('south') - Math.PI) < 1e-9);
check('east == 3pi/2', Math.abs(yawLookingAt('east') - 3 * Math.PI / 2) < 1e-9);
// All four must be normalised into [0, 2pi) so the Placer's yaw cache cannot see a phantom 2pi jump.
check('all yaws normalised to [0,2pi)',
  HORIZONTALS.every(d => yawLookingAt(d) >= 0 && yawLookingAt(d) < 2 * Math.PI));

// --- 2. Chest facing = opposite of look direction -----------------------------------------------
console.log('\n[2] chest facing round-trip (facing = opposite(lookDir))');
for (const want of HORIZONTALS) {
  const yaw = yawForChestFacing(want);
  // Recover the look direction from the yaw, then apply the vanilla rule.
  const lookDir = HORIZONTALS.find(d => Math.abs(yawLookingAt(d) - yaw) < 1e-9);
  const resulting = OPPOSITE[lookDir];
  check(`chest facing ${want} (bot looks ${lookDir})`, resulting === want, `got ${resulting}`);
}

// --- 3. Hopper: facing = opposite(clicked face), collapsed to down if vertical -----------------
console.log('\n[3] hopper face round-trip');
for (const want of [...HORIZONTALS, 'down']) {
  const face = clickedFaceForHopperFacing(want);
  const resulting = hopperFacingFromClickedFace(face);
  check(`hopper facing ${want} (click ${face} face)`, resulting === want, `got ${resulting}`);
}
// The critical case: feeding straight down means clicking the TOP of the block below.
{
  const target = new Vec3(10, 70, 10);
  const facing = 'down';
  const reference = target.plus(vectorFor(facing));
  const faceVector = vectorFor(OPPOSITE[facing]);
  check('down-hopper reference is the block below',
    reference.equals(target.offset(0, -1, 0)), `got ${reference}`);
  check('down-hopper faceVector is +Y (clicks the top face)',
    faceVector.equals(new Vec3(0, 1, 0)), `got ${faceVector}`);
  check('reference + faceVector lands on the target',
    reference.plus(faceVector).equals(target));
}

// --- 4. Tower generation ------------------------------------------------------------------------
console.log('\n[4] tower generation');
const origin = new Vec3(0, 64, 0);
const mk = (pattern, w, d, h, doubleChests = false) =>
  generatePlacements({ pattern, origin, width: w, depth: d, height: h, doubleChests });

{
  const p = mk('hopper-fed-column', 1, 1, 32);
  check('hopper-fed-column has 32 blocks', p.length === 32, `got ${p.length}`);
  check('alternates chest/hopper', p[0].block === 'chest' && p[1].block === 'hopper');
  check('all hoppers face down', p.filter(s => s.block === 'hopper').every(s => s.facing === 'down'));
  check('bottom-up ordering', p.every((s, i) => i === 0 || s.layer >= p[i - 1].layer));
  check('every layer is distinct Y', new Set(p.map(s => s.pos.y)).size === 32);
}
{
  const p = mk('hopper-chain', 1, 1, 10);
  check('hopper-chain: one chest at the base', p.filter(s => s.block === 'chest').length === 1);
  check('hopper-chain: chest is layer 0', p.find(s => s.block === 'chest').layer === 0);
  check('hopper-chain: 9 hoppers above', p.filter(s => s.block === 'hopper').length === 9);
}
{
  const p = mk('chest-slab', 3, 3, 20);
  check('3x3x20 slab = 180 chests', p.length === 180, `got ${p.length}`);
  // Checkerboard facing must mean no two horizontally-adjacent chests share a facing,
  // which is what makes vanilla auto-pairing impossible.
  const byPos = new Map(p.map(s => [`${s.pos.x},${s.pos.y},${s.pos.z}`, s]));
  let adjacentSame = 0;
  for (const s of p) {
    for (const off of [[1, 0, 0], [0, 0, 1]]) {
      const n = byPos.get(`${s.pos.x + off[0]},${s.pos.y},${s.pos.z + off[2]}`);
      if (n && n.facing === s.facing) adjacentSame++;
    }
  }
  check('singles: no adjacent chest shares a facing', adjacentSame === 0, `${adjacentSame} pairs would merge`);

  const dbl = mk('chest-slab', 3, 3, 2, true);
  check('doubles mode uses one uniform facing', new Set(dbl.map(s => s.facing)).size === 1);
}
{
  const p = mk('chest-column', 5, 5, 8);
  check('column patterns force a 1x1 footprint', p.length === 8, `got ${p.length}`);
}

// --- 5. Reach validation ------------------------------------------------------------------------
console.log('\n[5] geometry validation');
const cfg = { placementReach: 4.0, rotationSettleTicks: 2, placeRetryTicks: 60, inventorySettleTicks: 40, maxPlaceAttempts: 6 };
const site = (w, d, scaffoldColumn = null) => ({
  name: 't', tower: { pattern: 'chest-slab', origin, width: w, depth: d, height: 4, doubleChests: false },
  travelTo: null, supply: null, scaffoldColumn, scaffoldItem: 'cobblestone',
});
// At the default 4.0 reach the horizontal budget is 2.8, so only 1x1 and 2x2 actually fit.
// A 3x3's far corner is 3.16 blocks from a side-centred column — this MUST be refused, because
// accepting it would mean a tower with unreachable holes in it.
check('1x1 accepted', validateGeometry(cfg, site(1, 1)).ok);
check('2x2 accepted', validateGeometry(cfg, site(2, 2)).ok);
check('3x3 rejected at default reach', !validateGeometry(cfg, site(3, 3)).ok);
check('5x5 rejected', !validateGeometry(cfg, site(5, 5)).ok);
check('maxSquareFootprint agrees (2 at reach 4.0)', maxSquareFootprint(cfg) === 2,
  `got ${maxSquareFootprint(cfg)}`);
check('rejection message names the real limit',
  validateGeometry(cfg, site(3, 3)).message.includes('2x2'));
// Raising the reach should unlock a larger footprint, and the validator must agree with itself.
{
  const far = { ...cfg, placementReach: 5.5 };
  const n = maxSquareFootprint(far);
  check(`higher reach unlocks ${n}x${n}`, n >= 3 && validateGeometry(far, site(n, n)).ok);
  check(`and still refuses ${n + 1}x${n + 1}`, !validateGeometry(far, site(n + 1, n + 1)).ok);
}
check('scaffold inside footprint rejected',
  !validateGeometry(cfg, site(2, 2, new Vec3(1, 64, 1))).ok);
// Default column must sit outside the footprint and be centred on the west face.
{
  const s = site(3, 3);
  const col = scaffoldColumnFor(s);
  check('default column is west of the footprint', col.x === -1);
  check('default column is centred on that face', col.z === 1, `got z=${col.z}`);
}

// --- 6. Hover strategy bounds -> moved to verify-hover.mjs ---------------------------------------
// This section used to bound five open-ended vertical RAMPS, because the old probe commanded a rate
// per tick and a 120-tick run at the observed 1.5 blocks/tick would have driven the bot 180 blocks
// into the ceiling. Control-mode flight commands a DESTINATION instead of a rate, so a runaway ramp
// is not a thing that can be expressed any more — the hazard was designed out rather than bounded.
// What replaced these assertions is verify-hover.mjs section 4, which proves a climb terminates in
// the expected number of ticks and lands exactly on its target.

// --- 7. The golden rule: the logger must not emit coordinates ----------------------------------
console.log('\n[7] coordinate scrubbing');
check('bare triple redacted', !scrub('at 1523, 71, -8841').includes('1523'));
check('vec3 toString redacted', !scrub('goal (1523, 71, -8841)').includes('8841'));
check('labelled coords redacted', !scrub('x=1523 y=71 z=-8841').includes('1523'));
check('spaced triple redacted', !scrub('pos 1523 71 -8841').includes('1523'));
check('plain distances survive', scrub('312 blocks remaining').includes('312'));
check('progress survives', scrub('1204/4320 placed (27%)').includes('1204'));

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail === 0 ? 0 : 1;
