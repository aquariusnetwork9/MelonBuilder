/**
 * CAN THE FLEET ACTUALLY BUILD THIS, IN THIS ORDER? — the hostile version.
 *
 * Operator, 2026-08-13, after layer 4 came back 80 out of 80 unreachable: "thats the entire reason
 * we're building the catwalks and ladders. I'm sick of this half baked shit... you need to fight
 * yourself on every single thing you fix."
 *
 * They are right, and invariant 7 in verify-scaffold.mjs is the reason this file exists. That check
 * asks "is layer L within reach of SOME surface" using `hypot(3, dy) <= 4.0` — the distance from an
 * IDEALISED standing spot to the far row of a band. It certified layer 4 with 0.46 blocks of margin
 * and the fleet then failed every single cell of it. A check that models the best case is not a
 * check; it is an opinion with arithmetic attached.
 *
 * So this one assumes nothing:
 *
 *   1. IT SIMULATES THE BUILD ORDER. A layer is built against the world as it exists AT THAT MOMENT
 *      — earlier layers present, later ones absent. Reach is not a property of the finished stash;
 *      it is a property of the half-finished one, which is the only state the bots ever work in.
 *   2. THE STANDING SPOT MUST BE REAL. Not "3 blocks away in the aisle" — an actual cell with a
 *      floor under it, air at head height, that a bot could occupy.
 *   3. THE STANDING SPOT MUST BE REACHABLE ON FOOT from where the bots start, through the scaffold
 *      that exists at that point: walking, one-block steps, bounded drops, and ladders. A spot the
 *      bot cannot get to is not a spot.
 *   4. IT USES THE DRIVERS' OWN REACH MODEL: eye = feet + 1.62, distance to the cell CENTRE, budget
 *      reach - 0.5.
 *
 * It reports the first layer that cannot be built, because that is where the fleet will stop — and
 * on 2026-08-13 it stopped exactly there.
 */
import { readLitematic, localIndex } from './dist/plan/litematic.js';

const FILE = process.env.SCHEMATIC
  ?? 'out/schematics/MelonBank_stash_10k_walkways_LADDERS_cw90.litematic';
const REACH = Number(process.env.PLACEMENT_REACH ?? 4.5);
const EYE = 1.62;
const MARGIN = 0.5;
const BUDGET = REACH - MARGIN;
const MAX_DROP = Number(process.env.WALK_MAX_DROP ?? 3);

const schem = await readLitematic(FILE);
const region = schem.regions[0];
const { size } = region;
const names = region.palette.map((e) => String(e.name ?? '').replace('minecraft:', ''));
const at = (x, y, z) =>
  (x < 0 || y < 0 || z < 0 || x >= size.x || y >= size.y || z >= size.z)
    ? '' : names[region.indices[localIndex(size, x, y, z)]];

const isAir = (n) => n === '' || n.endsWith('air');
const isLadder = (n) => n === 'ladder';
/** Solid = you cannot occupy it and you can stand on it. Ladders are neither. */
const isSolidName = (n) => !isAir(n) && n !== 'water' && !isLadder(n);

const key = (x, y, z) => `${x},${y},${z}`;

/**
 * Reachability through a PARTIAL build: only cells whose layer is already built exist.
 * `builtUpTo` is a predicate on y.
 */
function reachableSpots(exists) {
  const solid = (x, y, z) => exists(y) && isSolidName(at(x, y, z));
  const ladder = (x, y, z) => exists(y) && isLadder(at(x, y, z));
  const standable = (x, y, z) =>
    y > 0 && y + 2 < size.y &&
    (ladder(x, y, z) || (solid(x, y - 1, z) && !solid(x, y, z) && !solid(x, y + 1, z)));

  const seen = new Set();
  const queue = [];
  /* Start anywhere on the floor a bot could be standing. */
  for (let x = 0; x < size.x; x += 1) {
    for (let z = 0; z < size.z; z += 1) {
      if (standable(x, 1, z)) { seen.add(key(x, 1, z)); queue.push([x, 1, z]); }
    }
  }

  const STEPS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  while (queue.length > 0) {
    const [x, y, z] = queue.pop();
    for (const [dx, dz] of STEPS) {
      /* step up 1, level, or fall up to MAX_DROP */
      for (let dy = 1; dy >= -MAX_DROP; dy -= 1) {
        const [nx, ny, nz] = [x + dx, y + dy, z + dz];
        const k = key(nx, ny, nz);
        if (seen.has(k)) continue;
        if (!standable(nx, ny, nz)) continue;
        if (dy === 1 && solid(x, y + 2, z)) continue; // no headroom to climb
        seen.add(k);
        queue.push([nx, ny, nz]);
        break; // landed
      }
    }
    if (ladder(x, y, z)) {
      for (const dy of [1, -1]) {
        const k = key(x, y + dy, z);
        if (!seen.has(k) && standable(x, y + dy, z)) { seen.add(k); queue.push([x, y + dy, z]); }
      }
    }
  }
  return seen;
}

