/**
 * TEMPORARY WORKING SURFACES FOR A BUILD THAT HAS NONE.
 *
 * The 40k schematic is a floor at layer 0, twenty-one layers of chests and hoppers, and a ceiling.
 * Between the floor and the ceiling there is NOTHING TO STAND ON — 81% of every storage layer is
 * open air, and the 19% that is solid is the storage itself. A bot on the floor can reach about four
 * layers up and then it is finished: on 2026-08-12 the fleet ran for four and a half hours, relogged
 * roughly twenty times per bot, and placed zero blocks, because every remaining cell in the band was
 * one no bot could stand within reach of. The pathfinder was right every time; the pass counted the
 * refusal as `unreachable` and said nothing.
 *
 * The fix, from the operator: put walkways around the towers at several levels. This module plans
 * them. Nothing here is clever — it is a staircase and some lines — but three properties matter and
 * each one is load-bearing:
 *
 *   1. EVERY CELL IS PLACEABLE FROM THE ONE BEFORE IT. The staircase rises one block up and one
 *      across per step, so a bot standing on step N can always reach step N+1; each catwalk grows
 *      outward from the staircase. There is no bootstrapping problem and no air placement.
 *   2. NOTHING COLLIDES WITH THE BUILD. Catwalks run in the aisles and the staircase climbs an
 *      X-gap that is open from the floor to the ceiling. Every emitted cell is checked against the
 *      schematic and dropped if the schematic wants that space, so the scaffold can never seal a
 *      storage cell — the failure that cost the 19k site 1,264 hoppers.
 *   3. IT IS LIT. Sea lanterns every few blocks along each line, at the operator's request. Layer 0
 *      is the only lit layer in the schematic, and after the fleet moved from flying to walking the
 *      damage log filled with drownings and mobs. A walkway nobody can spawn on is worth more than
 *      the quartz it costs.
 *
 * The scaffold is left standing when the build finishes. It costs about six double chests of quartz
 * and it is how the operator reaches their own stash at height.
 */
import type { Region } from './litematic.js';
import { localIndex } from './litematic.js';
import { resolvePalette } from './palette.js';

export interface ScaffoldCell {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly item: string;
  /** What this cell is for, so a log line can say more than "a block". */
  readonly role: 'stair' | 'spine' | 'catwalk' | 'landing' | 'marker' | 'ladder';
  /**
   * Blockstate properties, for the few cells where the block is not orientation-free.
   *
   * Only ladders use this so far, and they must: a ladder hangs on the face of a neighbouring block
   * and `facing` names which side the climber is on. Emitting one without it produces a ladder the
   * server places against whatever it likes, or refuses outright.
   */
  readonly properties?: Readonly<Record<string, string>>;
}

export interface ScaffoldOptions {
  /** Y levels that get a walkway deck. A bot standing here can work the next few layers up. */
  readonly levels: readonly number[];
  /** Walking surface material. */
  readonly deck: string;
  /** Light source, laid into the line itself so it is walkable. */
  readonly lantern: string;
  /** One lantern every N cells along a line. */
  readonly lanternEvery: number;
  /**
   * Marks the middle of the footprint — the spot to stand for the dupe, since every chunk has to be
   * inside the tick radius of wherever the player is. Operator: "find the middle spot of the stash
   * and mark it with like redstone blocks or something NOT white lol" — the whole build is quartz
   * and sea lanterns, so a white marker in a white building marks nothing.
   */
  readonly marker?: string;
}

export interface ScaffoldPlan {
  readonly cells: readonly ScaffoldCell[];
  /** Human-readable geometry notes for the log — no world coordinates, local only. */
  readonly notes: readonly string[];
}

/** Local occupancy of the schematic: does the build itself want this cell? */
function occupancy(region: Region): (x: number, y: number, z: number) => boolean {
  const resolved = resolvePalette(region.palette);
  return (x, y, z) => {
    if (x < 0 || y < 0 || z < 0 || x >= region.size.x || y >= region.size.y || z >= region.size.z) {
      return true; // outside the schematic counts as "do not build here"
    }
    const index = region.indices[localIndex(region.size, x, y, z)] as number;
    const name = resolved.entries[index]?.blockName;
    return name !== undefined && name.length > 0 && !name.endsWith('air');
  };
}

/**
 * Staircases each deck builds, spread across the platform.
 *
 * Operator: "I really only need stairs every few chunks anyways, like maybe 10 stairs across the
 * whole platform." Five decks x two apiece is exactly that, and because every deck owns its own
 * lanes no two bots ever share a step — the thing that had five of them jammed on one staircase.
 * The redundancy is worth having on its own: a blocked or griefed stair stops being a single point
 * of failure for a whole deck.
 */
const STAIRS_PER_DECK = Number(process.env['SCAFFOLD_STAIRS_PER_DECK'] ?? 1);

/**
 * Vertical spacing between walkway levels, and the divisor that gives each level its own stair lane.
 *
 * IT MUST MATCH THE ACTUAL SPACING. The lane index was `floor(y / 4)` from when decks were four
 * apart; the spacing then changed to three and this did not, so levels 12 and 15 both mapped to lane
 * 3 and two bots built the same staircase into each other — a pile of quartz in an aisle with both
 * of them standing in it. Deriving it from the levels array does not work either, because each bot
 * plans a single level and a one-element array has no spacing to measure. So it is stated once, here,
 * and every level divides by it.
 */
