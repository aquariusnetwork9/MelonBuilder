/**
 * Offline proof of the walkway scaffold.
 *
 * This file exists because on 2026-08-12 the scaffold shipped six defects in one afternoon, every
 * one of them found by the operator looking at the build in-world rather than by anything here:
 *
 *   1. staircase steps emitted as bare diagonals — unplaceable, you cannot click a diagonal face
 *   2. cells ordered so consecutive targets sat at opposite ends of a catwalk, ~50 blocks apart
 *   3. the stair-to-spine landing routed straight through module bands and was chopped into stubs
 *   4. one shared staircase for every deck, so five bots jammed on the same two blocks of quartz
 *   5. a walkway at level 1, which lays curbs down every aisle of the floor the bots travel on
 *   6. the stair lane keyed off `floor(y/4)` after the level spacing changed to 3, so levels 12
 *      and 15 built the same staircase into each other
 *
 * Every one was cheap to catch here and expensive to catch there. The invariants below are written
 * so that each of those six fails loudly, and so does the class of bug each belongs to.
 *
 * The most valuable check is the last: WALK THE PLAN. It builds the same standability graph the
 * pathfinder uses and breadth-first searches from the floor, because a walkway a bot cannot reach is
 * indistinguishable from no walkway at all — and that, not any of the six above, was what actually
 * stalled the fleet.
 */
import { readLitematic, localIndex } from './dist/plan/litematic.js';
import { planScaffold } from './dist/plan/scaffold.js';
import { resolvePalette } from './dist/plan/palette.js';

let passed = 0;
let failed = 0;
const ok = (label, condition) => {
  if (condition) { passed += 1; console.log(`  ok   ${label}`); }
  else { failed += 1; console.log(`  FAIL ${label}`); }
};
const eq = (label, actual, expected) =>
  ok(actual === expected ? label : `${label} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`,
     actual === expected);

const SCHEMATIC = 'schematics/MelonBank_stash_40K_OW_FINAL.litematic';
const LEVELS = (process.env.SCAFFOLD_LEVELS ?? '5,10,15,19').split(',').map(Number);
const OPTIONS = { deck: 'quartz_block', lantern: 'sea_lantern', lanternEvery: 6 };

const schem = await readLitematic(SCHEMATIC);
const region = schem.regions[0];
const { size } = region;
const resolved = resolvePalette(region.palette);
const schematicName = (x, y, z) => {
  if (x < 0 || y < 0 || z < 0 || x >= size.x || y >= size.y || z >= size.z) return '';
  return resolved.entries[region.indices[localIndex(size, x, y, z)]]?.blockName ?? '';
};
const schematicSolid = (x, y, z) => {
  const n = schematicName(x, y, z);
  return n !== '' && !n.endsWith('air') && n !== 'water';
};

const plan = planScaffold(region, { ...OPTIONS, levels: LEVELS });
const cells = plan.cells;
const key = (x, y, z) => `${x},${y},${z}`;
const scaffoldAt = new Set(cells.map((c) => key(c.x, c.y, c.z)));

console.log(`\n[1. the plan is non-trivial]  ${cells.length} cell(s) over levels ${LEVELS.join(',')}`);
{
  ok('it planned something', cells.length > 1000);
  ok('it uses the deck material', cells.some((c) => c.item === OPTIONS.deck));
  ok('it lights itself', cells.some((c) => c.item === OPTIONS.lantern));
  ok('it marks the centre in something that is not the build material',
    cells.some((c) => c.role === 'marker' && c.item !== OPTIONS.deck && c.item !== OPTIONS.lantern));
}

console.log('\n[2. it never fights the schematic]');
{
  const collisions = cells.filter((c) => schematicSolid(c.x, c.y, c.z));
  eq('no scaffold cell lands where the build wants a block', collisions.length, 0);
  const outside = cells.filter((c) =>
    c.x < 0 || c.y < 0 || c.z < 0 || c.x >= size.x || c.y >= size.y || c.z >= size.z);
  eq('no scaffold cell falls outside the schematic', outside.length, 0);
}

