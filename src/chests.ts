/**
 * The chest pass: build every double the schematic asks for, and repair the ones that came out wrong.
 *
 * This is the same comparison the survey does, with hands. The survey reads 18,816 planned pairs and
 * says how many are correct; this walks the ones that are not and fixes them, using `ChestPlacer` for
 * every action and `nextStep` for every decision, so build and repair are one code path rather than
 * two that can disagree.
 *
 * Run it dry first (`CHEST_DRY=1`). A dry run touches nothing, needs no material, and prints exactly
 * the work list an armed run would act on -- including the 18 pairs the survey found standing as two
 * separate single chests, which is the defect this whole subsystem exists to make impossible.
 */
import type { Bot } from 'mineflayer';
import pathfinderPackage from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';

import { recordBlocker, routableOnFoot } from './blockers.js';

import { ChestPlacer, type PairJob } from './chestplacer.js';
import { HoverPilot } from './flight/hover.js';
import { pickDiverse } from './flight/hovergeometry.js';
import { loadConfig } from './config.js';
import { connectionForAccount, rosterPath } from './fleet/connection.js';
import { loadRoster } from './fleet/roster.js';
import { Logger, dist, local, progress } from './logger.js';
import { describe, loadBuildFile, toWorld, type BuildPlacement } from './plan/buildfile.js';
import {
  directionBetween,
  nextStep,
  pairChests,
  type ChestCell,
  type ChestPair,
  type ChestType,
  type Horizontal,
  type Occupant,
  type PairObservation,
  type PairStep,
} from './plan/chests.js';
import { localIndex, readLitematic, type Region, type Schematic } from './plan/litematic.js';
import { resolvePalette } from './plan/palette.js';
import { REPLACEABLE } from './placement.js';
import { connectWithRetry, type Session } from './session.js';
import { ensureGear, gearNeeded, hasAnywhere, hasUsableElytra, newGearState } from './gear.js';
import { watchDamage, watchStall, watchStranded, watchWater } from './damage.js';
import { rehome } from './fleet/rehome.js';
import { watchForTeleportRequests } from './operatortp.js';
import { shardOf } from './shard.js';
import { Supplier } from './supply.js';
import { isValidUsername, renderCommand } from './fleet/bootstrap.js';
import { reachSite, settleChunks } from './survey.js';
import { applyTravelRules, horizontalDistance, isPositionLoaded, pruneDistantChunks, walkTowardUntilLoaded } from './world.js';

const { Movements, goals } = pathfinderPackage;
const { GoalBlock, GoalNear } = goals;

const HORIZONTALS = new Set(['north', 'east', 'south', 'west']);
const CHEST_TYPES = new Set(['single', 'left', 'right']);

/**
 * How close to stand. The pair is two adjacent blocks and every click lands on a face between them,
 * so a goal radius of 2 keeps both inside the 4-block interaction reach with room for the bot to
 * settle a fraction of a block off the goal.
 */
const STAND_WITHIN = 2;

/**
 * Bail out at this much health rather than risk a death that drops the whole inventory.
 *
 * Twelve is six hearts — enough headroom to survive one more unlucky fall on the way out, which a
 * threshold of two or four is not.
 */
const LOW_HEALTH = 12;

/**
 * Restock threshold, in chests.
 *
 * Deliberately generous. A resupply trip costs a walk across the site and back, so triggering one at
 * the last chest means the bot is always further from its work than it needs to be — and a trip that
 * starts with an empty bag cannot finish the pair it abandoned.
 */
const CHEST_LOW_WATER = 96;

/**
 * TWELVE STACKS, operator's instruction.
 *
 * The previous value was a full shulker — 27 stacks — chosen so a box came back empty rather than
 * part-drained. That reasoning was about not losing kit, and it is now handled better by leaving
 * spent boxes on the floor for collection. Twelve stacks leaves most of the bag free, which is what
 * the bot actually needs: room for gear, for the other material, and for whatever it picks up off
 * the ground without asking.
 */
/**
 * TWENTY-ONE STACKS. A single-material pass has no one to share the bag with, so the only limits
 * are the gear, the spare shulkers and a free slot to unpack into — and that leaves 21 stacks of
 * chests. The old twelve was inherited from the MIXED block pass, where quartz and sea lanterns
 * split the bag between them; carrying it over to a chests-only pass bought nothing and cost a
 * restock trip for every 768 placed, which on 81,312 chests is over a hundred round trips a bot.
 */
const CHEST_TARGET = 64 * Number(process.env['CHEST_BAG_STACKS'] ?? 21);

/**
 * ONE elytra, and only when the bot has none at all.
 *
 * These carry Unbreaking III — about thirty minutes of flight, far longer than any pass — so spares
 * were solving a problem that does not exist. Six per pass was me chasing a glide that kept dropping,
 * which turned out to be the server cancelling fall-flying for a bot hovering against blocks, and had
 * nothing to do with durability.
 */
const ELYTRA_SPARES = 1;

/**
 * A MILD preference for open air, not a dominant one — in blocks of equivalent reach.
 *
 * This was 100, which made it a filter in all but name, and that broke the build: the bot chose the
 * middle of the aisle for the elbow room, which puts the far row of a two-deep bank at about 3.2
 * blocks — right on the reach budget — and the pass went from 35 placed to 0 of 400.
 *
 * Hugging the face is what the geometry wants. The banks are two deep with a gap between them, so
 * every cell is within about two blocks of SOME face; the bot works the side it can see and flies
 * round for the rest. A bot one block off the face still has air all around it, so it keeps the
 * clear-air benefits — the glide survives and the router has room — while staying close enough to
 * reach the far row comfortably.
 */
const CRAMPED_PENALTY = 0.5;
/** Alternative hover spots per pair, spread across sides — see pickDiverse. */
const SPOT_CANDIDATES = 6;
const SPOT_SEPARATION = 2.5;

/** Total count of an item across the inventory, worn pieces excluded. */
function countCarried(bot: Bot, name: string): number {
  return bot.inventory
    .items()
    .filter((item) => item.name === name)
    .reduce((sum, item) => sum + item.count, 0);
}

interface PlannedPair {
  readonly job: PairJob;
  /** World position used for distance sorting and for pathing. Never logged. */
  readonly centre: Vec3;
  /** Schematic-local layer, and the 16x16 module this pair belongs to. Safe to log. */
  readonly layer: number;
  readonly moduleX: number;
  readonly moduleZ: number;
  readonly localX: number;
  readonly localZ: number;
}

/**
 * The build repeats every 16 blocks horizontally.
 *
 * Each module is a pair of 8x2 chest banks with a row of hoppers feeding each, separated by a
 * three-wide aisle in z, with eight-wide corridors in x. The aisles are open shafts running the full
 * height of the storage layers, so the bot walks them rather than tunnelling — and the work has to be
 * ordered to match, because a stash is not a heap of independent blocks and treating it like one is
 * what had the pathfinder searching for somewhere to stand inside a bank of chests.
 */
const MODULE = 16;

/**
 * Turn one region's chest cells into world-coordinate pairs.
 *
 * The geometry in `plan/chests.ts` never looks at the coordinate frame -- it asks only for facings,
 * types and which half is which -- so the same `ChestPair` describes the plan in schematic-local
 * space and the job in world space. What is NOT safe to assume is that the two frames agree about
 * direction, so the mapping is checked rather than trusted: if a rotation or mirror ever gets
 * enabled, `directionBetween` disagrees with `clickedFace` and the pair is refused instead of being
 * built with its halves swapped.
 */
function planRegion(
  placement: BuildPlacement,
  region: Region,
  log: Logger,
): { pairs: PlannedPair[]; skipped: number } {
  const resolved = resolvePalette(region.palette);
  const cells: ChestCell[] = [];

  for (let y = 0; y < region.size.y; y += 1) {
    for (let z = 0; z < region.size.z; z += 1) {
      for (let x = 0; x < region.size.x; x += 1) {
        const index = region.indices[localIndex(region.size, x, y, z)] as number;
        if (resolved.entries[index]?.blockName !== 'chest') continue;
        const properties = region.palette[index]?.properties ?? {};
        const facing = properties['facing'];
        const type = properties['type'] ?? 'single';
        if (!facing || !HORIZONTALS.has(facing) || !CHEST_TYPES.has(type)) continue;
        cells.push({ x, y, z, facing: facing as Horizontal, type: type as ChestType });
      }
    }
  }

  const pairing = pairChests(cells);
  if (pairing.broken.length > 0) {
    log.error(`${pairing.broken.length} chest(s) in the SCHEMATIC do not describe a valid double — they are skipped`);
  }
  if (pairing.singles.length > 0) {
    log.info(`${pairing.singles.length} single chest(s) in the schematic — not handled by this pass`);
  }

  const pairs: PlannedPair[] = [];
  let skipped = 0;

  for (const pair of pairing.pairs) {
    const firstWorld = toWorld(placement, region.min, pair.first.x, pair.first.y, pair.first.z);
    const secondWorld = toWorld(placement, region.min, pair.second.x, pair.second.y, pair.second.z);
    const plan: ChestPair = {
      first: { ...firstWorld, facing: pair.first.facing, type: pair.first.type },
      second: { ...secondWorld, facing: pair.second.facing, type: pair.second.type },
      clickedFace: pair.clickedFace,
    };

    if (directionBetween(plan.first, plan.second) !== pair.clickedFace) {
      skipped += 1;
      continue;
    }

    pairs.push({
      job: { plan, label: local(pair.first.x, pair.first.y, pair.first.z) },
      centre: new Vec3(
        (firstWorld.x + secondWorld.x) / 2,
        firstWorld.y,
        (firstWorld.z + secondWorld.z) / 2,
      ),
      layer: pair.first.y,
      moduleX: Math.floor(pair.first.x / MODULE),
      moduleZ: Math.floor(pair.first.z / MODULE),
      localX: pair.first.x,
      localZ: pair.first.z,
    });
  }

  if (skipped > 0) {
    log.error(
      `${skipped} pair(s) do not stay adjacent once mapped into the world — the build file's ` +
        'rotation or mirror does not match the geometry. Refusing to build them.',
    );
  }
  return { pairs, skipped };
}

/** "2/3" — this bot is the 2nd of 3. One-based, so the numbers read the way an operator says them. */
export function parseShard(raw: string | undefined): { index: number; of: number } | null {
  const text = (raw ?? '').trim();
  if (text === '') return null;
  const match = /^(\d+)\s*\/\s*(\d+)$/.exec(text);
  if (!match) {
    throw new Error(`CHEST_SHARD must look like "2/3", got ${JSON.stringify(text)}`);
  }
  const index = Number(match[1]);
  const of = Number(match[2]);
  if (of < 1 || index < 1 || index > of) {
    throw new Error(`CHEST_SHARD=${index}/${of} is out of range`);
  }
  return { index, of };
}

/** "5" or "1-4". Anything unparseable is refused rather than silently ignored. */
export function parseLayerBand(raw: string | undefined): { min: number; max: number } | null {
  const text = (raw ?? '').trim();
  if (text === '') return null;
  const match = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(text);
  if (!match) {
    throw new Error(`CHEST_LAYERS must be a layer or a range like "1-4", got ${JSON.stringify(text)}`);
  }
  const min = Number(match[1]);
  const max = match[2] === undefined ? min : Number(match[2]);
  if (max < min) {
    throw new Error(`CHEST_LAYERS range is backwards: ${min}-${max}`);
  }
  return { min, max };
}

function observe(bot: Bot, x: number, y: number, z: number): Occupant {
  const block = bot.blockAt(new Vec3(x, y, z));
  if (!block) return { kind: 'unknown' };
  if (REPLACEABLE.has(block.name)) return { kind: 'empty' };
  if (block.name !== 'chest') return { kind: 'foreign', name: block.name };
  try {
    const properties = block.getProperties() as Record<string, unknown>;
    return { kind: 'chest', facing: String(properties['facing'] ?? ''), type: String(properties['type'] ?? 'single') };
  } catch {
    return { kind: 'chest', facing: '', type: '' };
  }
}

interface Classified {
  readonly pair: PlannedPair;
  readonly step: PairStep;
  readonly seen: PairObservation;
}

/** What the world says about every planned pair, right now. Read-only. */
function classify(bot: Bot, pairs: readonly PlannedPair[]): Classified[] {
  return pairs.map((pair) => {
    const { first, second } = pair.job.plan;
    const seen: PairObservation = {
      first: observe(bot, first.x, first.y, first.z),
      second: observe(bot, second.x, second.y, second.z),
    };
    return { pair, seen, step: nextStep(pair.job.plan, seen) };
  });
}

function bucketOf(step: PairStep): string {
  if (step.kind === 'done') return 'done';
  if (step.kind === 'impossible') return 'not loaded';
  return `${step.kind}: ${step.why}`;
}