/**
 * LADDER SHAFTS INSTEAD OF STAIRCASES — OFF BY DEFAULT, DELIBERATELY.
 *
 * Ladders are the better design and the important half is proven: 16,716 of 16,716 walkway cells
 * reachable with no staircases at all, and mineflayer-pathfinder treats a ladder as a climbable worth
 * cost 1, verified in the installed source. But two invariants still fail — four spine cells with
 * nothing to place against, and 112 cells where the per-level plans and the ladder-wide plan
 * disagree.
 *
 * That second one is the signature of the most expensive bug of this build: `bothSides` diverged the
 * same way and the fleet laid 41,865 blocks of a geometry no test had checked, which the operator
 * then removed by hand. Their words, and they are right: these bots "have a history of placing a
 * whole bunch of nonsense after an update to the schematics".
 *
 * So the default stays the design that passes every invariant. Set SCAFFOLD_LADDERS=1 to work on the
 * ladder version; do not regenerate a schematic with it until `npm test` is green.
 */
const LADDERS = process.env['SCAFFOLD_LADDERS'] === '1';

const LEVEL_STEP = Number(process.env['SCAFFOLD_LEVEL_STEP'] ?? 3);

/** Where a staircase starts its run along X. Kept off the edge so it never lands on a spine. */
const STAIR_START_X = Number(process.env['SCAFFOLD_STAIR_START_X'] ?? 4);