console.log('\n[3. every cell is placeable when its turn comes — defect 1]');
{
  /** A block is placed by clicking a FACE, so a diagonal neighbour is not a support. */
  const placed = new Set();
  let orphans = 0;
  const firstFew = [];
  for (const c of cells) {
    const faces = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
    const supported = faces.some(([dx, dy, dz]) => {
      const [nx, ny, nz] = [c.x + dx, c.y + dy, c.z + dz];
      return ny === 0 || placed.has(key(nx, ny, nz)) || schematicSolid(nx, ny, nz);
    });
    if (!supported) { orphans += 1; if (firstFew.length < 3) firstFew.push(`${c.role} L${c.y}`); }
    placed.add(key(c.x, c.y, c.z));
  }
  eq(`no cell hangs unsupported at its turn${firstFew.length ? ` — e.g. ${firstFew.join(', ')}` : ''}`, orphans, 0);
}

console.log('\n[4. consecutive targets are neighbours, not opposite ends — defect 2]');
{
  let total = 0;
  let long = 0;
  let worst = 0;
  for (let i = 1; i < cells.length; i += 1) {
    const a = cells[i - 1];
    const b = cells[i];
    const d = Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.z - b.z);
    total += d;
    if (d > 4) long += 1;
    if (d > worst) worst = d;
  }
  const mean = total / (cells.length - 1);
  ok(`mean step between targets is ${mean.toFixed(2)} blocks (must be under 2)`, mean < 2);
  ok(`long hops are rare: ${long} of ${cells.length} (must be under 2%)`, long < cells.length * 0.02);
}

console.log('\n[5. walkways leave room to stand in — defect 5 and the every-level trap]');
{
  /**
   * A SHAFT IS A COLUMN ON PURPOSE, so it is not evidence of the bug this check hunts.
   *
   * The bug is a deck at every level: a walkway at y=N needs y=N+1 and y=N+2 free or there is nowhere
   * to stand on it, and stacking them three deep builds a solid quartz wall instead of twenty-one
   * walkways. That is about SURFACES YOU STAND ON. A ladder shaft is a surface you CLIMB — every cell
   * has a cell above it by definition, which is the entire point — so counting its 611 cells as
   * headroom violations condemns the design for working.
   *
   * Excluded like 'stair' before it, and not on trust: invariant 8 walks the plan with the same
   * climbable rules the pathfinder uses and proves every deck is reachable through these columns.
   */
  const walkable = cells.filter((c) => c.role !== 'stair' && c.role !== 'ladder');
  let blocked = 0;
  for (const c of walkable) {
    if (scaffoldAt.has(key(c.x, c.y + 1, c.z)) || scaffoldAt.has(key(c.x, c.y + 2, c.z))) blocked += 1;
  }
  ok(`walkway cells with a walkway in their headroom: ${blocked} of ${walkable.length} (must be under 1%)`,
    blocked < walkable.length * 0.01);

  const sorted = [...LEVELS].sort((a, b) => a - b);
  let tightest = Infinity;
  for (let i = 1; i < sorted.length; i += 1) tightest = Math.min(tightest, sorted[i] - sorted[i - 1]);
  ok(`levels are at least 3 apart (tightest ${tightest}) — closer stacks into a solid wall`, tightest >= 3);
  /* A staircase and the centre marker BOTH start from the floor; a walkway must not sit on it. */
  eq('no walkway is laid on the floor, where the bots travel and restock',
    cells.filter((c) => c.y === 1 && c.role !== 'stair' && c.role !== 'marker').length, 0);
}

console.log('\n[6. no two bots are sent to the same staircase — defects 4 and 6]');
{
  const lanes = new Map();
  for (const level of LEVELS) {
    const one = planScaffold(region, { ...OPTIONS, levels: [level] });
    /* Staircases climb along X now, so what distinguishes them is the ROW they occupy. */
    lanes.set(level, [...new Set(one.cells.filter((c) => c.role === 'stair').map((c) => c.z))].sort((a, b) => a - b));
  }
  const all = [...lanes.values()].flat();
  eq(`stair rows are unique across levels (${JSON.stringify(Object.fromEntries(lanes))})`,
    new Set(all).size, all.length);

  /** Two bots planning different levels must not both be told to build the same cell. */
  const owner = new Map();
  let contested = 0;
  for (const level of LEVELS) {
    for (const c of planScaffold(region, { ...OPTIONS, levels: [level] }).cells) {
      const k = key(c.x, c.y, c.z);
      const held = owner.get(k);
      if (held !== undefined && held !== level && c.role !== 'marker') contested += 1;
      else owner.set(k, level);
    }
  }
  ok(`cells two bots would both build: ${contested} (crossings are allowed, must stay under 100)`, contested < 100);
}