const inReach = (fx, fy, fz, cx, cy, cz) => {
  const ex = fx + 0.5, ey = fy + EYE, ez = fz + 0.5;
  const dx = (cx + 0.5) - ex, dy = (cy + 0.5) - ey, dz = (cz + 0.5) - ez;
  return Math.sqrt(dx * dx + dy * dy + dz * dz) <= BUDGET;
};

/* Every cell the build actually places, by layer. */
const cellsByLayer = new Map();
let topLayer = 0;
for (let y = 0; y < size.y; y += 1) {
  const list = [];
  for (let z = 0; z < size.z; z += 1) {
    for (let x = 0; x < size.x; x += 1) {
      const n = at(x, y, z);
      if (isAir(n) || n === 'water') continue;
      list.push([x, y, z, n]);
    }
  }
  if (list.length > 0) { cellsByLayer.set(y, list); topLayer = y; }
}

const ORDER = (process.env.BUILD_ORDER ?? '')
  .split(',').map((s) => s.trim()).filter(Boolean).map(Number);

/** Default order = what the supervisor does today: strictly bottom-up, layer at a time. */
const order = ORDER.length > 0 ? ORDER : [...cellsByLayer.keys()].sort((a, b) => a - b);

console.log(`\nBUILD-ORDER REACHABILITY — ${FILE.split('/').pop()}`);
console.log(`reach ${REACH} (budget ${BUDGET}), eye +${EYE}, max drop ${MAX_DROP}`);
console.log(`order: ${order.join(',')}\n`);
console.log('layer  cells   unreachable   verdict');

let firstFailure = null;
const built = new Set();
for (const y of order) {
  const cells = cellsByLayer.get(y) ?? [];
  /**
   * Layer 0 is the floor, laid on the world's own ground, which is not in the schematic. Checking it
   * against an empty schematic reports 100% unreachable — an artifact of the model, not a finding.
   */
  if (y === 0) {
    console.log(`${String(y).padStart(5)}  ${String(cells.length).padStart(5)}   ${String(0).padStart(11)}   ok (floor, laid on world terrain)`);
    built.add(y);
    continue;
  }
  /* The world as it stands when this layer begins: everything already built. */
  const exists = (yy) => built.has(yy);
  const spots = reachableSpots(exists);

  let bad = 0;
  const sample = [];
  for (const [cx, cy, cz, n] of cells) {
    let ok = false;
    for (const s of spots) {
      const [sx, sy, sz] = s.split(',').map(Number);
      if (Math.abs(sx - cx) > 5 || Math.abs(sz - cz) > 5 || Math.abs(sy - cy) > 6) continue;
      if (inReach(sx, sy, sz, cx, cy, cz)) { ok = true; break; }
    }
    if (!ok) { bad += 1; if (sample.length < 3) sample.push(`${n}@${cx},${cy},${cz}`); }
  }

  const pct = cells.length > 0 ? ((bad / cells.length) * 100).toFixed(1) : '0.0';
  const verdict = bad === 0 ? 'ok' : `${pct}% UNREACHABLE`;
  console.log(`${String(y).padStart(5)}  ${String(cells.length).padStart(5)}   ${String(bad).padStart(11)}   ${verdict}`);
  if (bad > 0 && firstFailure === null) firstFailure = { y, bad, total: cells.length, sample };

  built.add(y);
}

console.log('');
if (firstFailure === null) {
  console.log('EVERY layer is buildable in this order.');
  process.exit(0);
}
console.log(`FIRST WALL: layer ${firstFailure.y} — ${firstFailure.bad} of ${firstFailure.total} cells have`);
console.log('no standable, reachable position within reach at the moment that layer is built.');
console.log(`e.g. ${firstFailure.sample.join(', ')}`);
console.log('');
console.log('This is a BUILD ORDER result, not a geometry one: the scaffold that would make these');
console.log('cells reachable is scheduled after the storage that needs it.');
process.exit(1);