/** Contiguous runs of `true` in a boolean array, as [start, end] inclusive. */
function runs(flags: readonly boolean[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let start = -1;
  for (let i = 0; i < flags.length; i += 1) {
    if (flags[i] === true && start < 0) start = i;
    if (flags[i] !== true && start >= 0) {
      out.push([start, i - 1]);
      start = -1;
    }
  }
  if (start >= 0) out.push([start, flags.length - 1]);
  return out;
}

export function planScaffold(region: Region, options: ScaffoldOptions): ScaffoldPlan {
  const solid = occupancy(region);
  const notes: string[] = [];
  const { size } = region;

  /**
   * READ THE MODULE GRID OFF THE SCHEMATIC rather than hard-coding it. The 40k happens to be 242
   * modules of 8x3 on a 16x16 grid, but the next site will not be, and a scaffold that assumes the
   * wrong spacing builds a walkway through the middle of a storage column.
   *
   * A "storage layer" is the first layer above the floor that has anything in it.
   */
  let probeY = -1;
  for (let y = 1; y < size.y; y += 1) {
    let any = false;
    for (let z = 0; z < size.z && !any; z += 1) {
      for (let x = 0; x < size.x; x += 1) if (solid(x, y, z)) { any = true; break; }
    }
    if (any) { probeY = y; break; }
  }
  if (probeY < 0) return { cells: [], notes: ['the schematic has nothing above the floor'] };

  const rowUsed: boolean[] = [];
  for (let z = 0; z < size.z; z += 1) {
    let used = false;
    for (let x = 0; x < size.x; x += 1) if (solid(x, probeY, z)) { used = true; break; }
    rowUsed.push(used);
  }
  const columnUsed: boolean[] = [];
  for (let x = 0; x < size.x; x += 1) {
    let used = false;
    for (let z = 0; z < size.z; z += 1) if (solid(x, probeY, z)) { used = true; break; }
    columnUsed.push(used);
  }

  const bands = runs(rowUsed);
  const xGaps = runs(columnUsed.map((used) => !used)).filter(([a, b]) => b - a >= 3);
  if (bands.length === 0 || xGaps.length === 0) {
    return { cells: [], notes: ['could not find module bands or an open column to climb'] };
  }

  /**
   * THE STAIRCASE AND THE SPINE SHARE AN AISLE BUT NOT A LINE. Putting them on the same X would run
   * the staircase directly over the spine, and a bot walking the spine would headbutt the step above
   * it — a one-wide walkway with a wall across it is not a walkway. Two blocks apart, joined by a
   * landing at each deck level, costs four blocks and avoids that entirely.
   */
  /* Each deck picks its own staircase lane from `xGaps` inside the level loop below. */

  /**
   * The two spines sit on the OUTERMOST clear columns, so the catwalks they join span every module
   * in the band — including the ones against the outside wall, which a spine placed at an interior
   * aisle would leave stranded.
   */
  const clear = columnUsed.map((used) => !used);
  const nearX = clear.indexOf(true);
  const farX = clear.lastIndexOf(true);
  if (nearX < 0 || farX <= nearX) {
    return { cells: [], notes: ['no clear column on either edge to run a spine down'] };
  }

  notes.push(`module bands: ${bands.length} across Z, aisle columns: ${xGaps.length} across X`);
  notes.push(`spines down both edges, ${farX - nearX} apart; catwalks snake between them`);
  notes.push(`${STAIRS_PER_DECK} staircase(s) per deck in their own aisle columns — no two bots share a step`);

  const cells: ScaffoldCell[] = [];
  const taken = new Set<string>();
  let skipped = 0;
  const key = (x: number, y: number, z: number): string => `${x},${y},${z}`;

  const put = (
    x: number,
    y: number,
    z: number,
    role: ScaffoldCell['role'],
    item: string,
    properties?: Readonly<Record<string, string>>,
  ): void => {
    if (solid(x, y, z)) { skipped += 1; return; }
    const k = key(x, y, z);
    if (taken.has(k)) return;
    taken.add(k);
    cells.push(properties === undefined ? { x, y, z, item, role } : { x, y, z, item, role, properties });
  };

  const levels = [...options.levels].filter((y) => y > 0 && y < size.y).sort((a, b) => a - b);
  /**
   * THREE IS THE FLOOR ON WALKWAY SPACING, AND IT IS PHYSICS, NOT TASTE.
   *
   * The operator asked for "just the one walkway on every layer". You cannot have one: a walkway at
   * level N occupies y=N, and standing on it needs y=N+1 and y=N+2 free for the bot's feet and head.
   * A walkway at every level in the same aisle is not twenty-one walkways, it is a solid quartz wall
   * twenty-one blocks tall with nowhere to stand in it. Three apart is the densest that leaves a bot
   * room to walk, and it is what this warns about if a caller asks for closer.
   */
  let levelSpacing = Infinity;
  for (let i = 1; i < levels.length; i += 1) {
    levelSpacing = Math.min(levelSpacing, (levels[i] as number) - (levels[i - 1] as number));
  }
  if (levels.length < 2) levelSpacing = Infinity;
  if (levelSpacing < 3) {
    notes.push(
      `WARNING: walkway levels are ${levelSpacing} apart — a bot needs 2 blocks of headroom, so ` +
        'anything closer than 3 stacks into a solid wall it cannot stand in',
    );
  }
  const top = levels.length > 0 ? (levels[levels.length - 1] as number) : 0;
  const stairZ = Math.max(0, Math.floor((size.z - top) / 2));

  /**
   * EMISSION ORDER IS THE PLAN. Every other driver in this codebase sorts its work bottom-up and
   * snakes along rows, which is right for filling a solid volume and WRONG for a one-wide walkway:
   * sorted that way the first cell of a catwalk is its far end, hanging in the air a hundred blocks
   * from anything a bot can stand on. So the cells come out of here in the order they must be built
   * — climb to the deck, join the staircase to the spine, grow the spine out from the join, grow
   * each catwalk out from the spine — and blocks.ts leaves a scaffold plan's order alone.
   *
   * Every cell is therefore adjacent to one already placed, all the way back to the floor.
   */
  /**
   * ONE ARM AT A TIME, NOT ALTERNATING SIDES.
   *
   * The first version of this walked out from the centre a step at a time in both directions at
   * once — centre, +1, -1, +2, -2 — which keeps every cell supported but puts CONSECUTIVE TARGETS ON
   * OPPOSITE ENDS OF THE CATWALK. The canary showed it immediately: "closed on the target in 1
   * hop(s) — started 49 blocks out", over and over, twelve seconds apart, for cells that are
   * neighbours in the finished walkway. The bot was ping-ponging the full width of the site to lay a
   * straight line.
   *
   * Running each arm to its end keeps the support property (the first cell of the second arm is
   * adjacent to the centre, which is already down) and makes every other step a single block.
   */
  const outward = (centre: number, min: number, max: number): number[] => {
    const order: number[] = [centre];
    for (let x = centre + 1; x <= max; x += 1) order.push(x);
    for (let x = centre - 1; x >= min; x -= 1) order.push(x);
    return order;
  };

  /**
   * WHICH ROWS THE CATWALKS CLAIM — decided ONCE, before anything else, because the staircases have
   * to avoid them.
   *
   * How many sides a band needs is derived, not chosen. A bot's feet are one block above whatever it
   * stands on, and its reach is 4.0; the worst cell is the far row of a band, three across:
   *
   *     walkway 4 below the cell   sqrt(3^2 + 3^2) = 4.24   OUT of reach  -> both sides needed
   *     walkway 3 below            sqrt(3^2 + 2^2) = 3.61   in reach      -> one side is enough
   *
   * At the old four-layer spacing the far row of every band's top layer was unreachable from a single
   * side — 8% of the build, evenly spread, which is the exact shape of the stall that cost an
   * afternoon. Three-layer spacing removes that at the source rather than paying for a second line.
   */
  /**
   * SAME TRAP AS THE STAIR LANE, AND IT WAS NOT LEARNED THE FIRST TIME. See LEVEL_STEP above: a bot
   * plans ONE level, so `levelSpacing` measured off a one-element array is Infinity, so this read
   * `Infinity > 3` and every bot laid catwalks down BOTH sides of every band. The verifier plans the
   * whole ladder at once, measures a real spacing of 3, and validates the single-sided plan — so the
   * fleet was building 41,865 blocks of a geometry no test had ever checked, against the 22,713 that
   * was signed off. That is most of the "extra walkways" the operator was pulling out by hand.
   *
   * Use the STATED spacing, exactly as the stair lane does, so one level and the full ladder agree.
   */
  const bothSides = process.env['SCAFFOLD_BOTH_SIDES'] === '1'
    || (process.env['SCAFFOLD_BOTH_SIDES'] !== '0' && LEVEL_STEP > 3);
  const aisles: number[] = [];
  for (const [bandStart, bandEnd] of bands) {
    const sides = bothSides ? [bandStart - 1, bandEnd + 1] : [bandStart - 1];
    for (const z of sides) {
      const pick = z >= 0 && rowUsed[z] !== true ? z : bandEnd + 1;
      if (pick >= 0 && pick < size.z && rowUsed[pick] !== true && !aisles.includes(pick)) aisles.push(pick);
    }
  }
  aisles.sort((a, b) => a - b);

  /**
   * ROWS NO CATWALK USES — where the staircases go, and the reason this file has a checker.
   *
   * The staircases used to climb through the aisle COLUMNS, rising one block of Z per step. Every
   * invariant passed and the result was unusable: catwalks run along X at fixed rows and span the
   * full width, so a catwalk at level N sits directly on top of its own staircase's lower steps and
   * seals the headroom. `verify-scaffold.mjs` walked the plan from the floor and found 0 of 24,872
   * walkway cells reachable — a bot standing on step one had a quartz block where its head goes.
   *
   * A staircase therefore climbs along X, inside a row that no catwalk will ever claim, so nothing
   * can be built above it by construction. Runs of two or more free rows are needed because the
   * stair is two wide.
   */
  const freeRuns: Array<[number, number]> = [];
  {
    let start = -1;
    for (let z = 0; z <= size.z; z += 1) {
      const usable = z < size.z && rowUsed[z] !== true && !aisles.includes(z);
      if (usable && start < 0) start = z;
      if (!usable && start >= 0) {
        if (z - start >= 2) freeRuns.push([start, z - 1]);
        start = -1;
      }
    }
  }
  if (freeRuns.length === 0) {
    return { cells: [], notes: ['every open row is claimed by a catwalk — nowhere to put a staircase'] };
  }
  notes.push(`${freeRuns.length} row(s) free of catwalks for staircases to climb in`);

  /**
   * LADDER SHAFTS — the whole vertical circulation of the build, in two cells of footprint.
   *
   * Emitted ONCE, not per deck, because one shaft serves every level. Each is a quartz column with
   * ladders hung down one face, running from the floor to just above the top deck, sited in a row no
   * catwalk claims so it never fights a deck block. A short connector at each deck level joins the
   * ladder to the nearest catwalk, so stepping off is a walk rather than a leap.
   *
   * Spacing follows the operator's instruction — "one every 3 chunks along the big walkways, like 5
   * of them" — so they are spread along X at a fixed chunk interval rather than clustered.
   *
   * FACING matters and is not decoration: a ladder hangs on the face of its support, and the
   * blockstate names the side the climber is on. The support sits at z, the ladder at z+1, so the
   * ladder faces SOUTH (+z), exactly as the one the operator placed by hand reported in F3.
   */
  /**
   * ONE BOT OWNS THE SHAFTS, and it is stated rather than derived — the same trap as LEVEL_STEP and
   * `bothSides` before it, both of which broke because a single-level plan cannot see the ladder it
   * belongs to. A shaft serves every deck, so if every level's plan emits it, four bots each build
   * the same 168 cells: 288 contested cells, caught by invariant 6.
   *
   * The lowest deck owns them. A plan that includes it builds the shafts; every other plan leaves
   * them alone, and the ladder-wide plan still contains them exactly once.
   */
  const SHAFT_OWNER = Number(process.env['SCAFFOLD_LADDER_OWNER_LEVEL'] ?? 5);
  const ownsShafts = LADDERS && levels.includes(SHAFT_OWNER);
  /**
   * THE STATED LADDER, NOT THIS PLAN'S SLICE OF IT — the third time this exact trap has been paid for.
   *
   * LEVEL_STEP was derived from the levels array and two decks built the same staircase into each
   * other. `bothSides` was derived from it and the fleet laid 41,865 blocks the tests had never seen.
   * This one is the same shape: a shaft serves EVERY deck, so its height is a property of the ladder,
   * and a bot handed SCAFFOLD_LEVELS=5 has `levels = [5]` and topped its shaft out at y7 — a stub
   * ending fourteen blocks below the deck it was supposed to reach. The whole-plan check builds it to
   * y21 and signs that off, so what was verified and what gets built were 112 cells apart.
   *
   * The divergence is invisible in-world until a bot climbs to the top of a ladder and finds nothing.
   */
  const ladderDecks = (process.env['SCAFFOLD_LEVELS'] ?? '5,10,15,19')
    .split(',')
    .map((n) => Number(n.trim()))
    .filter((n) => Number.isFinite(n) && n > 0 && n < size.y);
  const decks = ladderDecks.length > 0 ? ladderDecks : levels;
  /**
   * START AT y=2, NOT y=1. A shaft rooted on the floor puts two blocks in the aisle at exactly the
   * height the bots travel and restock at — the level-1 curb the operator made me strip out of the
   * 40k by hand. Beginning one block up leaves the floor clear and still lets a bot step off the
   * floor straight into the ladder, which is an ordinary one-block move up.
   */
  const SHAFT_BASE = 2;
  const shaftEvery = Math.max(1, Number(process.env['SCAFFOLD_LADDER_EVERY_CHUNKS'] ?? 3)) * 16;
  const topDeck = decks.length > 0 ? Math.max(...decks) : 0;
  const shaftTop = Math.min(size.y - 1, topDeck + 2);
  /**
   * SITE THE SHAFTS ON A GRID, NOT DOWN ONE ROW.
   *
   * This walked X only and took `freeRuns[0]` for the row, so every shaft landed in the same line of
   * Z — two of them, both against the north edge, on a site 96 blocks deep. A bot working the far
   * south of the build would have walked the length of the site to find a way up, which is the
   * problem ladders exist to remove, not a smaller version of it.
   *
   * Stepping both axes by the same chunk interval spreads them over the footprint. The Z step lands
   * on the nearest run of rows no catwalk claims, so a shaft still never fights a deck block.
   */
  const shaftSites: Array<{ sx: number; supportZ: number; ladderZ: number; aisle: number }> = [];
  if (LADDERS && topDeck > 0) {
    const rows: Array<[number, number]> = [];
    for (let target = 0; target < size.z; target += shaftEvery) {
      const run = freeRuns.reduce(
        (best, r) => (Math.abs(r[0] - target) < Math.abs(best[0] - target) ? r : best),
        freeRuns[0] as [number, number],
      );
      if (!rows.includes(run)) rows.push(run);
    }
    for (const run of rows) {
      const supportZ = run[0];
      const ladderZ = supportZ + 1;
      if (ladderZ >= size.z || ladderZ > run[1]) continue;
      const aisle = aisles.reduce(
        (best, az) => (Math.abs(az - ladderZ) < Math.abs(best - ladderZ) ? az : best),
        aisles[0] as number,
      );
      for (let sx = STAIR_START_X; sx < size.x - 1; sx += shaftEvery) {
        let clear = true;
        for (let y = SHAFT_BASE; y <= shaftTop && clear; y += 1) {
          if (solid(sx, y, supportZ) || solid(sx, y, ladderZ)) clear = false;
        }
        if (clear) shaftSites.push({ sx, supportZ, ladderZ, aisle });
      }
    }
  }

  let shafts = 0;
  if (ownsShafts && topDeck > 0) {
    for (const { sx, supportZ, ladderZ, aisle: nearestAisle } of shaftSites) {
      for (let y = SHAFT_BASE; y <= shaftTop; y += 1) {
        put(sx, y, supportZ, 'ladder', options.deck);
        put(sx, y, ladderZ, 'ladder', 'ladder', { facing: 'south' });
      }
      /**
       * Connectors for THE WHOLE LADDER, not just this plan's levels.
       *
       * The owner builds the shaft, and the shaft has to join the catwalk at EVERY deck — including
       * the decks other bots are building. Reading `levels` here gave the level-5 bot connectors at
       * level 5 only, so decks 10, 15 and 19 had a ladder running past them with no way to step off:
       * 112 cells that the ladder-wide plan contained and no single-level plan ever built. The same
       * stated-not-derived rule as LEVEL_STEP and the shaft owner itself.
       */
      for (const deck of decks) {
        /**
         * STEP OFF THE LADDER SIDEWAYS TOO — the operator's addition, 2026-08-13, and it closes a
         * contention hole rather than a geometry one.
         *
         * The connector leaves the shaft in exactly ONE direction, so a deck landing is a single
         * cell. That is fine for one bot and wrong for seven: whoever is standing on that cell is a
         * closed door for every other bot on the ladder, and the one behind it has nowhere to go but
         * back down. It is the same failure that produced "bot_5 is vibrating, stuck" on the
         * staircases — a bot occupying the only cell the plan gives it — and ladders were supposed to
         * be the end of that, not a taller version of it.
         *
         * A pad either side of the ladder turns a one-exit landing into a three-exit one for two
         * blocks per deck: 32 across the whole 10k. The pair on the SUPPORT row goes first, because
         * it clicks against the solid quartz column; the pair on the ladder row then clicks against
         * those. Nothing here has to be placed against the ladder itself, which is a face mineflayer
         * will not reliably accept as a reference block.
         */
        for (const dx of [-1, 1]) {
          put(sx + dx, deck, supportZ, 'landing', options.deck);
          put(sx + dx, deck, ladderZ, 'landing', options.deck);
        }
        const lo = Math.min(ladderZ, nearestAisle);
        const hi = Math.max(ladderZ, nearestAisle);
        for (let z = lo; z <= hi; z += 1) {
          if (z === ladderZ) continue; // the ladder itself is the way up, not a floor cell
          put(sx, deck, z, 'landing', options.deck);
        }
      }
      shafts += 1;
    }
  }
  notes.push(
    shafts > 0
      ? `${shafts} ladder shaft(s) every ${shaftEvery} blocks, floor to y${shaftTop} — no staircases`
      : 'no room for a ladder shaft in any catwalk-free row',
  );

  for (const y of levels) {
    /**
     * EVERY DECK GETS ITS OWN STAIRCASE.
     *
     * The first version built ONE staircase and had every level share it, which I waved off as minor
     * contention. It is not minor. Each bot builds one deck, so five bots all climb and place on the
     * same one-wide stair at the same time: the server shoves entities apart, so they knock each
     * other off the steps, stand in each other's target cells, and none of them makes progress. The
     * operator watched it happen — "the bots are getting stuck on stairs" — with all five stacked on
     * the same two blocks of quartz.
     *
     * Spreading them across aisle columns costs 120 blocks for the whole site and removes the
     * contention completely rather than reducing it. It also leaves the finished stash with a way up
     * near each corner instead of one staircase in the middle.
     */
    /**
     * The lane is keyed off the LEVEL, not its index in `levels`. Each bot plans a single deck, so
     * an index is always 0 and every bot picked the same lane again — which is the bug this whole
     * change exists to fix. A function of `y` gives the same answer whether one deck is planned or
     * all five, so the bots and the exported schematic agree.
     */
    const base = (Math.round(y / LEVEL_STEP) * STAIRS_PER_DECK) % freeRuns.length;
    const myRuns = Array.from(
      { length: STAIRS_PER_DECK },
      (_, i) => freeRuns[(base + i) % freeRuns.length] as [number, number],
    );

    /**
     * Climb the staircase to this deck: one block up and one across per step.
     *
     * EACH STEP NEEDS A SUPPORT BLOCK UNDER IT, and this is not decoration. A step is diagonal to
     * the step below it, and you cannot place a block against a diagonal — placement clicks a FACE.
     * The first plan of this file emitted a bare diagonal and the checker found all nineteen steps
     * unplaceable: a bot standing on step N would have had to place step N+1 against thin air. So
     * each step lays a support at the lower level first, one across from the step below it (a face),
     * and then the step itself directly on top of that support (another face). The result is a
     * two-deep tread, which climbs exactly like a vanilla staircase.
     */
    /**
     * TWO BLOCKS WIDE, because a one-wide staircase makes the bot stand exactly where it has to
     * place next. The operator watched it happen: "bot_5 is vibrating, stuck" — the bot walks
     * onto the tread, finds its own body occupying the cell the plan wants filled, fails the
     * placement, steps back, and does it again. A second lane gives it somewhere to stand while it
     * builds the first, and somewhere to pass when two bots meet.
     *
     * It also makes the stair walkable in practice rather than in principle: pathfinder will not
     * commit to a one-wide diagonal with a drop on both sides nearly as readily as a two-wide one.
     */
    /**
     * NO STAIRCASES. LADDERS REPLACE THEM ENTIRELY — operator's call, 2026-08-13.
     *
     * A staircase is a diagonal run of treads, each needing a support underneath, two rows wide so a
     * bot has somewhere to stand while building it: on the order of eighty blocks per deck, laid
     * across an aisle the fleet then has to walk. That last part is what killed it. The treads sit in
     * the aisles, bots path onto them, oscillate on their own tread, and "the bots are stuck on
     * stairs" became the most repeated sentence of the build.
     *
     * A ladder shaft is 21 quartz and 21 ladders, occupies TWO CELLS of footprint, obstructs no
     * aisle, and serves EVERY deck from one column instead of one deck each. mineflayer-pathfinder
     * treats a ladder as a climbable: `getMoveUp`/`getMoveDown` run for every node and a climbable
     * costs 1 with no block placement, so vertical travel stops being a construction problem and
     * becomes an ordinary move. Verified in the installed pathfinder source, not assumed.
     *
     * The shafts are emitted ONCE for the whole build, below this loop — a shaft is not per-deck.
     */
    const stairRows: Array<{ z: number[]; endX: number }> = [];
    if (!LADDERS) {
      for (const run of myRuns) {
        /* Two adjacent free rows: one to build from, one to stand in. */
        const rows = [run[0], run[0] + 1 <= run[1] ? run[0] + 1 : run[0]];
        /* Climb along X so the ROW stays constant, which keeps catwalks off the top of it. */
        const startX = STAIR_START_X;
        for (let stepY = 1; stepY <= y; stepY += 1) {
          const x = startX + stepY;
          if (x >= size.x) break;
          for (const z of rows) {
            if (stepY > 1) put(x, stepY - 1, z, 'stair', options.deck);
            put(x, stepY, z, 'stair', stepY % options.lanternEvery === 0 ? options.lantern : options.deck);
          }
        }
        stairRows.push({ z: rows, endX: Math.min(startX + y, size.x - 1) });
      }
    }

    /**
     * LANDING: STEP OFF THE STAIRCASE AND REACH THE EDGE SPINE — AS A DOGLEG, NOT A STRAIGHT LINE.
     *
     * Running straight along X from the staircase to the edge looks obvious and is broken: the
     * staircase rises one block of Z per step, so the z it arrives at is wherever it lands, and that
     * is usually INSIDE a module band. Every module the straight line crossed was dropped by the
     * collision guard, which chopped the landing into disconnected stubs — 96 cells site-wide — and
     * left the staircase joined to nothing. The bots would have climbed to a deck and been unable to
     * walk off it.
     *
     * So go in two legs, each of which is guaranteed clear by construction: first along Z inside the
     * staircase's own aisle column (open from floor to ceiling), out to the nearest band aisle ROW;
     * then along X down that row, which is air at every x because that is what makes it an aisle.
     */
    /**
     * LANDING: ONE LEG, ALONG THE STAIRCASE'S OWN FREE ROW, OUT TO THE EDGE SPINE.
     *
     * The earlier dogleg existed because a stair that climbed in Z arrived at whatever row it landed
     * on, usually inside a module band, and a straight run from there was chopped to stubs by the
     * collision guard. Climbing along X removes the problem instead of routing around it: the stair
     * finishes in the same free row it started in, and a free row is air at every x by definition.
     */
    /**
     * THE LANDING RUNS AWAY FROM THE STAIRCASE, NEVER BACK OVER IT.
     *
     * The staircase climbs along +X from x=4, so its steps occupy every x below the top. A landing
     * that heads back toward x=0 is therefore laid directly on top of its own lower steps, two and
     * three blocks above them — which buries the staircase: standing on step N needs air where the
     * landing now is, so the climb dead-ends partway up. `verify-scaffold.mjs` caught it as level 18
     * being 100% stranded while the staircase itself had zero headroom conflicts, which is what
     * pointed at the landing rather than the stair.
     *
     * So the landing continues in the direction of travel, out to the FAR edge, and the far spine is
     * what it joins. The near spine is reached the other way round — the catwalks span the full width
     * and are built from the far side inward.
     */
    let landingZ = 0;
    for (const stair of stairRows) {
      landingZ = stair.z[0] as number;
      for (const z of stair.z) {
        for (let x = stair.endX; x <= farX; x += 1) put(x, y, z, 'landing', options.deck);
      }
    }

    /**
     * WITH NO STAIRCASE, THE SPINE HAS NOTHING TO START FROM — so it stops going first.
     *
     * A spine runs down the outermost CLEAR column, which is what makes it useful: the catwalks it
     * joins span every module in the band, including the ones against the outside wall. It is also
     * what leaves it with no support. A clear column has no schematic block anywhere along it, so a
     * spine cell can only be placed against the spine cell before it, and the chain has to be started
     * by something. Under the staircase design the landing ran out to `farX` and started it. There is
     * no landing now, so the first cell of every deck's far spine hung in the air — four cells, one
     * per deck, and every one of them the FIRST thing a bot would have tried to place.
     *
     * Order under ladders follows the actual support chain: floor, shaft, connector, the one catwalk
     * line the connector lands on, then the spines grown out from that line, then the rest of the
     * lines off the spines. Every cell is placed against one already down, all the way to the floor.
     */
    if (!LADDERS) {
      /* Spine down the FAR edge — the side the staircase arrives on. */
      for (const z of outward(landingZ, 0, size.z - 1)) {
        put(farX, y, z, 'spine', z % options.lanternEvery === 0 ? options.lantern : options.deck);
      }
    }

    const lit = (n: number): string => (n % options.lanternEvery === 0 ? options.lantern : options.deck);
    const home = shaftSites[0];
    const homeAisle = home === undefined ? (aisles[0] as number) : home.aisle;
    if (LADDERS) {
      /* The line the ladder lands on, grown out from the connector in both directions. */
      for (const x of outward(home === undefined ? nearX : home.sx, nearX, farX)) {
        put(x, y, homeAisle, 'catwalk', lit(x));
      }
      /* Both spines, started where that line met the edge. */
      for (const edge of [farX, nearX]) {
        for (const z of outward(homeAisle, 0, size.z - 1)) put(edge, y, z, 'spine', lit(z));
      }
    }

    /**
     * CATWALKS: one line along X per module band, in the aisle immediately beside it — and SNAKED
     * between a spine on each edge, which is the operator's fix and it is worth its extra 176 blocks
     * many times over.
     *
     * Watching the canary: "the bot is going from one end of the current leg to the other, placing
     * one block at a time... maybe it should spread from a corner or hallway running full length".
     * Exactly right. With one spine up the middle every line has to be built as two arms, so the bot
     * finishes an arm at one edge and walks the full width back to the middle to start the next —
     * 44 crossings of the site per deck, each about ninety blocks, for a straight line. With a spine
     * on BOTH edges the lines alternate direction and every line ENDS where the next one STARTS: the
     * walk between them is the three to seven blocks along the edge, and nothing else.
     *
     * One catwalk per band, not two, is still deliberate. The catwalk only has to DELIVER the bot to
     * the band — once there it steps onto the finished module top, a solid 8x3 surface at deck level,
     * and works upward from there placing the layers it stands on.
     */
    /**
     * BOTH SIDES OF EVERY BAND — the operator's "circle every tower", and the reach arithmetic says
     * it is not optional.
     *
     * A band is three deep. From a catwalk on one side only, the far row sits three blocks away, and
     * a bot whose feet are one above the deck reaches a cell three across and three up at distance
     * 4.24 — past PLACEMENT_REACH of 4.0. So a single-sided deck can place the near two rows of all
     * four layers and then leaves the far row of the TOP layer of every band unplaceable: about 8% of
     * the build, spread evenly, which is precisely the shape of stall that cost today four and a half
     * hours. With a catwalk on each side no row is more than two away and every layer is in reach.
     *
     * The second line costs another 3,872 blocks a deck. In the operator's units that is under a
     * tenth of a dub for the whole site.
     */
    /**
     * ONE CATWALK PER BAND, NOT TWO — and this reverses an earlier decision, so here is why.
     *
     * The reach arithmetic says a bot standing on a catwalk cannot reach the far row of the top
     * layer of its band: three across and three up is 4.24, past a reach of 4.0. That is true, and
     * it is why this briefly put a catwalk on each side of every band. But it assumes the bot STAYS
     * on the catwalk, and it does not have to. Once a band is built up to deck height its own top
     * surface is one block above the catwalk beside it, so the bot steps up onto the module and
     * works the layers above from there. The catwalk only has to DELIVER it to the band.
     *
     * The operator, looking at the result in-world: "so can we remove these walkways right here? they
     * seem unnecessary". They were — two lines in a three-wide aisle with a one-block slot left
     * between them, for reach that the module top already provides. Dropping the second line halves
     * the catwalk cost of every deck.
     *
     * SCAFFOLD_BOTH_SIDES=1 puts them back if the unreachable count ever says the module-top route
     * is not working.
     */
    /**
     * HOW MANY SIDES A BAND NEEDS IS A FUNCTION OF HOW FAR DOWN THE WALKWAY IS. Not a preference,
     * and not something to flip by hand — so it is derived.
     *
     * A bot standing on a walkway has its feet one block above it, and reach 4.0 from there. The
     * worst cell in a band is the far row, three across:
     *
     *     walkway 4 below the cell   sqrt(3^2 + 3^2) = 4.24   OUT of reach  -> both sides needed
     *     walkway 3 below            sqrt(3^2 + 2^2) = 3.61   in reach      -> one side is enough
     *
     * With decks every four layers the far row of every band's top layer was unreachable from one
     * side — about 8% of the build, evenly spread, which is exactly the stall shape that cost an
     * afternoon. Tightening the spacing to three removes that problem at its source instead of
     * paying for a second line of catwalk to work around it.
     */


    aisles.forEach((z, line) => {
      /**
       * The first line runs away from the near spine and OPENS the far edge; the far spine is laid
       * as soon as that line reaches it, so every later line has a supported cell to start from at
       * whichever end it begins.
       */
      /* Start from the FAR edge, because that is the side the staircase and its landing arrive on. */
      const outbound = line % 2 === 0;
      const from = outbound ? farX : nearX;
      const to = outbound ? nearX : farX;
      const step = outbound ? -1 : 1;
      for (let x = from; outbound ? x >= to : x <= to; x += step) {
        put(x, y, z, 'catwalk', x % options.lanternEvery === 0 ? options.lantern : options.deck);
      }
      if (line === 0 && !LADDERS) {
        /* The first line reaches the near edge; its spine can be laid as soon as it gets there. */
        for (const sz of outward(z, 0, size.z - 1)) {
          put(nearX, y, sz, 'spine', sz % options.lanternEvery === 0 ? options.lantern : options.deck);
        }
      }
    });
  }

  /**
   * MARK THE MIDDLE. Every chunk of the stash has to be inside the tick radius of the player for the
   * dupe to fire, so "where is the centre" is an operational question, not a decorative one — and in
   * a building made entirely of quartz and sea lanterns, a white marker is invisible. Hence redstone.
   *
   * The exact centre usually lands inside a module, where nobody can stand, so the marker goes on the
   * nearest cell that is actually open: a short pillar off the floor, and the deck cell closest to
   * the middle on every walkway level, so the centre is findable from wherever you happen to be.
   */
  const marker = options.marker ?? 'redstone_block';
  const centreX = (size.x - 1) / 2;
  const centreZ = (size.z - 1) / 2;
  const fromCentre = (x: number, z: number): number => Math.hypot(x - centreX, z - centreZ);

  let pillarX = -1;
  let pillarZ = -1;
  let bestOpen = Infinity;
  for (let z = 0; z < size.z; z += 1) {
    for (let x = 0; x < size.x; x += 1) {
      if (solid(x, 1, z) || solid(x, 2, z) || solid(x, 3, z)) continue;
      const d = fromCentre(x, z);
      if (d < bestOpen) { bestOpen = d; pillarX = x; pillarZ = z; }
    }
  }
  if (pillarX >= 0) {
    for (let y = 1; y <= 3; y += 1) put(pillarX, y, pillarZ, 'marker', marker);
    notes.push(`centre marked in ${marker}, ${bestOpen.toFixed(1)} block(s) off the true middle`);
  }

  for (const y of levels) {
    let closest = -1;
    let bestDeck = Infinity;
    for (let i = 0; i < cells.length; i += 1) {
      const cell = cells[i] as ScaffoldCell;
      if (cell.y !== y) continue;
      const d = fromCentre(cell.x, cell.z);
      if (d < bestDeck) { bestDeck = d; closest = i; }
    }
    if (closest >= 0) {
      const cell = cells[closest] as ScaffoldCell;
      cells[closest] = { ...cell, item: marker, role: 'marker' };
    }
  }

  const lanterns = cells.filter((c) => c.item === options.lantern).length;
  notes.push(`${cells.length} cell(s): ${lanterns} ${options.lantern}, ${cells.length - lanterns} ${options.deck}`);
  if (skipped > 0) notes.push(`${skipped} cell(s) dropped where the schematic wants the space`);
  return { cells, notes };
}