/**
 * Chests this pair will consume, as an upper bound.
 *
 * Deliberately an estimate rather than a simulation: a cell that already holds a chest we keep costs
 * nothing, an empty or blocked cell costs one, and any pair whose first move is a BREAK costs one
 * more because a standing chest has to come out and go back. Knowing this before the bot leaves is
 * the difference between packing the right number of shulkers and running dry halfway up a tower.
 */
function chestsFor(entry: Classified): number {
  let needed = 0;
  for (const half of [entry.seen.first, entry.seen.second]) {
    if (half.kind !== 'chest') needed += 1;
  }
  if (entry.step.kind === 'break') needed += 1;
  return needed;
}

/** Blocks the bot's body can occupy. Lava and fire are replaceable by a placement but not by a bot. */
const PASSABLE = new Set(['air', 'cave_air', 'void_air', 'water', 'short_grass', 'grass', 'tall_grass', 'snow']);

/** Is this block one of the two cells the pair is going to occupy? */
function occupies(cell: Vec3, plan: ChestPair): boolean {
  const { first, second } = plan;
  return (
    (cell.x === first.x && cell.y === first.y && cell.z === first.z) ||
    (cell.x === second.x && cell.y === second.y && cell.z === second.z)
  );
}

function standable(bot: Bot, feet: Vec3): boolean {
  const floor = bot.blockAt(feet.offset(0, -1, 0));
  const body = bot.blockAt(feet);
  const head = bot.blockAt(feet.offset(0, 1, 0));
  if (!floor || !body || !head) return false;
  return floor.boundingBox === 'block' && PASSABLE.has(body.name) && PASSABLE.has(head.name);
}

/**
 * A block to STAND on, from which both halves of the pair are in reach.
 *
 * Asking the pathfinder to get within two blocks of the pair itself does not work, and the way it
 * fails is expensive: a chest pair inside a finished stash has no standable block anywhere near it,
 * so A* explores the whole neighbourhood looking for one and gives up with "took too long to decide
 * path to goal" — several seconds burned per pair, and no diagnosis.
 *
 * So the reachable standing positions are worked out first, from blocks the bot has already loaded,
 * and the pathfinder is given one exact block it can actually occupy. If there is none, the pair is
 * genuinely unreachable from outside and saying so is more useful than searching for it again.
 */
function standingSpotsFor(bot: Bot, plan: ChestPair, reach: number): Vec3[] {
  const first = new Vec3(plan.first.x, plan.first.y, plan.first.z).offset(0.5, 0.5, 0.5);
  const second = new Vec3(plan.second.x, plan.second.y, plan.second.z).offset(0.5, 0.5, 0.5);
  /**
   * `reach - 0.4` is NOT a stricter copy of the placer's test — it is a different measurement.
   *
   * The placer refuses when the eye is further than the FULL reach (4.5) from the CLICKED SOLUTION;
   * this measures the eye to the CHEST CENTRE. The 0.4 is the allowance between those two points.
   * Do not "unify" them into one number: they are answering different questions, and the margin
   * ranking below is what actually keeps a chosen spot inside the placer's test.
   */
  const budget = reach - 0.4; // leave room for the clicked face and a fraction of a block of drift
  const here = bot.entity.position;

  /**
   * Every legal candidate, kept — not folded down to a single winner.
   *
   * Folding here is what made a bad pick fatal: the caller got one Vec3, and if the walk to it
   * failed the pair was abandoned for the whole pass. The flying path in this same file has always
   * returned a LIST and tried them in order (`hoverSpotsFor` -> `pilot.flyToAny`); the walking path
   * never did, and that asymmetry is why a single unlucky choice costs a cell.
   *
   * `worst` is the eye distance to the FARTHER half — precisely what the placer measures and refuses
   * on. `walk` is travel cost, which is a tie-break and nothing more.
   */
  const candidates: { feet: Vec3; worst: number; walk: number }[] = [];

  /**
   * A WALKING BOT CAN STEP UP ONE BLOCK. OFFERING IT A SPOT FIVE ABOVE IS OFFERING IT NOTHING.
   *
   * This searched dy -2..+2 around the CHEST and returned whichever qualifying spot was nearest in
   * straight-line distance — with no notion of whether the bot could climb to it. At layer 4 that is
   * catastrophic: the chest sits four blocks above the floor, so every candidate lands on top of the
   * module stack, three to five blocks over the bot's head. Measured 2026-08-13: `dy 4` ten times,
   * `dy 3` five times, `dy 5` five times, and every single walk died with "Took to long to decide
   * path to goal" — A* exhausting its budget proving there is no way up, four seconds a cell, pass
   * after pass at a 0% hit rate.
   *
   * It reads as a pathfinding fault and it is not: the pathfinder was asked for something impossible.
   *
   * So the search is bounded by what the bot can actually do. Down is free (it can drop), level is
   * free, one up is a step. Anything higher needs a deck or a ladder to exist first, and if no spot
   * survives this bound then the cell genuinely is not buildable from the ground yet — which is a
   * real answer the caller can act on, instead of a walk that cannot succeed.
   */
  /**
   * NO STEP-UP BOUND. It was added here and removed the same hour, and the reason is worth keeping.
   *
   * The idea was: a walking bot can step up one block, so never offer it a spot higher than that. It
   * is wrong twice over.
   *
   * FIRST, IT IS A CLOSED LOOP. The bound is anchored to `bot.entity.position` sampled at search
   * time, and the only thing that ever moves the bot toward a spot is `moveTo`, which is called ONLY
   * after this function returns one. So a spot the bot would have to climb to is discarded before the
   * pathfinder is ever consulted: the bot is never offered the deck, therefore never gets on the
   * deck, therefore is never within one block of the deck. From the floor it makes every chest at
   * y144 and above — layers 8 to 21, about 81% of the build — unbuildable by construction, and
   * reports it as "walled in", which blames the schematic.
   *
   * SECOND, THE PREMISE IS FALSE. mineflayer-pathfinder climbs ladders: `getMoveUp` takes a climbable
   * at cost 1 (lib/movements.js), `climbables` is seeded with `ladder`, and applyTravelRules disables
   * none of it. The shafts exist precisely so the fleet can reach the decks. One block is not what a
   * walking bot can do here; it is a fraction of it. verify-scaffold.mjs says so directly: "a BFS
   * that only allows one-block steps would report every deck above the floor as stranded and fail a
   * design that works."
   *
   * And the measurement that appeared to justify it — 1% to 59% — was taken on layer 4, which the
   * FLOOR serves, where this bound is inert. It validated the search depth below and said nothing
   * about the bound at all.
   *
   * Reachability is the pathfinder's job. This function's job is to name the spots that are in reach;
   * `moveTo` finds out whether one can be walked to, and the caller tries the next cell if not.
   */
  /**
   * THE SEARCH BOX HAS TO BE DEEP ENOUGH TO SEE THE FLOOR.
   *
   * `dy` is measured from the CHEST, and this searched -2..+2. The floor of this build sits at y137
   * (feet), so for a chest on layer L at y(136+L) the floor is at dy = 1-L:
   *
   *     layer 1  dy  0   inside      layer 4  dy -3   OUTSIDE
   *     layer 2  dy -1   inside      layer 5  dy -4   OUTSIDE
   *     layer 3  dy -2   inside      layer 6  dy -5   OUTSIDE
   *
   * So from layer 4 up, the ground the bot is actually standing on was never a candidate. The only
   * spots in range were the module tops three to five blocks over its head, which it cannot climb to
   * — and every walk died with "Took to long to decide path to goal" while A* proved that.
   *
   * That boundary is exactly where this build stopped: layers 1-3 completed, layer 4 ran at 0-4% for
   * an entire day. It looked like a reach problem, then a build-order problem, then a pathfinder
   * problem. It was a loop bound that could not see the ground.
   *
   * Deep enough for the floor to serve every layer it can physically reach, and no deeper — a spot
   * further down than that is out of reach anyway and only costs search time.
   */
  const below = Number(process.env['CHEST_SPOT_SEARCH_BELOW'] ?? 5);
  for (let dy = -below; dy <= 2; dy += 1) {
    for (let dx = -4; dx <= 4; dx += 1) {
      for (let dz = -4; dz <= 4; dz += 1) {
        const feet = new Vec3(plan.first.x + dx, plan.first.y + dy, plan.first.z + dz);
        /**
         * NEVER STAND IN THE WORK.
         *
         * Both halves are air until they are built, so they look like perfectly good places to
         * stand — and a bot standing in the cell it is trying to fill produces the most confusing
         * failure in the whole system: vanilla refuses to place a block inside a player, silently.
         * No error, no packet rejection. The bot swings its arm, nothing appears, the step machine
         * re-reads an empty cell and tries again, ten times, five seconds apiece. From outside it
         * looks like a bot standing still swinging at nothing, which is exactly what it is.
         */
        if (occupies(feet, plan) || occupies(feet.offset(0, 1, 0), plan)) continue;
        const eye = feet.offset(0.5, 1.62, 0.5);
        /**
         * MARGIN IS THE RANKING KEY. REACHABILITY IS A HARD FILTER. Neither alone is enough.
         *
         * The original rule was `feet.distanceTo(here)` — nearest to the BOT — and it fails hardest
         * exactly when the bot is far away. Approaching from 46 blocks out, every candidate is 43-46
         * blocks off, so "nearest to the bot" resolves to whichever spot sits on the near edge of the
         * reach envelope: the one FURTHEST from the chest, hard against the budget, with nothing left
         * to absorb the walk's arrival slop (GoalNear is satisfied on ENTERING its radius; it does
         * not walk to the centre). Measured 2026-08-13, bot_4 shard 4/7 layer 4: 8 of 8 cells
         * found a spot, 8 of 8 walks SUCCEEDED, and 8 of 8 placements were refused at 4.53-5.00.
         * The placer refuses past the full reach, 4.5, measured eye-to-CLICKED-SOLUTION — not the
         * 4.0 that appears in blocker records, which is that tool's own conservative diagnostic.
         *
         * But ranking by margin ALONE is worse than the bug it fixes, and this was caught by review
         * before it shipped. The minimum-distance spot at layer 4 is at the chest's own Y — feet on
         * top of the already-built layer below, inside the bank footprint. `standable` accepts it
         * (chests and hoppers both have boundingBox 'block'), so it looks perfect and is three blocks
         * above the aisle with nothing to climb. A replay of the real cell picked a spot at margin
         * 2.29 that no walk can reach, when a WALKABLE spot at 2.35 — worse by 0.06 — was available
         * and would have placed. That converts "walk succeeds, placer refuses" into "walk cannot
         * path": still nothing placed, now paying 4s of A* and up to CHEST_WALK_DEADLINE_MS per cell.
         * It is the same trap recorded in blockers.ts: every suggested spot on top of a module.
         *
         * So: collect all legal candidates, rank by margin with travel as a tie-break, and let the
         * caller prefer the ones a bot on foot can actually get to.
         */
        const worst = Math.max(eye.distanceTo(first), eye.distanceTo(second));
        if (worst > budget) continue;
        if (!standable(bot, feet)) continue;
        candidates.push({ feet, worst, walk: feet.distanceTo(here) });
      }
    }
  }

  if (candidates.length === 0) return [];

  /* Margin first, travel only to break ties. */
  const ranked = candidates.sort((a, b) => a.worst - b.worst || a.walk - b.walk);

  /**
   * Prefer spots the bot can actually walk to, using the SAME predicate the diagnostics use, so the
   * driver and the blocker report can never disagree about what "usable" means.
   *
   * One flood for the whole candidate set, not one per candidate.
   *
   * THE FALLBACK IS DELIBERATE. If nothing is routable — the flood ran out of budget, the corridor
   * was mis-sized, the chunk was half-loaded — this returns the unfiltered ranking rather than
   * nothing. Every cell that used to be attempted is still attempted, so this cannot turn a cell
   * that sometimes worked into one that is never tried. The route check may only REORDER, never
   * subtract. A filter that can silently empty the list is how a "safety" check becomes an outage.
   */
  const routable = routableOnFoot(bot, ranked.map((c) => c.feet), { maxDrop: CHEST_WALK_MAX_DROP });
  const reachable = ranked.filter((c) => routable.has(`${c.feet.x},${c.feet.y},${c.feet.z}`));
  const order = reachable.length > 0 ? [...reachable, ...ranked.filter((c) => !routable.has(`${c.feet.x},${c.feet.y},${c.feet.z}`))] : ranked;

  return order.map((c) => c.feet);
}