console.log('\n[6b. what ONE BOT plans is what this file signs off — the sharding trap]');
{
  /**
   * THE FLEET DOES NOT BUILD THE PLAN THIS FILE CHECKS unless these two agree.
   *
   * Every invariant here plans the whole ladder in one call. The bots never do that: scaffold-loop.sh
   * gives each bot SCAFFOLD_LEVELS=<one level>, because a level is the only safe shard unit. So the
   * thing under test and the thing being built were different objects, and nothing noticed when they
   * diverged — `bothSides` keyed off a spacing derived from the levels array, which is Infinity for a
   * one-element array, so each bot laid catwalks down BOTH sides of every band. 41,865 blocks built
   * against 22,713 verified, in a geometry no test had ever seen, and the operator pulled the surplus
   * out of the world by hand.
   *
   * So: plan each level alone, union the cells, and demand it equals the ladder-wide plan.
   */
  const whole = new Set(plan.cells.map((c) => key(c.x, c.y, c.z)));
  const perLevel = new Set();
  for (const level of LEVELS) {
    for (const c of planScaffold(region, { ...OPTIONS, levels: [level] }).cells) {
      perLevel.add(key(c.x, c.y, c.z));
    }
  }
  const extra = [...perLevel].filter((k) => !whole.has(k)).length;
  const missing = [...whole].filter((k) => !perLevel.has(k)).length;
  eq(`one-level plans add up to the ladder plan — ${perLevel.size} vs ${whole.size} cells ` +
     `(${extra} the bots would build unchecked, ${missing} verified but never built)`, extra + missing, 0);
}

console.log('\n[7. every storage layer is within reach of a walkway]');
{
  /**
   * MODEL THE REACH THE BOTS ACTUALLY USE. This check invented its own and got it wrong twice.
   *
   * `inReach()` in blocks.ts and hoppers.ts is:  eye = feet + 1.62;  eye->cell centre <= reach - 0.5.
   * This file measured from the FEET and treated the envelope as symmetric about them, which is
   * wrong in both shape and size — Minecraft measures from the eye, so the reachable band sits 1.62
   * higher than modelled and extends much further UP than DOWN. Combined with an earlier bug that
   * refused downward reach outright, that is what produced a six-deck ladder with a deck at level 3
   * the operator then had to remove by hand.
   *
   * Reach is 4.5 on 6b6t (operator: "reach on 6b is set to vanilla ... placement is 4.5"). The 0.5
   * margin is the bots' own, covering the clicked face sitting half a block off the cell centre.
   */
  const REACH = Number(process.env.PLACEMENT_REACH ?? 4.5);
  const EYE = 1.62;
  const MARGIN = 0.5;
  const BAND_DEPTH = 3;
  const surfaces = [0, ...LEVELS];
  const uncovered = [];
  let topStorage = 0;
  for (let y = 1; y < size.y; y += 1) {
    for (let x = 0; x < size.x && topStorage < y; x += 1) {
      for (let z = 0; z < size.z && topStorage < y; z += 1) {
        const n = schematicName(x, y, z);
        if (n === 'chest' || n === 'hopper') topStorage = y;
      }
    }
  }
  for (let layer = 1; layer <= topStorage; layer += 1) {
    const reachable = surfaces.some((s) => {
      const eye = s + 1 + EYE;              // stands ON surface s, so feet are s+1
      const dy = layer + 0.5 - eye;         // to the cell CENTRE, as inReach() does
      return Math.hypot(BAND_DEPTH, dy) <= REACH - MARGIN;
    });
    if (!reachable) uncovered.push(layer);
  }
  eq(`every storage layer 1..${topStorage} is placeable from some surface` +
     `${uncovered.length ? ` — missing ${uncovered.join(',')}` : ''}`, uncovered.length, 0);
}