/**
 * A place to HOVER from which both halves of the pair are in reach.
 *
 * The same search as `standingSpotFor` with the one requirement that mattered removed: there does not
 * have to be a floor. That single predicate — `standable` — is what tied the entire build to the
 * ground, and everything downstream of it: the climb up a bank layer by layer, the module-then-bank
 * ordering that exists so a bot always has something underneath it, the twenty-block drops between
 * banks, the deaths. A hovering bot needs the cells its BODY occupies to be empty and nothing else.
 *
 * The box searched is wider than the walking one in Y, because height is now free and the interesting
 * approach to a chest twenty layers up is from beside it rather than from below.
 *
 * Returns a FLOAT position at the centre of a cell, because that is what the bot will assert. Walking
 * returns a block to path to; flying returns the exact spot it will occupy.
 */
/**
 * Why a hover spot search came up empty. Counted rather than guessed, because the alternative is
 * tuning a budget by feel — which has already been wrong in both directions once each.
 */
export interface SpotRejections {
  considered: number;
  inTheWork: number;
  outOfBudget: number;
  bodyBlocked: number;
  /** Of the body-blocked ones, how many were blocked by a cell the bot has never been sent. */
  bodyUnloaded: number;
}

function hoverSpotsFor(
  pilot: HoverPilot,
  plan: ChestPair,
  reach: number,
  tally?: SpotRejections,
): Vec3[] {
  const first = new Vec3(plan.first.x, plan.first.y, plan.first.z).offset(0.5, 0.5, 0.5);
  const second = new Vec3(plan.second.x, plan.second.y, plan.second.z).offset(0.5, 0.5, 0.5);
  /**
   * Budget for the REFERENCE BLOCK, not just the target cell.
   *
   * The placer measures reach to the clicked face of a block NEXT TO the target (chestplacer's
   * `reachToFace`), while this search measures to the target cell. The reference is a neighbour, so it
   * can sit a block further out — which is how a spot that looks in reach here comes back
   * out-of-reach there. On the first flying pass that cost 70 pairs in 500: a hover spot was found,
   * the bot flew to it, and the placer still refused.
   *
   * 0.7 rather than a round number, because the geometry bounds it exactly. The clicked face lies on
   * the boundary BETWEEN the target cell and its neighbour, so it is half a block from the target's
   * centre whichever neighbour is used — never more. Half a block plus a margin is the whole debt.
   * The first attempt at this fix budgeted 1.4 and priced out more spots than walking could find,
   * which read as "walled in" on 79 pairs in 500 that were nothing of the sort.
   */
  const budget = reach - 0.7;
  const here = pilot.stationPosition();
  if (here === null) return [];

  const scored: { feet: Vec3; score: number }[] = [];

  for (let dy = -4; dy <= 4; dy += 1) {
    for (let dx = -5; dx <= 5; dx += 1) {
      for (let dz = -5; dz <= 5; dz += 1) {
        const cell = new Vec3(plan.first.x + dx, plan.first.y + dy, plan.first.z + dz);
        // Never hover in the work: vanilla silently refuses to place a block inside a player, and a
        // hovering bot can occupy the cell it is filling just as easily as a standing one.
        if (tally) tally.considered += 1;
        if (occupies(cell, plan) || occupies(cell.offset(0, 1, 0), plan)) {
          if (tally) tally.inTheWork += 1;
          continue;
        }

        const feet = new Vec3(cell.x + 0.5, cell.y, cell.z + 0.5);
        const eye = feet.offset(0, 1.62, 0);
        const worstHalf = Math.max(eye.distanceTo(first), eye.distanceTo(second));
        if (worstHalf > budget) {
          if (tally) tally.outOfBudget += 1;
          continue;
        }
        if (!pilot.bodyFits(feet)) {
          if (tally) {
            tally.bodyBlocked += 1;
            if (!pilot.bodyIsLoaded(feet)) tally.bodyUnloaded += 1;
          }
          continue;
        }

        /**
         * WORK FROM OUTSIDE THE BANK, NOT FROM INSIDE IT.
         *
         * The first version ranked purely by reach margin, which reliably picked the cell wedged
         * deepest into the build — the closest one. That single choice caused most of the trouble
         * flying has had: the server cancels the glide for a body its ground check thinks has landed,
         * the router has to thread a slot instead of crossing open air, and corrections come from
         * flying close to blocks. A bot in the aisle reaching in has none of those problems.
         *
         * It costs nothing in reach. A chest bank is two cells deep and interaction reach is four, so
         * everything reachable from inside the bank is reachable from beside it.
         *
         * Reach margin still breaks ties among open spots, and a cramped spot is still better than no
         * spot — hence a penalty rather than a filter.
         */
        const cramped = pilot.hasElbowRoom(feet) ? 0 : CRAMPED_PENALTY;
        scored.push({ feet, score: worstHalf + cramped + feet.distanceTo(here) * 0.001 });
      }
    }
  }

  /**
   * SEVERAL, SPREAD ACROSS SIDES — a pair in a two-deep bank is workable from more than one face,
   * and which face is REACHABLE depends on where the bot is. The single-best version gave each pair
   * exactly one attempt, so one blocked route wrote off a pair whose other side was wide open.
   * pickDiverse keeps the candidates genuinely apart so the retries are not six cells in one pocket.
   */
  scored.sort((a, b) => a.score - b.score);
  return pickDiverse(scored.map((entry) => entry.feet), SPOT_CANDIDATES, SPOT_SEPARATION).map(
    (point) => new Vec3(point.x, point.y, point.z),
  );
}

/**
 * Somewhere to take off from.
 *
 * A takeoff needs a real jump, and a real jump needs air above the bot. A bot that logged back in
 * inside a chest bank has none, so the deploy arrives while the server still has it on the floor and
 * is refused — which looked exactly like "the server has stopped allowing elytra flight" until the
 * headroom was measured. Three of five live passes died this way and silently walked instead.
 *
 * So find a block to stand on with sky above it and walk there first. The aisles are open shafts for
 * the full height of the build, so on this site there is almost always one within a few blocks.
 */
function launchPadNear(bot: Bot, pilot: HoverPilot, log: Logger): Vec3 | null {
  const here = bot.entity.position;
  const origin = new Vec3(Math.floor(here.x), Math.floor(here.y), Math.floor(here.z));

  let best: Vec3 | null = null;
  let bestDistance = Infinity;

  for (let dy = -3; dy <= 3; dy += 1) {
    for (let dx = -8; dx <= 8; dx += 1) {
      for (let dz = -8; dz <= 8; dz += 1) {
        const feet = origin.offset(dx, dy, dz);
        if (!standable(bot, feet)) continue;
        // Enough to jump into and deploy from, with room for the first tick of climb.
        if (pilot.headroom(LAUNCH_HEADROOM, { x: feet.x + 0.5, y: feet.y, z: feet.z + 0.5 }) < LAUNCH_HEADROOM) {
          continue;
        }
        const distance = feet.distanceTo(here);
        if (distance < bestDistance) {
          bestDistance = distance;
          best = feet;
        }
      }
    }
  }
  if (best === null) log.debug('no launch pad with clear sky within 8 blocks');
  return best;
}

/** Clear blocks needed above a launch pad. A jump peaks around 1.25; this leaves room to climb away. */
const LAUNCH_HEADROOM = 4;

/**
 * Get airborne, walking to somewhere open first if the bot is boxed in.
 *
 * Returns whether the bot is now flying. A false is not fatal anywhere it is used — the driver falls
 * back to walking, which still builds.
 */
async function takeOff(bot: Bot, pilot: HoverPilot, homeName: string, log: Logger): Promise<boolean> {
  if ((await pilot.engage()) === 'gliding') return true;

  /**
   * A SEALED BOT TELEPORTS; only a merely-capped one walks.
   *
   * With zero headroom the bot is inside the build, and asking the pathfinder to walk it to a launch
   * pad hands A* an unreachable goal — whose promise never resolves. One pass hung on that exact
   * line for eight minutes, silently, with the /home fallback sitting right below it never reached.
   * The walk is only worth attempting when the bot has SOME air (it can move, just not jump clear),
   * and even then it gets a hard deadline rather than trust.
   */
  const overhead = pilot.headroom(4);
  const pad = overhead >= 1 ? launchPadNear(bot, pilot, log) : null;
  if (pad !== null) {
    log.info('boxed in — walking to a spot with clear sky to take off from');
    const walked = await Promise.race([
      moveTo(bot, pad, log),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 30_000)),
    ]);
    if (!walked) {
      // Abandon the search — a resolved race does not stop the pathfinder on its own.
      bot.pathfinder.setGoal(null);
    }
    if (walked && (await pilot.engage()) === 'gliding') return true;
  }

  /**
   * LAST RESORT: GO HOME.
   *
   * A pass ends wherever the previous one stopped, which is usually inside a chest bank — and
   * `reachSite` returns early without teleporting when the anchor chunk is already loaded, so nothing
   * ever moves the bot out. That is why three of five live passes reported 0 blocks of headroom and
   * silently walked: they were sealed in from the moment they logged in, and a launch pad eight
   * blocks away is no use if the route to it is through chests.
   *
   * The home spot is known to be open — every successful takeoff so far has been from it. It costs a
   * 15-second warmup and sits behind a teleport cooldown, so it is worth it once per pass and no more.
   */
  // Water refuses fall-flying with open sky above it — a takeoff trap the headroom check cannot
  // see. /home is the only exit; a bot cannot swim out and the next pass will not teleport it.
  const feet = bot.blockAt(bot.entity.position);
  const inWater = feet?.name === 'water' || (bot.entity as { isInWater?: boolean }).isInWater === true;
  if (!inWater && pilot.headroom(4) >= 4) return false; // Not an enclosure problem; a teleport will not help.

  log.info('sealed in with no way out — teleporting home to take off from open ground');
  bot.chat(renderCommand({ kind: 'home', name: homeName }));
  await new Promise((resolve) => setTimeout(resolve, 25_000));
  return (await pilot.engage()) === 'gliding';
}

/**
 * How far a standing spot may be before getting there is a TRAVEL problem, not a pathing one.
 * Matches the block driver: A* solves a few blocks in its four-second budget and nothing like a
 * few hundred, so anything beyond this is walked in hops first.
 */
const WALK_RANGE = Number(process.env['CHEST_WALK_RANGE'] ?? 48);
/**
 * How long a walk to a standing spot may take before it is abandoned. Targets are a few blocks away,
 * so this is generous by an order of magnitude — it exists to catch a walk that will NEVER finish,
 * not to hurry a slow one.
 */
/** How close to the chosen standing spot is close enough. Exact arrival is what broke this. */
const CHEST_WALK_GOAL_RADIUS = Number(process.env['CHEST_WALK_GOAL_RADIUS'] ?? 1);

/**
 * RIDE ANOTHER BOT UP TO A DECK THE PATHFINDER CANNOT REACH.
 *
 * `CHEST_TP_ANCHOR` names a fleet account to ask for a lift with `/tpa`. The anchor does not need
 * any special mode: every bot already auto-accepts `/tpa` from fleet accounts, so whichever bot is
 * named simply answers, and the asker lands wherever that bot is standing. If the anchor happens to
 * be on a catwalk, the asker arrives on the catwalk — which is the whole point.
 *
 * Unset = disabled, and the driver behaves exactly as before.
 */
const CHEST_TP_ANCHOR = (() => {
  const raw = (process.env['CHEST_TP_ANCHOR'] ?? '').trim();
  return raw.length > 0 && isValidUsername(raw) ? raw : null;
})();
/** A bot that cannot use the deck once will not learn to; cap the chat and the wasted time. */
const TP_RIDES_PER_PASS = Number(process.env['CHEST_TP_RIDES'] ?? 3);
/** 6b6t teleports land well inside this; it is a settle window, not a timeout. */
const TP_RIDE_WAIT_MS = Number(process.env['CHEST_TP_WAIT_MS'] ?? 6_000);

/**
 * THE CHEST WALK'S DROP BOUND — one value, used by everything that has to agree about it.
 *
 * `moveTo` walks under this (via applyTravelRules), `routableOnFoot` must MODEL it when deciding
 * which spots are reachable, and `recordBlocker` must flood under it or the diagnostics describe a
 * different bot than the one that failed. It was written as a bare 24 in one place while the flood
 * defaulted to 3, which declared any bot on a bank top stranded and silently disabled the route
 * filter. Three uses, one constant, so a future edit cannot move one and leave the others.
 */
const CHEST_WALK_MAX_DROP = Number(process.env['CHEST_WALK_MAX_DROP'] ?? 24);

const CHEST_WALK_DEADLINE_MS = Number(process.env['CHEST_WALK_DEADLINE_MS'] ?? 45_000);

async function moveTo(bot: Bot, spot: Vec3, log: Logger): Promise<boolean> {
  /**
   * CROSS THE SITE IN HOPS BEFORE ASKING A* FOR THE LAST FEW BLOCKS.
   *
   * The comment below is right that targets are "two to five blocks away" — but only once the bot
   * is already in its bank. Getting to the bank in the first place is hundreds of blocks, and a
   * grounded chest bot had no way to do it: the four-second search fails, and without an elytra
   * there is no fallback. That is why walking chest passes only ever worked on the band the bot
   * happened to be standing in.
   *
   * The block driver proved the fix on this same site tonight — "closed on the target in 5 hop(s)
   * — started 186 blocks out", and a floor that went from 250 unreachable cells to complete. This
   * gives the chest walker the same legs, which matters now because takeoff is refusing far more
   * often than it succeeds and the towers below L4 are themselves standable ground.
   */
  /**
   * ONLY WHEN THE CHUNK IS MISSING — see the long note in hoppers.ts. A hop aims at a waypoint at the
   * bot's own Y, which on a walkway network is thin air between catwalks, so the trip is abandoned
   * before it starts. If the chunk is already loaded there is nothing to fetch: let the pathfinder
   * walk below do its job, which is what it is for and what works on the walkways.
   */
  if (
    horizontalDistance(bot.entity.position, spot) > WALK_RANGE &&
    !isPositionLoaded(bot, spot)
  ) {
    await walkTowardUntilLoaded(bot, spot, log, { hops: 12, hopBlocks: 32, stopWithin: WALK_RANGE });
  }
  try {
    const movements = new Movements(bot);
    /**
     * NO DIGGING, NO JUMPING, NO SPRINTING — see applyTravelRules for the shared reasoning. The
     * storage aisles are open shafts running the full height of the build, and the bot works on
     * chest banks at their edges. A pathfinder allowed to parkour will cheerfully route along a
     * ledge over a twenty-block hole to save a couple of steps, and on an anarchy server with no
     * food to regenerate from, two of those in a row is a dead bot and a shulker of chests on the
     * floor.
     *
     * The DROP is this caller's one deliberate difference, and only because the bots now wear
     * netherite with a totem in the off-hand. Finishing a bank leaves the bot twenty-one layers up
     * on a column with no stair, and the next column starts on the floor: the way down is off the
     * edge, which is how a person would do it too. Two metres of caution was right for a naked bot
     * and is a trap for a geared one — it strands them at the top with the rest unbuilt.
     */
    applyTravelRules(movements, CHEST_WALK_MAX_DROP);
    bot.pathfinder.setMovements(movements);
    // Targets are two to five blocks away; a search that cannot solve that in four seconds is not
    // going to, and every extra second is a bot standing still.
    /**
     * A ROUTE UP A LADDER IS LONG, AND FOUR SECONDS WAS SIZED FOR A WALK ACROSS A FLOOR.
     *
     * With the shafts in place the path from the floor to a module top runs floor -> ladder -> deck
     * -> step down, which is many times the nodes of a flat walk. A* was timing out at exactly 4.0s
     * on every one of them ("Took to long to decide path to goal"), which reads as "unreachable" and
     * is really "not enough time to look". The block driver already scales this with distance.
     */
    bot.pathfinder.thinkTimeout = Number(process.env["CHEST_THINK_MS"] ?? 4_000);
    /**
     * A WALK NEEDS A DEADLINE, NOT JUST A THINK BUDGET. THIS IS THE HANG.
     *
     * `thinkTimeout` bounds the SEARCH. It does nothing about the WALK: once A* returns a path,
     * `goto` resolves only when the bot arrives, and if it never arrives the promise never settles.
     * Nothing above this catches that, so the pass simply stops — no error, no log line, no progress
     * — until the ten minute stall watchdog recycles it. Measured live on 2026-08-13: bot_5
     * logged "the bot is holding 880" and then nothing at all for the next five minutes, standing on
     * a block it had placed, while the operator watched it do nothing.
     *
     * There are plenty of ways to never arrive on this site — nudged off the path by another bot,
     * the route invalidated by a block that went in underneath it, a goal cell someone else filled,
     * or simply oscillating on a one-block step. All of them are survivable and none of them should
     * cost the pass. So race the walk, give up on it, and let the caller pick another standing spot.
     *
     * The block pass has always had this. The chest pass never did, which is why "the bots are stuck
     * on stairs" kept coming back wearing a different hat.
     */
    /**
     * NEAR THE SPOT, NOT ON IT.
     *
     * This asked for `GoalBlock` — the bot must finish standing on that exact block — and that single
     * word is why the chest pass reported "out of reach" on cells it was five blocks from. A* either
     * finds a route to that one cell or fails, and on a live build site it fails constantly: another
     * bot is standing there, a block went in underneath it, the approach is a one-block step it will
     * not commit to. When it fails, `moveTo` returns false and the caller never retries the
     * placement, so a walk that was merely imprecise is recorded as a cell that cannot be reached.
     *
     * Measured on 2026-08-13: every target logged "5 blocks away — walking to a spot beside it",
     * took 4.3 seconds, and placed nothing — 0% hit rate, pass after pass, while the standing spot
     * demonstrably existed and had a route to it.
     *
     * The block driver has always used GoalNear with a radius, and its passes work on this same site.
     * A near miss costs nothing here: the placer re-checks reach after the walk, so landing a block
     * off either still succeeds — `standingSpotFor` picks its spot with `reach - 0.4` of slack — or
     * fails exactly as it would have anyway. There is no downside and one large upside.
     */
    await Promise.race([
      bot.pathfinder.goto(new GoalNear(spot.x, spot.y, spot.z, CHEST_WALK_GOAL_RADIUS)),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('the walk to the standing spot timed out')), CHEST_WALK_DEADLINE_MS),
      ),
    ]);
    return true;
  } catch (error) {
    // Stop a walk the deadline abandoned, or the next one fights a live goal.
    bot.pathfinder.setGoal(null);
    log.debug(`could not path to a standing spot: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

export async function runChestPass(username?: string): Promise<number> {
  const config = loadConfig();
  const log = new Logger('chests', config.logLevel);

  const dry = process.env['CHEST_DRY'] === '1';
  const allowMove = process.env['CHEST_MOVE'] !== '0';
  const limit = Number(process.env['CHEST_LIMIT'] ?? 0) || Infinity;

  const placement = loadBuildFile(process.env['STASH_BUILD_FILE'] ?? './sites/build.json');
  log.info(describe(placement));
  log.info(dry ? 'DRY RUN — nothing will be placed or broken' : 'ARMED — this run places and breaks blocks');

  let schematic: Schematic;
  try {
    schematic = await readLitematic(placement.schematicPath);
  } catch (error) {
    log.fail('could not read the schematic', error);
    return 1;
  }

  const roster = loadRoster(rosterPath());
  const account = username ?? roster.anchor.username;
  const homeName = (process.env['STASH_HOME_NAME'] ?? 'stash').trim();

  let session: Session;
  try {
    session = await connectWithRetry(connectionForAccount(config, account, log), log.child(account));
  } catch (error) {
    log.fail('could not connect', error);
    return 1;
  }

  const bot = session.bot;

  /**
   * Let the operator teleport in at any time.
   *
   * `/tpa <bot>` moves the OPERATOR to the bot, not the other way round, so accepting costs the run
   * nothing — the bot keeps building while someone walks up to it. Installed for the whole pass
   * rather than a window at the start, because the reason to come out is usually that something looks
   * wrong, and that is exactly when a bot that ignores you is least useful.
   */
  const operatorIgn = (process.env['OPERATOR_IGN'] ?? '').trim();
  // The fleet's own accounts may ask too — bot-to-bot teleports are the rescue path for a bot
  // sealed inside the build (a healthy bot repositions on open ground; the stuck one comes to it).
  /**
   * TP_ALLOW adds trusted VISITORS to the teleport allow-list — people, not fleet accounts. This is
   * a security boundary (see operatortp.ts): /tpy hands over the stash location, so it is names we
   * were told to trust and nobody else. Validated against Mojang's charset before use.
   */
  const visitors = (process.env['TP_ALLOW'] ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name.length > 0 && isValidUsername(name));
  const tpAllowed = [
    operatorIgn,
    ...visitors,
    ...roster.accounts.map((a) => a.username).filter((n) => n !== account),
  ];
  const operatorWatch = watchForTeleportRequests(bot, tpAllowed, log);
  log.info(`accepting teleport requests from ${tpAllowed.join(', ')}`);
  // One line per hit, naming the likely source — the bleed-outs were invisible without it.
  const damageWatch = watchDamage(bot, log.child('damage'));
  // Event-side water rescue: the main loop can hang mid-await while the bot drowns, and every
  // in-loop watchdog hangs with it. This one keeps running.
  const waterWatch = watchWater(bot, homeName, log.child('water'));
  /** Assigned once the build file is loaded — the site geometry is what makes "lost" measurable. */
  let strandedWatch: { dispose(): void } | null = null;
  // Bumped on every build, break, confirm, and restock; the stall watchdog reads it from a timer,
  // so a hang ANYWHERE — grounded, mid-await, mid-window — still gets recycled.
  const progressClock = { at: Date.now() };
  const stallWatch = watchStall(progressClock, log.child('stall'));
  try {
    const anchor = new Vec3(placement.anchor.x, placement.anchor.y, placement.anchor.z);
    /** Off the build is a recall, never a climb — the platform has no route back up. */
    strandedWatch = watchStranded(
      bot,
      homeName,
      { anchor, buildY: placement.anchor.y, radius: Number(process.env['SITE_RADIUS'] ?? 500) },
      log.child('stranded'),
    );
    if (!(await reachSite(bot, anchor, homeName, log))) {
      return 2;
    }
    await settleChunks(bot, log, Number(process.env['SURVEY_SETTLE_MS'] ?? 15_000));

    const planned: PlannedPair[] = [];
    for (const region of schematic.regions) {
      const resolved = resolvePalette(region.palette);
      if (resolved.rejections.length > 0) {
        log.error(`region "${region.name}" has unresolvable palette entries — run "npm run schematic" first`);
        return 3;
      }
      planned.push(...planRegion(placement, region, log).pairs);
    }
    log.info(`${planned.length} double chest(s) planned across ${schematic.regions.length} region(s)`);

    const classified = classify(bot, planned);
    const buckets = new Map<string, Classified[]>();
    for (const entry of classified) {
      const key = bucketOf(entry.step);
      const list = buckets.get(key);
      if (list) list.push(entry);
      else buckets.set(key, [entry]);
    }

    log.info('--- what the world says right now ---');
    log.info(`  ${buckets.get('done')?.length ?? 0} already correct`);
    for (const [reason, list] of [...buckets].filter(([name]) => name !== 'done').sort((a, b) => b[1].length - a[1].length)) {
      log.info(`  ${String(list.length).padStart(6)}  ${reason}`);
    }

    /**
     * Where the frontier actually is.
     *
     * The storage layers are identical, so a total of "15,437 outstanding" says nothing about what
     * the bot has to do to get at them. Per layer it is immediately legible: how far up the build has
     * got, and therefore how much of the remaining work is within reach of a bot standing on the
     * floor versus how much needs it to climb.
     */
    const byLayer = new Map<number, { done: number; todo: number }>();
    for (const entry of classified) {
      const row = byLayer.get(entry.pair.layer) ?? { done: 0, todo: 0 };
      if (entry.step.kind === 'done') row.done += 1;
      else if (entry.step.kind !== 'impossible') row.todo += 1;
      byLayer.set(entry.pair.layer, row);
    }
    log.info('--- by layer ---');
    for (const [layer, row] of [...byLayer].sort((a, b) => a[0] - b[0])) {
      const total = row.done + row.todo;
      const pct = total === 0 ? 0 : Math.round((row.done / total) * 100);
      const bar = '#'.repeat(Math.round(pct / 5)).padEnd(20, '.');
      log.info(`  L${String(layer).padStart(2)}  ${bar}  ${String(row.done).padStart(4)}/${total} pairs (${pct}%)`);
    }

    /**
     * Are the finished pairs spread thinly everywhere, or concentrated into whole modules?
     *
     * It decides the entire traversal strategy. A module is a self-contained tower — its chest banks
     * stack vertically for all 21 storage layers — so a bot can build one bottom-up while standing on
     * what it has already placed, stepping up a block per layer and never needing scaffolding. That
     * only works if the remaining work comes in whole modules. Work scattered a few pairs at a time
     * across finished towers means climbing to each one instead, which is a different machine.
     */
    const perModule = new Map<string, { done: number; todo: number }>();
    for (const entry of classified) {
      const key = `${entry.pair.moduleX},${entry.pair.moduleZ}`;
      const row = perModule.get(key) ?? { done: 0, todo: 0 };
      if (entry.step.kind === 'done') row.done += 1;
      else if (entry.step.kind !== 'impossible') row.todo += 1;
      perModule.set(key, row);
    }
    let untouched = 0;
    let finished = 0;
    let partial = 0;
    for (const row of perModule.values()) {
      if (row.done === 0) untouched += 1;
      else if (row.todo === 0) finished += 1;
      else partial += 1;
    }
    log.info(
      `--- ${perModule.size} module(s) of ${MODULE}x${MODULE}: ` +
        `${finished} finished, ${partial} part-built, ${untouched} untouched ---`,
    );

    const unloaded = buckets.get('not loaded')?.length ?? 0;
    if (unloaded > 0) {
      log.warn(`${unloaded} pair(s) are in unloaded chunks and were not classified — they are not in the work list`);
    }

    // Classification needed the whole site loaded; the work loop needs only the local ring. Holding
    // every chest-entity-laden column as a baseline is what let a flying pass OOM at 4GB.
    pruneDistantChunks(bot, config.connection.chunkKeepRadius);

    /**
     * `defects` is the set worth running first: every pair whose next move is a BREAK is one that is
     * already built and already wrong, so it is both the smallest work list and the only one where a
     * mistake costs blocks that are currently standing. It exercises break, place, force-pair and
     * read-back in a run short enough to watch.
     */
    const only = (process.env['CHEST_ONLY'] ?? 'all').trim().toLowerCase();
    const actionable = classified.filter((entry) => entry.step.kind === 'break' || entry.step.kind === 'place');
    const work =
      only === 'defects'
        ? actionable.filter((entry) => entry.step.kind === 'break')
        : only === 'missing'
          ? actionable.filter((entry) => entry.step.kind === 'place')
          : actionable;

    if (only !== 'all') {
      log.info(`CHEST_ONLY=${only} — working ${work.length} of ${actionable.length} outstanding pair(s)`);
    }

    /**
     * CHEST_LAYERS=1-4 — restrict the run to a band of schematic layers.
     *
     * This site has its floor AND its ceiling already built, and the ceiling is the binding
     * constraint on how high a bot can work: standing needs two blocks of headroom, so a bot can only
     * ever stand with its feet two layers below the roof. The top layers are hand-placed by the
     * operator for exactly that reason, and a run that keeps walking to them and reporting them out
     * of reach is just noise in the log.
     *
     * It is also how a placement run is kept small enough to watch: layers 1 to 4 sit within reach of
     * a bot standing on the floor, so they need no climbing at all.
     */
    /**
     * CHEST_SHARD=1/3 — split the work between bots.
     *
     * Sharding is by MODULE, not by pair. Two bots working adjacent pairs would fight: force-pairing
     * needs the partner cell to be a single chest at the moment of the click, and a second bot
     * placing next door changes that state underneath the first. Whole 16x16 modules are at least a
     * module apart, so the bots cannot reach each other's work even at full interaction range.
     */
    const shard = parseShard(process.env['CHEST_SHARD']);
    if (shard !== null) {
      /**
       * CONTIGUOUS BANDS, NOT A HASH.
       *
       * The first version sharded with `(moduleX * 31 + moduleZ) % n`, which was chosen to guarantee
       * that no two bots ever hold adjacent modules. It does that — by scattering each bot's modules
       * across the whole footprint, so finishing one module left the next one sixty-odd blocks away.
       * Watching it, a bot placed a bank of chests, walked off across the site, placed another, and
       * walked off again. That reads exactly like a bot abandoning a chunk, and it was simply the
       * order it had been given.
       *
       * A band of whole modules keeps a bot inside one strip for its entire run. Bands still cannot
       * collide: the chest banks sit eight blocks inside each module, so two bots working either side
       * of a band boundary are still further apart than anything either can reach.
       */
      /**
       * SPREAD THE REMAINDER, DO NOT CEIL IT AWAY.
       *
       * `ceil(columns / shards)` starves the last bot whenever the division is uneven, and it is
       * almost always uneven: 11 module columns across 5 bots gives a band of 3, so shards 1-4 take
       * 3,3,3,2 and shard 5 is handed the empty slice past the end. bot_3 drew that slice and
       * spent 27 passes logging in, reporting "0 of 39380 pair(s)" and logging out — worse than idle,
       * because reconnect churn is what trips 6b6t's verification gate.
       *
       * Giving the first `remainder` bands one extra column keeps every band within one column of
       * every other and leaves none empty. Bands stay contiguous, so the anti-collision reasoning
       * above still holds — a bot still works one strip, and strips are still module-wide apart.
       */
      const columns = [...new Set(work.map((e) => e.pair.moduleX))].sort((a, b) => a - b);
      // This driver worked the even split out first, the hard way. It now lives in shard.ts and its
      // two siblings call the same function — they had both kept the Math.ceil version that starves
      // the tail, which is the drift this repo keeps paying for.
      const mine = new Set(shardOf(columns, shard.index, shard.of));
      if (mine.size === 0) {
        log.warn(
          `there are only ${columns.length} module column(s) of work left and ${shard.of} bots asking for ` +
            'one each — this shard has none, so fewer bots would finish this sooner',
        );
      }
      const filtered = work.filter((e) => mine.has(e.pair.moduleX));
      log.info(
        `CHEST_SHARD=${shard.index}/${shard.of} — ${filtered.length} of ${work.length} pair(s), ` +
          `in ${mine.size} of ${columns.length} module column(s)`,
      );
      work.length = 0;
      work.push(...filtered);
    }

    const band = parseLayerBand(process.env['CHEST_LAYERS']);
    const banded = band === null ? work : work.filter((e) => e.pair.layer >= band.min && e.pair.layer <= band.max);
    if (band !== null) {
      log.info(`CHEST_LAYERS=${band.min}-${band.max} — ${banded.length} of ${work.length} pair(s) are in that band`);
      work.length = 0;
      work.push(...banded);
    }

    if (work.length === 0) {
      log.info('nothing to do');
      return 0;
    }

    const chestsNeeded = work.reduce((sum, entry) => sum + chestsFor(entry), 0);
    const held = bot.inventory.items().filter((item) => item.name === 'chest').reduce((sum, item) => sum + item.count, 0);
    const axe = bot.inventory.items().some((item) => item.name.endsWith('_axe'));
    log.info(`this run needs up to ${chestsNeeded} chest(s); the bot is holding ${held}`);
    if (!axe) {
      log.info('no axe in inventory — chests will be broken by hand at about 4s each');
    }

    /**
     * The bot resupplies itself. If it cannot, say so BEFORE the run rather than stopping at pair
     * three with a half-built pair standing — an unattended fleet that needs hand-feeding is not a
     * fleet, and the failure needs to be visible at the top of the log, not buried in the middle.
     */
    const supplyChestPos =
      placement.supplyChest === null
        ? null
        : new Vec3(placement.supplyChest.x, placement.supplyChest.y, placement.supplyChest.z);
    const supplier =
      supplyChestPos === null || process.env['CHEST_SUPPLY'] === '0'
        ? null
        : new Supplier(bot, config.build, log.child('supply'), supplyChestPos);
    /** See the hopper pass: what this run builds with is never "surplus" to be handed back. */
    supplier?.protect(['chest', 'hopper']);

    if (supplier === null) {
      log.warn(
        placement.supplyChest === null
          ? 'no "supplyChest" in the build file — the bot cannot restock itself and will stop when it runs dry'
          : 'CHEST_SUPPLY=0 — restocking disabled for this run',
      );
    } else if (dry) {
      const stock = await supplier.inventoryReport();
      if (stock === null) {
        log.error('could not read the supply chest — an armed run would not be able to restock');
      } else {
        log.info('--- the supply chest holds ---');
        for (const [item, count] of [...stock].sort((a, b) => b[1] - a[1]).slice(0, 12)) {
          log.info(`  ${String(count).padStart(7)}x ${item}`);
        }
        const chests = stock.get('chest') ?? 0;
        log.info(
          chests >= chestsNeeded
            ? `enough chests on site for this run (${chests} available, ${chestsNeeded} needed)`
            : `NOT enough chests on site: ${chests} available, ${chestsNeeded} needed`,
        );
      }
    }

    if (dry) {
      log.info(`${work.length} pair(s) need work. Re-run without CHEST_DRY=1 to do it.`);
      return 0;
    }

    /**
     * Work the build's own grain: a layer at a time, a module at a time, and within a module in
     * reading order.
     *
     * Sorting by raw distance looked reasonable and was wrong. Consecutive pairs ended up on
     * different layers and in different modules, so every single one needed its own walk — and each
     * walk is a pathfinding search through a structure of open shafts, which is where the seconds go.
     * Following the module grid keeps the next pair a step or two from the last, so one walk serves a
     * whole bank of chests instead of one pair.
     */
    /**
     * THE ORDER FOLLOWS THE LOCOMOTION.
     *
     * Flying — ORBIT THE TOWER (the operator's model): one module, one LAYER, snaking around the
     * cells of that layer, then up one and around again. Consecutive targets are horizontally
     * adjacent or a one-block climb, so nearly every leg is a short hop along an open face. The old
     * order finished a whole bank to layer 21 and then dropped to layer 1 of the next — and those
     * top-to-bottom transits through the build are where the blocked routes and rubber-bands came
     * from.
     *
     * Walking — module, then BANK, then layer, then row. A walker stands on what it just built: the
     * finished layer N is the floor for layer N+1, and the two banks are separate islands at height
     * because a walker cannot cross a three-wide shaft over a twenty-block drop. Both constraints
     * are real for walkers and pure cost for flyers, which is why this is a branch and not a tune.
     */
    const orbiting = process.env['CHEST_FLY'] === '1';
    work.sort((a, b) => {
      const p = a.pair;
      const q = b.pair;
      return (
        p.moduleX - q.moduleX ||
        p.moduleZ - q.moduleZ ||
        (orbiting
          ? p.layer - q.layer ||
            p.localZ - q.localZ ||
            (p.localZ % 2 === 0 ? p.localX - q.localX : q.localX - p.localX)
          : p.localZ - q.localZ ||
            p.layer - q.layer ||
            p.localX - q.localX)
      );
    });

    /**
     * A dead bot must stop, not carry on.
     *
     * mineflayer respawns automatically, which is the trap: the run continues with a live, healthy
     * bot standing at WORLD SPAWN, millions of blocks from the site, cheerfully asking the pathfinder
     * to walk it to a supply chest on the other side of the map. That is exactly what happened, and
     * nothing in the log said "died" — it said "stopped 22232466 blocks from the supply chest".
     *
     * So death ends the pass with its own exit code. Coming back is a fresh run's job: it reconnects,
     * teleports home and re-reads the world, which is the same idempotent path every run takes, and
     * therefore the one that is exercised constantly rather than only after a death.
     */
    let died = false;
    bot.on('death', () => {
      died = true;
      /**
       * Let go of the position IMMEDIATELY, not at the end of the pass.
       *
       * A dead bot respawns at world spawn, millions of blocks away. The tick hook does not know
       * that: it would go on asserting the position the bot died at, which is now a lie the server
       * has every reason to reject, and the tidy landing in the `finally` would be a descent from a
       * place the bot is no longer in.
       */
      pilot.disengage();
      log.error('the bot DIED — stopping this pass. It respawns at world spawn and comes home next run.');
    });

    /**
     * Gear comes from its OWN chest.
     *
     * Kept apart from the material chest on purpose: a bot topping up 1,728 chests should not have
     * to read every kit box in the container to find them, and the operator can restock either
     * without disturbing the other. Falls back to the material chest when no gear chest is
     * configured, so a site with one container still arms its bots.
     */
    const gearChestPos =
      placement.gearChest === null
        ? supplyChestPos
        : new Vec3(placement.gearChest.x, placement.gearChest.y, placement.gearChest.z);
    const gearSupplier =
      placement.gearChest === null
        ? supplier
        : new Supplier(
            bot,
            config.build,
            log.child('gear'),
            gearChestPos as Vec3,
            /**
             * Gear boxes are LEFT STANDING beside the chest, never broken. A gear-up is several
             * box dances in a row and the reclaim step drops one often enough to have cost two kit
             * boxes in one pass; a placed box cannot despawn, and this chest is where the operator
             * already visits to restock.
             */
            true,
            /** ...and it NEVER receives surplus: it holds the operator's kits, not spare material. */
            false,
          );
    const gearState = newGearState();
    const placer = new ChestPlacer(bot, config.build, log);

    /**
     * FLIGHT IS OPT-IN, and stays that way until it has run a full pass without surprises.
     *
     * The walking path built 169 of 170 reachable pairs and is what the fleet is running right now.
     * Flight reaches pairs walking cannot reach at all — shard 2's last pass gave up on 265 as out of
     * reach — but a bot that flies badly does it twenty layers up. Off by default means the running
     * loops keep their proven behaviour when they pick up this build, and turning it on is a decision
     * rather than an accident.
     */
    const flying = process.env['CHEST_FLY'] === '1';
    // Roof height from the schematic enables the climb-cross-drop route for any-distance transits.
    const buildTop = placement.anchor.y + Math.max(...schematic.regions.map((r) => r.size.y)) + 3;
    const pilot = new HoverPilot(bot, log.child('pilot'), { cruiseY: buildTop });

    // The restock trip flies instead of walking the maze — the walk is the least reliable leg of a
    // pass. ferryTo lands and disengages, so the supplier's ground machinery runs unchanged after it.
    if (flying) {
      supplier?.useFerry((chest) => pilot.ferryTo(chest));
      gearSupplier?.useFerry((chest) => pilot.ferryTo(chest));
    }
    // Last resort for a restock trip: the shared home is the chest area, and /home works from
    // anywhere on site when the maze defeats both the ferry and the walk. Same disengage-and-wait
    // ritual as the displacement recovery, because that one is proven.
    const recallHome = async (): Promise<boolean> => {
      if (pilot.isEngaged()) {
        // LAND, then release — a disengage at altitude is a fall, and the fall damage cancels
        // the /home warmup, which is exactly how the first recall stranded a bot 110 blocks out.
        await pilot.land();
        pilot.disengage();
      }
      await new Promise((r) => setTimeout(r, 5_000));
      bot.chat(renderCommand({ kind: 'home', name: homeName }));
      await new Promise((r) => setTimeout(r, 25_000));
      return true;
    };
    supplier?.useRecall(recallHome);
    gearSupplier?.useRecall(recallHome);

    /**
     * Come down before doing anything that walks.
     *
     * The pathfinder and the hover hook cannot both own the position. Pathfinder sets control states
     * and waits for physics to move the bot; the hook overwrites the position every tick, so the bot
     * never moves, and pathfinder eventually times out having gone nowhere. Restocking and re-gearing
     * both walk across the site, so both land first and take off again afterwards.
     */
    const onGroundFor = async <T>(what: string, action: () => Promise<T>, near?: Vec3): Promise<T> => {
      if (!pilot.isEngaged()) return action();
      /**
       * FLY THERE FIRST, land second — landing where the bot happens to hover strands it in the
       * maze it was flying over, and the walk out has died at "stopped 87 blocks from the supply
       * chest" more than once. ferryTo lands beside the destination and disengages on its own.
       */
      if (near !== undefined) {
        await pilot.ferryTo(near);
      }
      if (pilot.isEngaged()) {
        const landed = await pilot.land();
        if (landed !== 'landed') log.debug(`could not land before ${what}: ${landed}`);
        pilot.disengage();
      }
      try {
        return await action();
      } finally {
        if (flying && (await pilot.engage()) !== 'gliding') {
          log.warn(`could not get airborne again after ${what} — falling back to walking`);
        }
      }
    };

    if (flying) {
      // Gear first: an elytra comes out of the same chest as the armour, and fetching it is a walk.
      await ensureGear(bot, gearSupplier, log, gearState);
      /**
       * CARRY SPARES. An elytra holds 432 durability and loses a point per SECOND of flight, so a
       * bot that hovers continuously burns one about every seven minutes — and when it runs out the
       * glide stops coming back, which reads as "the server refused" and costs the rest of the pass.
       * One live run went through its entire retry budget this way at pairs 104 and 118.
       *
       * Spares are cheap: the gear chest holds over a hundred, and the pilot already picks the
       * healthiest one in the bag whenever it needs to re-engage.
       */
      /**
       * Check EVERY slot, not just the bag. `bot.inventory.items()` excludes the armour and off-hand
       * slots, so a bot wearing an elytra looks like a bot with none — which is how a fleet ends up
       * hoarding one apiece per pass, each run fetching another it was already wearing.
       */
      if (gearSupplier !== null && !hasUsableElytra(bot)) {
        await gearSupplier.replenish('elytra', ELYTRA_SPARES);
      }
      if (await takeOff(bot, pilot, homeName, log)) {
        log.info('flying — hover spots replace standing spots for this pass');
      } else if (supplyChestPos !== null && pilot.headroom(4) < 4) {
        /**
         * Sealed at the spot /home itself lands on — the build has roofed the shared home over.
         * The hopper pass met this first: takeOff's own /home fallback teleports INTO the sealed
         * pocket, so no amount of retrying gets airborne. The fix is the fleet's rehome: walk out
         * to a fresh open column beside the supply chest (rehome walks when it cannot fly, and
         * never /delhomes without a confirmed replacement spot), then try the takeoff once more.
         */
        log.warn('sealed at home itself — the build has roofed the shared home; re-homing beside the supply chest');
        if ((await rehome(bot, pilot, homeName, supplyChestPos, log)) && (await takeOff(bot, pilot, homeName, log))) {
          log.info('flying from the re-homed spot — hover spots replace standing spots for this pass');
        } else {
          log.warn('still not airborne after the re-home attempt — walking instead');
        }
      } else {
        log.warn('CHEST_FLY was set but the bot could not get airborne — walking instead');
      }
    }

    let built = 0;
    let blocksPlaced = 0;
    let blocksBroken = 0;
    let unreachable = 0;
    let gaveUp = 0;
    /** Pairs the world refused more than once — skipped so one sealed cell cannot eat the pass. */
    let abandoned = 0;
    const stubborn = new Map<string, number>();
    const GIVE_UPS_BEFORE_SKIP = Number(process.env['CHEST_GIVE_UPS_BEFORE_SKIP'] ?? 2);
    let restockTrips = 0;
    let walledIn = 0;
    let noSupport = 0;
    /** Lifts asked for this pass, bounded by TP_RIDES_PER_PASS. */
    let tpRides = 0;
    /** Named here so the anchor is resolved once, not per cell. */
    const tpAnchor = CHEST_TP_ANCHOR === account ? null : CHEST_TP_ANCHOR;
    /** Flights that neither arrived nor found the target enclosed — timeouts and rubber-bands. */
    let flightTrouble = 0;
    /**
     * Times the glide was re-established after being written off. Bounded, because a bot that cannot
     * stay airborne should walk rather than spend the pass taking off.
     */
    let flightRetries = 0;
    // Successful restarts are free; the chest pass walks (badly but safely) if takeoff keeps failing.
    /** Pairs skipped because their chunk was never sent — not enclosed, just not visible yet. */
    let unseen = 0;
    let spotFailuresLogged = 0;
    /** Consecutive pairs that burned their whole step budget with nothing appearing — desync smell. */
    let emptyGiveUps = 0;
    /** Pairs with a usable hover spot that the router could not find a way to. */
    let noRoute = 0;
    /** Pairs whose every hover spot is cramped — interior work, left for a walking pass. */
    let interiorLeft = 0;
    /** Pairs the bot flew to successfully, where the placer still would not reach. */
    let arrivedStillShort = 0;
    let shortLogged = 0;
    /** Consecutive unreachable pairs. A long run means the bot is boxed in, not the build. */
    let noRouteStreak = 0;
    let stuckRecoveries = 0;
    const STUCK_STREAK = 20;
    /** Each recovery costs a teleport warmup, so this is bounded rather than tried indefinitely. */
    const MAX_STUCK_RECOVERIES = 2;
    /** Times the server displaced the bot far from the site and /home brought it back. */
    let displacements = 0;
    /**
     * WALL-CLOCK WATCHDOG for the silent desync. The circuit breaker catches three CONSECUTIVE
     * empty give-ups, but a wedged session can also dribble — a skip here, a fast failure there —
     * and hover for many minutes producing nothing while every counter ticks. The operator watched
     * exactly that. Time is the honest measure: a flying bot that completes NOTHING for this long
     * is not building, whatever its log says, and the one cure that has worked every single time
     * is a fresh session. Refreshed by completed pairs, already-correct sweeps, and restocks.
     */
    progressClock.at = Date.now();
    const NO_PROGRESS_MS = 240_000;

    try {
      /**
       * PAIRS THAT WILL NOT BUILD MUST NOT EAT THE PASS.
       *
       * A give-up costs ten placement steps and about fifty seconds. Nothing skipped them, so a pair
       * the world will not accept was retried every time it came round — bot_3 spent over two
       * hours pinned at 7% cycling tower-local[53,L5,65] and [54,L5,65], both halves reading empty
       * every time, until the stall watchdog recycled the pass and the next pass did it again.
       *
       * Almost always these are SEALED: interior cells with a ceiling already above them, which the
       * operator intends to finish by hand. So count them, name them once, and move on to work that
       * can actually be done — the count at the end of the pass is the honest list of what needs
       * hands, which is far more useful than a bot grinding on it forever.
       */
      const stubborn = new Map<string, number>();
      const GIVE_UPS_BEFORE_SKIP = Number(process.env['CHEST_GIVE_UPS_BEFORE_SKIP'] ?? 2);
      let abandoned = 0;

      for (const [index, entry] of work.entries()) {
        if (index >= limit) {
          log.warn(`stopping at CHEST_LIMIT=${limit} with ${work.length - index} pair(s) still outstanding`);
          break;
        }
        const pair = entry.pair;
        const pairKey = `${pair.job.plan.first.x},${pair.job.plan.first.y},${pair.job.plan.first.z}`;
        if ((stubborn.get(pairKey) ?? 0) >= GIVE_UPS_BEFORE_SKIP) {
          abandoned += 1;
          continue;
        }

        if (died) {
          log.warn(`stopped after a death with ${work.length - index} pair(s) outstanding`);
          return 6;
        }
        // A server restart that lobbies the bot and dumps it at world spawn fires no death event —
        // catch every not-at-the-site variant by distance. Try /home first (works from anywhere in
        // the main world, ~30s against ~90s for a reconnect cycle); the 2026-08-11 restart had one
        // backend displacing a bot ~18s after every takeoff while every reconnect found it back at
        // the site. If home does not take hold, stop exactly as before.
        if (flying && pilot.isEngaged() && Date.now() - progressClock.at > NO_PROGRESS_MS) {
          log.error(
            'no pair has completed in four minutes of flying — the session is wedged (the silent ' +
              'desync), and a reconnect is the only cure that has ever worked. Recycling.',
          );
          return 8;
        }
        if (bot.entity.position.distanceTo(anchor) > 10_000) {
          displacements += 1;
          if (displacements > 3) {
            log.error('displaced from the site repeatedly — stopping this pass');
            return 6;
          }
          log.warn(
            `the bot is ${Math.round(bot.entity.position.distanceTo(anchor))} blocks from the site ` +
              `(displacement ${displacements} of 3) — trying /home before giving up`,
          );
          // Land before releasing — a disengage at altitude is a fall, and fall damage cancels
          // the /home warmup this recovery depends on.
          if (pilot.isEngaged()) {
            await pilot.land();
            pilot.disengage();
          }
          await new Promise((r) => setTimeout(r, 5_000));
          if (bot.entity.position.distanceTo(anchor) > 10_000) {
            bot.chat(renderCommand({ kind: 'home', name: homeName }));
            await new Promise((r) => setTimeout(r, 25_000));
          }
          if (bot.entity.position.distanceTo(anchor) > 10_000) {
            log.error('still far from the site after /home — stopping this pass');
            return 6;
          }
          log.info('back at the site — carrying on');
          if (flying) await takeOff(bot, pilot, homeName, log);
          continue;
        }

        /**
         * LOG OUT BEFORE DYING, not after.
         *
         * These accounts carry no food, so nothing regenerates: damage only accumulates. Carrying on
         * at four hearts means the next unlucky fall costs the bot's whole inventory — a shulker of
         * chests included — on a server where it stays on the floor for five minutes and then does
         * not. Quitting is free and the work is idempotent, so the only thing a bail-out costs is the
         * walk back.
         */
        if (bot.health > 0 && bot.health <= LOW_HEALTH) {
          /**
           * EAT BEFORE BAILING. The gear chest holds thousands of enchanted golden apples, and
           * health regenerates whenever food is 18 or better — so a hurt bot that eats keeps
           * working and heals as it goes. One pass logged out at 11.7 health "with no food to
           * regenerate from" while standing a short flight from that chest, because this check ran
           * before the feeding did. Quitting is for when eating FAILED.
           */
          await onGroundFor('emergency feeding', () => ensureGear(bot, gearSupplier, log, gearState), gearChestPos ?? undefined);
          if (bot.food >= 18) {
            log.info(`health is ${bot.health.toFixed(0)} but the bot has eaten — staying on the job to regenerate`);
          } else {
            log.warn(
              `health is down to ${bot.health.toFixed(0)} and eating failed — ` +
                `logging out with ${work.length - index} pair(s) outstanding rather than dying`,
            );
            return 7;
          }
        }

        /**
         * Re-arm periodically rather than every pair. A spent totem is only detectable by the
         * off-hand slot having emptied, and checking that costs nothing — but the resupply trip
         * behind it is not free, so it is checked on the same cadence as the progress line.
         */
        /**
         * A glide that cannot be restored has to come DOWN, not be flown.
         *
         * The pilot holds the last position rather than dropping the bot, so this is not urgent — but
         * it is not recoverable in the air either, and every pair attempted meanwhile is a pair
         * attempted from a bot that cannot move. Landing hands the rest of the pass back to walking,
         * which still works.
         */
        if (pilot.isPositionRejected()) {
          // Re-engage from somewhere OPEN — takeOff knows the escapes (launch pad, then /home).
          // A bare engage() from the floor of a bank has zero headroom and can never succeed.
          const landed = await pilot.land();
          pilot.disengage();
          log.warn(`flight interrupted after ${index} pair(s) (${landed})`);
          if (await takeOff(bot, pilot, homeName, log)) {
            flightRetries += 1;
            log.info(`flight restored (retry ${flightRetries} this pass)`);
          } else {
            log.warn('could not get airborne again — walking for the rest of this pass');
          }
        }

        // Shed the chunk columns flight drags in (mineflayer #1123) — on this site they are fat with
        // chest block entities, and a pass with real cross-site flying filled a 4GB heap in minutes.
        if (index % 25 === 0) {
          pruneDistantChunks(bot, config.connection.chunkKeepRadius);
        }

        // Check from the bot's own inventory first. Landing to discover there was nothing to fetch
        // costs a takeoff, and a takeoff is the one part of flying that can fail.
        if (index % 25 === 0 && gearNeeded(bot)) {
          await onGroundFor('re-gearing', () => ensureGear(bot, gearSupplier, log, gearState), gearChestPos ?? undefined);
        }

        /**
         * WALKING IS A STATE, NOT A SENTENCE. When flight dies mid-pass — usually a spent elytra —
         * the fallback used to be permanent, and one run walked its last 230 targets in nine seconds
         * of instant failures. On the gear cadence: replace a spent elytra (presence is not the
         * question, durability is) and try to get airborne again.
         */
        if (flying && index % 5 === 0 && !pilot.isEngaged()) {
          if (gearSupplier !== null && !hasUsableElytra(bot)) {
            // Toss the spent elytra first — it is worthless and occupies the slot the fresh one
            // needs; a full bag is how kit boxes end up broken on the ground. See the hopper pass.
            const spent = bot.inventory.items().find((item) => item.name === 'elytra');
            if (spent) {
              try {
                await bot.tossStack(spent);
              } catch {
                /* a failed toss just means a fuller bag — carry on */
              }
            }
            await onGroundFor('a fresh elytra', () => gearSupplier.replenish('elytra', 1), gearChestPos ?? undefined);
          }
          if (hasUsableElytra(bot) && (await takeOff(bot, pilot, homeName, log))) {
            flightRetries += 1;
            log.info(`flight restored mid-pass (retry ${flightRetries} this pass)`);
          }
        }

        /**
         * Top up BEFORE the pair, not after running dry. Restocking mid-pair would leave one half
         * standing while the bot walks off across the site, and a half-placed pair is the state most
         * likely to be finished wrongly by whatever runs next.
         */
        if (supplier !== null && supplier.count('chest') < CHEST_LOW_WATER) {
          const result = await onGroundFor('restocking', () => supplier.replenish('chest', CHEST_TARGET), supplyChestPos ?? undefined);
          placer.invalidate();
          restockTrips += 1;
          if (result.have === 0) {
            log.error('out of chests and the supply chest cannot provide any more — stopping here');
            gaveUp += work.length - index;
            return 4;
          }
          log.info(`restocked to ${result.have} chest(s)`);
        }

        let outcome = await placer.build(pair.job);
        if (outcome.kind === 'out-of-reach' && allowMove) {
          if (pilot.isEngaged()) {
            /**
             * FLY TO IT. The reason this is worth the machinery: "out of reach" on a walking bot
             * means the pair is above the four layers it can reach from the floor, which on a
             * 27-layer bank is most of the bank. Height is free now.
             */
            // Instrument the first few failures only: the breakdown is the whole diagnosis, and it is
            // the same story 186 times over.
            const tally: SpotRejections | undefined =
              spotFailuresLogged < 5
                ? { considered: 0, inTheWork: 0, outOfBudget: 0, bodyBlocked: 0, bodyUnloaded: 0 }
                : undefined;
            // A far pair needs its chunks before it can be routed to — see the hopper pass.
            if (bot.blockAt(new Vec3(pair.job.plan.first.x, pair.job.plan.first.y, pair.job.plan.first.z)) === null) {
              const came = await pilot.approach(
                new Vec3(pair.job.plan.first.x, pair.job.plan.first.y, pair.job.plan.first.z),
              );
              // The approach dragged a corridor of columns in — shed the ones behind us.
              pruneDistantChunks(bot, config.connection.chunkKeepRadius);
              if (came !== 'loaded') {
                unseen += 1;
                continue;
              }
            }
            const spots = hoverSpotsFor(pilot, pair.job.plan, config.build.placementReach, tally);
            if (spots.length === 0 && tally) {
              spotFailuresLogged += 1;
              log.info(
                `no hover spot for ${pair.job.label}: ${tally.considered} cells considered — ` +
                  `${tally.inTheWork} in the work, ${tally.outOfBudget} beyond reach ${(config.build.placementReach - 0.7).toFixed(1)}, ` +
                  `${tally.bodyBlocked} body blocked (${tally.bodyUnloaded} of those unloaded)`,
              );
            }
            if (spots.length === 0) {
              /**
               * "NO CLEAR AIR" AND "NO CHUNK" ARE DIFFERENT ANSWERS.
               *
               * `bodyFits` treats an unloaded cell as solid, which is right for flying into it and
               * wrong for describing it: a pair the bot has never been near reads as enclosed by the
               * build when the truth is the bot cannot see it yet. This project has already paid for
               * that confusion once, when 80 pairs were reported as a half-built quartz floor that
               * was in fact complete and simply out of render distance.
               *
               * Flying cannot fix this one — routing refuses to cross unknown ground, by design — so
               * these are counted apart and reported as what they are: work for a pass that starts
               * closer to them.
               */
              if (bot.blockAt(new Vec3(pair.job.plan.first.x, pair.job.plan.first.y, pair.job.plan.first.z)) === null) {
                unseen += 1;
              } else {
                log.debug(`${pair.job.label}: no clear air within reach of it — walled in`);
                walledIn += 1;
              }
            } else if (spots.every((s) => !pilot.hasElbowRoom(s))) {
              /**
               * EVERY SPOT IS CRAMPED — interior work, walking's job. Flying to a spot whose body
               * touches blocks is exactly where hovers wedge, glides die, and the operator watches
               * a bot sit motionless inside a tower. This is the discriminator that survives a
               * pre-built roof: the first attempt filtered on "open sky above" and would have
               * written off the whole top band of this site, whose ceiling the operator placed by
               * hand before the first bot ever flew.
               */
              interiorLeft += 1;
            } else {
              /**
               * ORBIT: one flight request, every workable face acceptable. The pilot floods once
               * from where the bot is and takes whichever candidate the air connects to — the
               * per-face retry loop this replaces ran the expensive FAILED search once per face,
               * and its allocation rate OOM-killed a pass at 4GB. A rubber-band gets one fresh
               * request: the pilot has resynced to wherever the server put the bot, so the second
               * attempt routes from a position both sides agree on.
               */
              /**
               * PREFER A WIDER BERTH. Spots that merely clear the body still bleed health under
               * packet hover (see hasStandoff); spots with room around them do not. Fall back to
               * elbow room rather than starving the spot list — a cramped hover that works beats no
               * hover at all, and the damage watcher is there for the rest.
               */
              const standoff = Number(process.env['HOVER_STANDOFF'] ?? 2);
              const spacious = spots.filter((s) => pilot.hasStandoff(s, standoff));
              const roomy = spacious.length > 0 ? spacious : spots.filter((s) => pilot.hasElbowRoom(s));
              // Settle after a correction and re-route from wherever the bot actually is — an
              // instant re-fly contests the cells the server just objected to. See the hopper pass.
              let flight = await pilot.flyToAny(roomy);
              for (let retry = 0; retry < 3 && flight.kind === 'rubber-banded'; retry += 1) {
                await new Promise((resolve) => setTimeout(resolve, 600));
                flight = await pilot.flyToAny(roomy);
              }
              const lastFailure = flight.kind;

              if (flight.kind === 'arrived') {
                // Moving re-aims the head and can cross a chunk boundary; make no assumptions about
                // either the cached rotation or the server's copy of the sneak latch.
                noRouteStreak = 0;
                placer.invalidate();
                outcome = await placer.build(pair.job);
                /**
                 * ARRIVED AND STILL REFUSED — the silent case, and the one that made a pass score
                 * 5 of 250 with no warning printed anywhere. Every other outcome had a counter; this
                 * one fell through all of them.
                 *
                 * The reported distance discriminates the two causes. Greater than the reach means
                 * the hover spot's budget disagrees with the placer's arithmetic. WITHIN the reach
                 * means the refusal came from somewhere else in `performPlace` that also reports
                 * out-of-reach — the chunk under the target not being loaded is the likely one, since
                 * a bot that has just flown somewhere new is exactly where that happens.
                 */
                if (outcome.kind === 'out-of-reach') {
                  /**
                   * The usual cause here is the chunk under the target arriving a beat after the
                   * bot did — it just flew into render distance, and the placer read the world
                   * before the server sent it. One short settle and one retry resolves those; a
                   * pair that is still short after that gets counted and diagnosed.
                   */
                  await new Promise((resolve) => setTimeout(resolve, 1_500));
                  outcome = await placer.build(pair.job);
                }
                if (outcome.kind === 'out-of-reach') {
                  arrivedStillShort += 1;
                  if (shortLogged < 5) {
                    shortLogged += 1;
                    const within = outcome.distance <= config.build.placementReach;
                    log.info(
                      `${pair.job.label}: flew to a spot and the placer still refused — ` +
                        `${outcome.distance.toFixed(2)} blocks vs reach ${config.build.placementReach}` +
                        (within ? ' (INSIDE reach, so this is not a budget problem)' : ' (outside reach: budget problem)'),
                    );
                  }
                }
              } else if (lastFailure === 'blocked') {
                /**
                 * EVERY face was tried and none routed. Counted separately from "walled in" because
                 * they are opposite problems with opposite fixes, and lumping them together hid this
                 * for five live passes: the summary said 55 pairs had nowhere to hover within reach,
                 * when a spot existed for every one and the routing could not reach any of them.
                 */
                log.debug(`${pair.job.label}: hover spots exist on ${spots.length} side(s) but no route reaches any`);
                noRoute += 1;
                noRouteStreak += 1;
                /**
                 * A LONG RUN OF UNREACHABLE TARGETS MEANS THE BOT IS STUCK, NOT THE BUILD.
                 *
                 * Every pass starts wherever the previous one stopped, and that is often inside a
                 * chest bank. From a sealed pocket the search cannot leave, so every pair in the
                 * shard reports no route and the whole pass scores zero — which is precisely the
                 * run-to-run variance: one pass built 76 pairs, the next built none, on identical
                 * code, because of where the bot happened to be standing.
                 *
                 * Individual unreachable pairs are ordinary. Twenty in a row is a fact about the bot.
                 */
                if (noRouteStreak >= STUCK_STREAK && stuckRecoveries < MAX_STUCK_RECOVERIES) {
                  stuckRecoveries += 1;
                  noRouteStreak = 0;
                  log.warn(
                    `${STUCK_STREAK} unreachable pairs in a row — the bot is boxed in, not the build. ` +
                      `Teleporting home and taking off again (recovery ${stuckRecoveries} of ${MAX_STUCK_RECOVERIES}).`,
                  );
                  await pilot.land();
                  pilot.disengage();
                  bot.chat(renderCommand({ kind: 'home', name: homeName }));
                  await new Promise((resolve) => setTimeout(resolve, 25_000));
                  if (await takeOff(bot, pilot, homeName, log)) {
                    log.info('recovered — airborne from open ground');
                  } else {
                    log.warn('could not get airborne after going home — walking for the rest of this pass');
                  }
                }
              } else {
                // Rubber-bands and timeouts already got their retries — one per remaining spot,
                // each from a freshly resynced position. Persisting past that means systematic.
                log.debug(`${pair.job.label}: flight ${lastFailure} on every candidate — skipping`);
                flightTrouble += 1;
              }
            }
          } else {
            const spots = standingSpotsFor(bot, pair.job.plan, config.build.placementReach);
            if (spots.length === 0) {
              log.debug(`${pair.job.label}: nowhere to stand within reach of it — walled in`);
              walledIn += 1;
            } else {
              /**
               * TRY THE CANDIDATES IN ORDER — one bad pick must not cost the pair.
               *
               * This took a single spot and gave up if the walk failed, while the flying path 150
               * lines above has always tried every hover spot it found. A walk fails for ordinary,
               * survivable reasons on a live site: another bot is standing there, a block went in
               * underneath it, the approach is a one-block step it will not commit to. Abandoning
               * the cell on the first of those turns a momentary obstruction into a permanent hole.
               *
               * Bounded, because each failed walk costs a think timeout plus a deadline, and the
               * ranking means anything past the first few has materially less margin anyway.
               */
              const attempts = Math.max(1, Number(process.env['CHEST_SPOT_ATTEMPTS'] ?? 3));
              for (const spot of spots.slice(0, attempts)) {
                /**
                 * SAY WHICH SPOT, AND HOW FAR UP IT IS.
                 *
                 * "walking to a spot beside it" was true and useless: every one of these failed with
                 * "Took to long to decide path to goal", which is A* exhausting its budget rather
                 * than finding no route — the signature of a goal it cannot get to at all. The one
                 * thing that distinguishes an ordinary walk from an impossible one here is the
                 * HEIGHT of the chosen spot relative to the bot: a spot on top of a module is a
                 * three-block climb with nothing to climb, and no think budget will find it.
                 */
                log.debug(
                  `${pair.job.label}: ${dist(outcome.distance)} away — walking to a spot beside it ` +
                    `(dy ${(spot.y - Math.round(bot.entity.position.y)).toFixed(0)}, ` +
                    `${dist(spot.distanceTo(bot.entity.position))} to the spot)`,
                );
                if (await moveTo(bot, spot, log)) {
                  placer.invalidate();
                  outcome = await placer.build(pair.job);
                  /* Stop on success, or on any refusal that a different standing spot cannot fix. */
                  if (outcome.kind !== 'out-of-reach') break;
                }
              }

              /**
               * WHEN NO ROUTE EXISTS, RIDE ANOTHER BOT UP INSTEAD OF GIVING UP.
               *
               * Operator's idea, 2026-08-14, and the machinery for it was already here: every bot
               * auto-accepts `/tpa` from every other fleet account (`watchForTeleportRequests`
               * above), `/tpy` has no cooldown on 6b6t, and `bootstrap.ts` proves the pairing works
               * live. Only the ASKING half was missing.
               *
               * Why this and not more search time: raising CHEST_THINK_MS from 4s to 20s made path
               * failures go UP, not down. If A* merely needed longer, more time would have helped.
               * It did not, so for most bots these deck routes do not exist at all — and no
               * pathfinder tuning ever fixes a route that is not there. A teleport does not route.
               *
               * Fires only when the cell is still out of reach AND the spots on offer were ABOVE the
               * bot, which is the signature of a deck it cannot climb to. A cell that failed at the
               * bot's own level is a different problem and a teleport would not help it.
               *
               * Bounded per pass, because a bot that cannot use the deck once will not learn to.
               */
              if (
                outcome.kind === 'out-of-reach' &&
                tpAnchor !== null &&
                tpRides < TP_RIDES_PER_PASS &&
                spots[0] !== undefined &&
                spots[0].y - Math.round(bot.entity.position.y) > 1
              ) {
                tpRides += 1;
                const before = bot.entity.position.clone();
                log.info(
                  `${pair.job.label}: no route to a spot ${(spots[0].y - Math.round(before.y)).toFixed(0)} up — ` +
                    `asking ${tpAnchor} for a lift (ride ${tpRides}/${TP_RIDES_PER_PASS})`,
                );
                bot.chat(renderCommand({ kind: 'tpa', target: tpAnchor }));
                await new Promise((resolve) => setTimeout(resolve, TP_RIDE_WAIT_MS));
                const moved = bot.entity.position.distanceTo(before);
                if (moved > 4) {
                  log.info(`lifted ${moved.toFixed(1)} blocks — retrying the cell from up here`);
                  placer.invalidate();
                  outcome = await placer.build(pair.job);
                  if (outcome.kind === 'out-of-reach') {
                    /* Landed somewhere, but still not in range — walk from the new position. */
                    const fromHere = standingSpotsFor(bot, pair.job.plan, config.build.placementReach);
                    if (fromHere[0] && (await moveTo(bot, fromHere[0], log))) {
                      placer.invalidate();
                      outcome = await placer.build(pair.job);
                    }
                  }
                } else {
                  log.info(`${tpAnchor} did not lift us (moved ${moved.toFixed(1)}) — carrying on`);
                }
              }
            }
          }
        }

        // Ran dry between top-ups (a repair can cost more than expected). Fetch and retry once.
        if (outcome.kind === 'no-material' && supplier !== null) {
          const result = await supplier.replenish('chest', CHEST_TARGET);
          placer.invalidate();
          restockTrips += 1;
          if (result.have > 0) {
            log.info(`restocked to ${result.have} chest(s)`);
            // Only a trip that actually GAINED chests resets the wedge clock — a failed trip that
            // merely left the bot holding its old stock must run the clock down, or approach-fail
            // churn reads as progress forever and no watchdog ever fires.
            if (result.gained > 0) progressClock.at = Date.now();
            outcome = await placer.build(pair.job);
          }
        }

        switch (outcome.kind) {
          case 'already-correct':
            progressClock.at = Date.now();
            break;
          case 'built':
            built += 1;
            blocksPlaced += outcome.placed;
            blocksBroken += outcome.broken;
            progressClock.at = Date.now();
            break;
          case 'out-of-reach':
            /**
             * NAME IT. "out of reach: 80" is what this pass reported for every cell of layer 4 while
             * a model said the layer was fine — and with only a count, there was no way to tell which
             * was wrong. Record what is actually around the cell, and which standing spot would have
             * worked, so the next disagreement is settled by evidence instead of arithmetic.
             */
            recordBlocker(
              bot,
              {
                position: new Vec3(pair.job.plan.first.x, pair.job.plan.first.y, pair.job.plan.first.z),
                item: 'chest',
                label: `pair L${pair.job.plan.first.y}`,
              },
              'out-of-reach',
              {
                detail: 'the chest placer reported out-of-reach',
                /**
                 * THE PLACER'S OWN NUMBER, beside the one this file measures.
                 *
                 * They are not the same distance and conflating them wasted an afternoon: the record
                 * below measures eye -> the FIRST half's centre, while the placer measures eye -> the
                 * clicked FACE of whichever reference block it chose, and separately demands both
                 * halves be in range. A blocker log showing "2.98, budget 4.0" therefore looked like
                 * the placer refusing something well inside reach, when it may simply have been
                 * measuring a further point. Record both and the disagreement is readable instead of
                 * inferable.
                 */
                placerDistance: outcome.distance,
              },
              config.build.placementReach,
              4,
              /* Flood under THIS driver's drop bound, or the record describes a bot that is not the
               * one that failed — and "usable spots" becomes a number about a different walker. */
              CHEST_WALK_MAX_DROP,
            );
            unreachable += 1;
            break;
          case 'no-support':
            noSupport += 1;
            break;
          case 'no-material':
            log.error('out of chests with no way to restock — stopping so the rest is not reported as failed');
            gaveUp += work.length - index;
            return 4;
          case 'gave-up':
            gaveUp += 1;
            blocksPlaced += outcome.placed;
            blocksBroken += outcome.broken;
            log.warn(`${pair.job.label}: ${outcome.reason}`);
            /**
             * CIRCUIT-BREAKER for the silent-desync crawl. A pair that burns its whole step budget
             * with NOTHING appearing means the server is dropping our interactions without saying a
             * word — its idea of where we are has drifted from ours in a way no correction announced.
             * One pass spent fifty seconds a pair on that, serially, for twenty minutes. Three in a
             * row is a pattern, and the answer to a broken handshake is a fresh one: land, let real
             * physics re-agree with the server, take off again, re-latch everything.
             */
            if (outcome.placed === 0 && outcome.broken === 0) {
              // Remember THIS pair, so a cell the world refuses stops coming back round.
              const seen = (stubborn.get(pairKey) ?? 0) + 1;
              stubborn.set(pairKey, seen);
              if (seen === GIVE_UPS_BEFORE_SKIP) {
                log.warn(`${local(pair.localX, pair.layer, pair.localZ)}: refused ${seen} times — leaving it for the operator and moving on`);
              }
              emptyGiveUps += 1;
              if (emptyGiveUps >= 3 && pilot.isEngaged()) {
                emptyGiveUps = 0;
                log.warn('three empty give-ups in a row — re-handshaking position with the server');
                await pilot.land();
                pilot.disengage();
                await takeOff(bot, pilot, homeName, log);
                placer.invalidate();
              }
            } else {
              emptyGiveUps = 0;
            }
            break;
        }

        if ((index + 1) % 25 === 0) {
          log.info(progress(index + 1, Math.min(work.length, limit), built));
        }
      }
    } finally {
      /**
       * Land before letting go. Disengaging at height hands a still-gliding bot back to a simulation
       * that will fly it into the nearest wall; disengaging with no glide simply drops it. Both are
       * avoidable, and this runs on the error path too — which is exactly when it matters.
       */
      if (pilot.isEngaged()) {
        const landed = await pilot.land();
        if (landed !== 'landed') log.debug(`could not land at the end of the pass: ${landed}`);
        pilot.disengage();
      }
      bot.setControlState('sneak', false);
      bot.clearControlStates();
    }

    log.info('--- chest pass ---');
    log.info(`  pairs completed:  ${built}`);
    log.info(`  chests placed:    ${blocksPlaced}`);
    log.info(`  chests broken:    ${blocksBroken} (the drops are NOT collected — count them as spent)`);
    log.info(`  out of reach:     ${unreachable}`);
    log.info(`  gave up on:       ${gaveUp}`);
    if (abandoned > 0) {
      // The honest "needs hands" number: pairs the world refused more than once, almost certainly
      // sealed. Skipping them is what stops one bad cell from consuming a whole pass.
      log.info(`  skipped as unbuildable: ${abandoned} (refused repeatedly — for the operator)`);
    }
    log.info(`  restock trips:    ${restockTrips}`);
    if (interiorLeft > 0) {
      log.info(`  interior (cramped-only spots), left for walking: ${interiorLeft}`);
    }
    const air = placer.airPlaceReport();
    if (air.placed > 0 || air.refused > 0) {
      log.info(`  air-placed:       ${air.placed} (no neighbour to click), ${air.refused} refused by the server`);
      if (air.refused > air.placed) {
        log.warn(
          'the server refused more air placements than it honoured — if that persists, set ' +
            'CHEST_AIRPLACE=0 and those pairs go back to being reported as no-support',
        );
      }
    }
    if (flying) {
      const stats = pilot.stats();
      log.info(`  flight:           ${stats.corrections} server correction(s), ${stats.redeploys} re-deploy(s)`);
      if (flightTrouble > 0) {
        log.warn(`${flightTrouble} pair(s) were not reached because the flight timed out or was rubber-banded`);
      }
      if (stats.corrections > 0) {
        log.warn(
          `the server corrected the position ${stats.corrections} time(s) — the probe measured zero, ` +
            'so anything much above that means the flight is being rejected rather than tidied up',
        );
      }
    }
    if (noSupport > 0) {
      log.warn(
        `${noSupport} pair(s) had nothing underneath to build against. That is not a bot fault — the ` +
          'layer below them is missing, and it has to go in first. On this site that is the quartz floor.',
      );
    }
    if (arrivedStillShort > 0) {
      log.warn(
        `${arrivedStillShort} pair(s) were flown to successfully and the placer still refused them. ` +
          'The per-pair lines above say whether the reported distance was inside the reach (something ' +
          'other than the budget — an unloaded chunk under the target is the usual one) or outside it ' +
          '(the hover budget and the placer disagree).',
      );
    }
    if (noRoute > 0) {
      log.warn(
        `${noRoute} pair(s) had a hover spot in reach that the router could not reach. This is the ` +
          'flight bottleneck, not reach and not the build: routeTo offers a straight line, two ' +
          'axis-first routes and twelve sidesteps, which suits crossing an open aisle and does not ' +
          'suit threading a few blocks through a dense bank. It needs a real search over air cells.',
      );
    }
    if (unseen > 0) {
      log.warn(
        `${unseen} pair(s) were skipped because their chunk was never sent — they are not enclosed ` +
          'and not missing, just out of render distance. Flying cannot reach them: routing refuses to ' +
          'cross ground it cannot see. They need a pass that starts nearer, or a walk out to them first.',
      );
    }
    if (walledIn > 0) {
      log.warn(
        `${walledIn} pair(s) have nowhere to stand within reach — they are enclosed by the build. ` +
          'Those need a route opened, or the blocks around them placed in a different order.',
      );
    }
    if (placer.missedForcePairs() > 0) {
      log.warn(
        `${placer.missedForcePairs()} half(s) force-paired into a single before being retried — ` +
          'the server lost the sneak latch that many times. Each one was re-latched and rebuilt.',
      );
    }
    return gaveUp > 0 || unreachable > 0 ? 5 : 0;
  } catch (error) {
    log.fail('chest pass failed', error);
    return 1;
  } finally {
    stallWatch.dispose();
    waterWatch.dispose();
    strandedWatch?.dispose();
    damageWatch.dispose();
    operatorWatch.dispose();
    session.stop('chest pass complete');
  }
}