console.log('\n[8. WALK THE PLAN — can a bot actually get to every walkway? — defect 3]');
{
  /**
   * The check that matters. A walkway nobody can reach is not a walkway, and this is the only
   * invariant here that would have caught the chopped landing: every other test passed while the
   * staircase joined to nothing.
   *
   * Same rules the bots walk under: no digging, no parkour, step up or down at most one block.
   */
  /**
   * LADDERS ARE MOVEMENT, NOT SCENERY, and this check has to know that or it condemns the design.
   *
   * mineflayer-pathfinder registers `ladder` as a climbable and calls getMoveUp/getMoveDown for every
   * node; a climbable is a vertical move at cost 1 with nothing to place. Verified in the installed
   * source. Since 2026-08-13 the ladder shafts ARE the vertical circulation of the build — the
   * staircases are gone — so a BFS that only allows one-block steps would report every deck above
   * the floor as stranded and fail a design that works.
   *
   * A ladder cell is not solid (you pass through it) and it is not standable ground either; it is a
   * column you can move up and down inside, which is exactly how it is modelled below.
   */
  const ladderCells = new Set(
    cells.filter((c) => c.item === 'ladder').map((c) => key(c.x, c.y, c.z)),
  );
  const isLadder = (x, y, z) => ladderCells.has(key(x, y, z));
  const solid = (x, y, z) =>
    !isLadder(x, y, z) && (schematicSolid(x, y, z) || scaffoldAt.has(key(x, y, z)));
  const standable = (x, y, z) =>
    y > 0 && y + 1 < size.y &&
    (isLadder(x, y, z) || (solid(x, y - 1, z) && !solid(x, y, z) && !solid(x, y + 1, z)));

  const start = [];
  for (let x = 0; x < size.x; x += 1) {
    for (let z = 0; z < size.z; z += 1) if (standable(x, 1, z)) start.push([x, 1, z]);
  }
  ok(`the floor offers somewhere to start (${start.length} standable cells)`, start.length > 0);

  const seen = new Set(start.map(([x, y, z]) => key(x, y, z)));
  const queue = [...start];
  const STEPS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  while (queue.length > 0) {
    const [x, y, z] = queue.pop();
    for (const [dx, dz] of STEPS) {
      for (const dy of [0, 1, -1]) {
        const [nx, ny, nz] = [x + dx, y + dy, z + dz];
        const k = key(nx, ny, nz);
        if (seen.has(k)) continue;
        if (!standable(nx, ny, nz)) continue;
        // Stepping UP one block needs clearance over the block being climbed.
        if (dy === 1 && solid(x, y + 2, z)) continue;
        seen.add(k);
        queue.push([nx, ny, nz]);
      }
    }
    // Straight up and down INSIDE a ladder column — the move pathfinder gets for free from a
    // climbable, and the only way to reach a deck now that the staircases are gone.
    if (isLadder(x, y, z)) {
      for (const dy of [1, -1]) {
        const k = key(x, y + dy, z);
        if (seen.has(k) || !standable(x, y + dy, z)) continue;
        seen.add(k);
        queue.push([x, y + dy, z]);
      }
    }
  }

  const walkway = cells.filter((c) => c.role === 'catwalk' || c.role === 'spine');
  const stranded = walkway.filter((c) => !seen.has(key(c.x, c.y + 1, c.z)));
  const byLevel = new Map();
  for (const c of stranded) byLevel.set(c.y, (byLevel.get(c.y) ?? 0) + 1);
  const pct = ((stranded.length / walkway.length) * 100).toFixed(1);
  ok(`walkway cells a bot can walk to from the floor: ${walkway.length - stranded.length}/${walkway.length}` +
     ` (${pct}% stranded${byLevel.size ? `, by level ${JSON.stringify(Object.fromEntries(byLevel))}` : ''})`,
     stranded.length < walkway.length * 0.02);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
