/**
 * The block pass: every plain full-cube block the schematic asks for, one item name at a time.
 *
 * Written for the quartz floor and ceiling (24,976 blocks: the y0 floor, the y22 deck, and the
 * upper rim), and deliberately generic — BLOCK_ITEM picks the material, so the same pass lays sea
 * lanterns or anything else with no orientation and no pairing. That lack of blockstate is the
 * whole simplification: a quartz block is right or absent, so this is the hopper pass minus the
 * facing machinery, and it shares everything else — the same hover pilot, supplier, gear,
 * ordering, watchdogs, and stuck-recovery, every piece of which was paid for in campaign nights.
 *
 * Placement is the air-place packet addressed at the target cell itself (see airplace.ts): most of
 * the floor and deck has no neighbour to click when its turn comes, and a vertical face can never
 * force-pair with the chest banks below.
 */
import type { Bot } from 'mineflayer';
import pathfinderPackage from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';

import { airPlaceFields, SINGLE_SAFE_FACE } from './airplace.js';
import { recordBlocker } from './blockers.js';
import { isHorizontal, OPPOSITE, PITCH_LEVEL, vectorFor, yawLookingAt, type Facing, type Horizontal } from './geometry.js';
import { loadConfig } from './config.js';
import { connectionForAccount, rosterPath } from './fleet/connection.js';
import { isValidUsername, renderCommand } from './fleet/bootstrap.js';
import { rehome, takeoffLadder } from './fleet/rehome.js';
import { loadRoster } from './fleet/roster.js';
import { HoverPilot } from './flight/hover.js';
import { pickDiverse } from './flight/hovergeometry.js';
import { ensureGear, gearNeeded, hasUsableElytra, newGearState } from './gear.js';
import { Logger, local, progress } from './logger.js';
import { describe, loadBuildFile, toWorld, type BuildPlacement } from './plan/buildfile.js';
import { localIndex, readLitematic, type Region } from './plan/litematic.js';
import { planScaffold } from './plan/scaffold.js';
import { watchDamage, watchStall, watchStranded, watchWater } from './damage.js';
import { watchForTeleportRequests } from './operatortp.js';
import { resolvePalette } from './plan/palette.js';
import { connectWithRetry, type Session } from './session.js';
import { Supplier } from './supply.js';
import { shardOf } from './shard.js';
import { reachSite, settleChunks, syncPosition } from './survey.js';
import { applyTravelRules, isPositionLoaded, pruneDistantChunks, walkTowardUntilLoaded } from './world.js';

const { Movements, goals } = pathfinderPackage;
const { GoalNear } = goals;

const MODULE = 16;
const LOW_HEALTH = 12;
const BLOCK_LOW_WATER = 64;
/** TWELVE STACKS, same as the hopper pass — the rest of the bag stays free for gear and strays. */
const BLOCK_TARGET = 64 * 12;
/**
 * Total stacks of BUILD MATERIAL one bag may carry, across every material in the plan.
 *
 * A per-material target is a trap once the plan is mixed: twelve stacks of quartz plus twelve of
 * sea lantern is twenty-four of thirty-six slots before a single tool, spare shulker or unpack
 * scratch slot, so the second material's restock died on "inventory too full to unpack another
 * shulker" and its cells were then skipped as "out of sea_lantern" — with fifty shulkers of them
 * sitting in the chest. The bag was the shortage, never the stock.
 */
const BAG_STACKS_FOR_MATERIAL = Number(process.env['BLOCK_BAG_STACKS'] ?? 14);
/** Never carry less than this of a material that has any cells at all — a trip per block otherwise. */
const MIN_MATERIAL_CARRY = 64 * 2;
const ELYTRA_SPARES = 1;
/** How long to wait for an air-placed block to appear. Covers a proxied round trip. */
const CONFIRM_TICKS = 12;
/**
 * How long one walk to a cell may take before it is judged a miss. Consecutive cells are a step or
 * two apart under the build sort, so a healthy walk is under two seconds; this only bites on cells
 * with no route, and it caps how long the pass takes to notice the ground has run out.
 */
const WALK_DEADLINE_MS = Number(process.env['BLOCK_WALK_TIMEOUT_MS'] ?? 15_000);
/**
 * How far a cell may be before walking to it stops being a placement problem and starts being a
 * TRAVEL problem.
 *
 * Walking and flight are not alternatives, they are different jobs: flight crosses the site,
 * walking closes the last few blocks. Ignoring that cost two minutes per escalation — every bot
 * homes at the supply chest, its shard sits ~270 blocks away, and A* was being asked to route the
 * whole way on a four-second think budget. It cannot, so it burned the full deadline eight times
 * and took off anyway. Past this range the answer is always "fly there", and asking the pathfinder
 * first only delays it.
 */
const WALK_RANGE = Number(process.env['BLOCK_WALK_RANGE'] ?? 48);
/**
 * How many times one pass may land and try the ground again. Flight is for reaching the shard;
 * once there, the floor is walkable and walking is what actually places blocks. Capped because on
 * tower work the ground genuinely has run out, and a bot that lands after every placement would
 * spend the pass taking off instead of building.
 */
const MAX_DEESCALATIONS = Number(process.env['BLOCK_LANDINGS'] ?? 3);
/** Ground placements a landing must earn to be worth repeating. */
const DEESCALATION_PAYOFF = 4;
const CRAMPED_PENALTY = 0.5;
const SPOT_CANDIDATES = 6;
const SPOT_SEPARATION = 2.5;

interface PlannedBlock {
  readonly position: Vec3;
  readonly label: string;
  readonly layer: number;
  readonly moduleX: number;
  readonly moduleZ: number;
  readonly localX: number;
  readonly localZ: number;
  /** The material THIS cell needs. Carried per cell so one pass can lay several at once. */
  readonly item: string;
  /**
   * The blockstate the schematic asks for, for the few blocks that have one that matters.
   *
   * Quartz and sea lanterns have no orientation, which is why this pass could ignore blockstates
   * entirely for its whole life. A ladder cannot: `facing` names the side the climber is on, and a
   * ladder hung the wrong way round is a wall decoration.
   */
  readonly properties?: Readonly<Record<string, string>>;
}

/**
 * WHICH WAY TO LOOK TO PLACE AN ORIENTED BLOCK.
 *
 * A hopper takes its facing from the face you CLICK, which is why hoppers.ts can pick a face and be
 * done. A ladder does not. Vanilla's LadderBlock.getStateForPlacement walks
 * `context.getNearestLookingDirections()` and takes the first HORIZONTAL one whose opposite can
 * survive:
 *
 *     for (Direction direction : context.getNearestLookingDirections())
 *         if (direction.getAxis().isHorizontal()) {
 *             state = state.setValue(FACING, direction.getOpposite());
 *             if (state.canSurvive(...)) return state;
 *         }
 *
 * So the facing follows the BOT'S GAZE, and the clicked face is irrelevant to it. Look east, get a
 * ladder facing west.
 *
 * It would be tempting to skip this and trust `canSurvive` to pick the only supported facing — and
 * for a bare shaft that works, because the quartz column is the single solid neighbour. It stops
 * working at exactly the four deck levels: the step-off pads the operator asked for put solid quartz
 * on BOTH sides of the ladder there, so three facings survive and the gaze is what decides. Those
 * four levels per shaft are the only ones a bot ever dismounts at, so getting them backwards would
 * break the ladders precisely where they are used.
 */
export function lookDirectionFor(properties: Readonly<Record<string, string>> | undefined): string | null {
  const facing = properties?.['facing'];
  if (facing === undefined) return null;
  if (!isHorizontal(facing as Facing)) return null;
  return OPPOSITE[facing as Facing] ?? null;
}

/**
 * Ticks to wait after a look before the placement, so the rotation is actually on the wire.
 *
 * Two is Printer's default and this repo's, and it is not a guess about latency — mineflayer only
 * emits rotation from its physics tick, so anything less than one tick is a coin flip by
 * construction. See placeBlock() for the full account of what happens without it.
 */
const ROTATION_SETTLE_TICKS = Number(process.env['ROTATION_SETTLE_TICKS'] ?? 2);

/**
 * Every cell of ANY of `items` the schematic asks for, in world coordinates, each tagged with the
 * material it needs.
 *
 * Multiple materials in ONE plan is the point, not a convenience. Placing quartz and sea lanterns as
 * separate passes leaves the whole platform dark for the length of the quartz pass — which on the
 * 40k is 53,966 blocks — and an unlit floor at night is where creepers spawn and take out the build
 * behind you (operator, repeatedly). Because the sort below is bottom-up by layer, one mixed plan
 * lays each floor's lanterns WITH that floor's quartz: the light arrives with the ground it lights.
 */
function planRegion(placement: BuildPlacement, region: Region, items: readonly string[]): PlannedBlock[] {
  const resolved = resolvePalette(region.palette);
  const planned: PlannedBlock[] = [];

  for (let y = 0; y < region.size.y; y += 1) {
    for (let z = 0; z < region.size.z; z += 1) {
      for (let x = 0; x < region.size.x; x += 1) {
        const index = region.indices[localIndex(region.size, x, y, z)] as number;
        const name = resolved.entries[index]?.blockName;
        if (name === undefined || !items.includes(name)) continue;
        const world = toWorld(placement, region.min, x, y, z);
        /**
         * The blockstate comes off the RAW palette entry, not the resolved one — resolution carries
         * names and validated property strings for the registry check, and hands back an entry whose
         * `properties` is empty for a ladder. Reading the schematic's own entry keeps `facing`.
         */
        const raw = region.palette[index] as { properties?: Record<string, string> } | undefined;
        const properties = raw?.properties;
        planned.push({
          item: name,
          ...(properties !== undefined && Object.keys(properties).length > 0 ? { properties } : {}),
          position: new Vec3(world.x, world.y, world.z),
          label: local(x, y, z),
          layer: y,
          moduleX: Math.floor(x / MODULE),
          moduleZ: Math.floor(z / MODULE),
          localX: x,
          localZ: z,
        });
      }
    }
  }
  return planned;
}

/**
 * DOES THE BUILD STANDING HERE MATCH THE SCHEMATIC AT THIS OFFSET?
 *
 * The anchor block is only a PROXY for this question. It is a good proxy on a fresh site, where one
 * hand-placed corner is the only evidence available — but it is a single point of failure, and on
 * 2026-08-12 it failed: the corner block went missing (it sits on the outer edge of the platform,
 * where blocks get cleared and replaced by hand) and eight consecutive passes refused to start with
 * "the world block at the anchor is air". Nothing was wrong with the placement. The build was fine.
 * One block of quartz was the whole outage.
 *
 * So ask the real question instead. Sample the schematic's own cells near the bot and compare them
 * to the world: if hundreds of them match, the placement is confirmed far more strongly than one
 * corner ever confirmed it, because a mis-set anchor would put EVERY sample on the wrong block.
 *
 * Strided deliberately — a 176x176x27 region is 836k cells and a few hundred near the bot settles
 * it. Cells reading air are skipped rather than counted against: an unbuilt cell is the normal state
 * of a site under construction and says nothing about alignment.
 */
function buildConfirmsPlacement(
  bot: Bot,
  placement: BuildPlacement,
  region: Region,
  want: number,
): { matched: number; checked: number } {
  const resolved = resolvePalette(region.palette);
  const here = bot.entity.position;
  let matched = 0;
  let checked = 0;

  for (let y = 0; y < region.size.y && checked < want; y += 1) {
    for (let z = 0; z < region.size.z && checked < want; z += 2) {
      for (let x = 0; x < region.size.x && checked < want; x += 2) {
        const index = region.indices[localIndex(region.size, x, y, z)] as number;
        const name = resolved.entries[index]?.blockName;
        if (name === undefined || name === 'air') continue;
        const world = toWorld(placement, region.min, x, y, z);
        const at = new Vec3(world.x, world.y, world.z);
        if (at.distanceTo(here) > 48) continue;
        const block = bot.blockAt(at);
        if (!block) continue;
        if (block.boundingBox === 'empty') continue;
        checked += 1;
        if (block.name === name) matched += 1;
      }
    }
  }
  return { matched, checked };
}

/**
 * How many of the schematic's own blocks must match before a missing corner is forgiven. A mis-set
 * anchor lands every sample on the wrong cell, so even a couple of dozen agreeing is decisive; this
 * is set well above coincidence and well below what any built area produces.
 */
const ANCHOR_PROOF_MIN = Number(process.env['BLOCK_ANCHOR_PROOF_MIN'] ?? 32);

type Seen =
  | { kind: 'correct' }
  | { kind: 'missing' }
  | { kind: 'wrong'; what: string }
  | { kind: 'unloaded' };

/** Does the bot's own body occupy this cell? Feet and head both count — either blocks a placement. */
function standingIn(bot: Bot, cell: Vec3): boolean {
  const feet = bot.entity.position.floored();
  return (
    feet.x === cell.x && feet.z === cell.z && (feet.y === cell.y || feet.y + 1 === cell.y)
  );
}

/**
 * Move one cell off the target so the placement has somewhere to go.
 *
 * Deliberately NOT a pathfinder call: the goal is a metre away, A* on a one-wide walkway routinely
 * answers "no path" for it, and the whole point is to escape an oscillation rather than start
 * another one. A short walk towards the emptiest neighbour, capped so the target stays in reach.
 */
async function stepAside(bot: Bot, cell: Vec3, reach: number): Promise<boolean> {
  const options = [
    new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1),
  ];
  for (const dir of options) {
    const spot = cell.offset(dir.x, 0, dir.z);
    const footing = bot.blockAt(spot.offset(0, -1, 0));
    const body = bot.blockAt(spot);
    const head = bot.blockAt(spot.offset(0, 1, 0));
    if (!footing || footing.boundingBox !== 'block') continue;
    if (!body || body.boundingBox !== 'empty') continue;
    if (!head || head.boundingBox !== 'empty') continue;
    if (spot.offset(0.5, 0, 0.5).distanceTo(cell) > reach) continue;

    /**
     * NUDGE, THEN CHECK, RATHER THAN WALK AND HOPE.
     *
     * Holding `forward` for seven ticks covers about a block and a half at walking speed, so a bot
     * stepping off a one-wide catwalk sails past the cell that was checked for footing and into the
     * air beyond it. Two falls in the first hour of the canary, one of them eighty blocks into the
     * water below the site, which cost the whole pass. So: move a couple of ticks at a time and stop
     * the moment the bot is clear of the target cell — it only needs to travel one block.
     */
    await bot.lookAt(spot.offset(0.5, 0.5, 0.5), true);
    let cleared = false;
    for (let nudge = 0; nudge < 4 && !cleared; nudge += 1) {
      bot.setControlState('forward', true);
      await bot.waitForTicks(2);
      bot.setControlState('forward', false);
      cleared = !standingIn(bot, cell);
    }
    await bot.waitForTicks(1);
    if (cleared && !standingIn(bot, cell)) return true;
  }
  return false;
}

function observe(bot: Bot, planned: PlannedBlock, anySolidWillDo = false): Seen {
  const block = bot.blockAt(planned.position);
  if (!block) return { kind: 'unloaded' };
  if (block.name === planned.item) {
    /**
     * RIGHT BLOCK, WRONG WAY ROUND STILL COUNTS AS WRONG.
     *
     * Name equality is the whole test for quartz, and it would quietly pass a ladder facing the
     * opposite way — which is not a ladder you can climb, and which no later pass would ever revisit
     * because the cell reads as done. A wrong-facing ladder is broken and replaced, exactly like a
     * wrong block, since that is what it is.
     */
    const want = planned.properties?.['facing'];
    if (want === undefined) return { kind: 'correct' };
    const got = (block.getProperties() as Record<string, unknown>)['facing'];
    if (typeof got === 'string' && got !== want) return { kind: 'wrong', what: `${block.name} facing ${got}` };
    return { kind: 'correct' };
  }
  /**
   * A WALKWAY ONLY HAS TO HOLD A BOT UP.
   *
   * Operator, 2026-08-12: "so i scaffolded a bunch of blocks around some towers along the outer
   * edge". Without this, every one of those hand-placed blocks that lands on a planned scaffold cell
   * reads as the WRONG block, and the pass's answer to a wrong block is to BREAK it and lay quartz —
   * which destroys the operator's work, wastes the trip, and can drop whoever is standing on it.
   *
   * The schematic proper still demands the exact material, because a stash where a chest became a
   * quartz block is a broken stash. The scaffold is the opposite: any solid full cube is already
   * doing its whole job, so leave it alone. Non-solid blocks (a torch, a slab, water) are not a
   * surface and still count as missing.
   */
  if (anySolidWillDo && block.boundingBox === 'block') return { kind: 'correct' };
  /**
   * Anything a placement would overwrite counts as missing rather than as an obstruction — and on
   * this pass that includes WATER, which matters: the schematic's own water deck spreads into
   * empty deck cells before the quartz arrives, and a flooded cell takes a placement exactly like
   * an air cell does.
   */
  if (block.boundingBox === 'empty') return { kind: 'missing' };
  return { kind: 'wrong', what: block.name };
}

export async function runBlockPass(username?: string): Promise<number> {
  const config = loadConfig();
  const log = new Logger('blocks', config.logLevel);

  /**
   * BLOCK_ITEM takes a COMMA-SEPARATED LIST and defaults to laying the floor and its lighting
   * together. A single name still works for a targeted sweep.
   */
  let items = (process.env['BLOCK_ITEM'] ?? 'quartz_block,sea_lantern')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  /**
   * SCAFFOLD=1 builds walkways instead of the schematic — see plan/scaffold.ts for why the build
   * needs them at all. The materials come from the scaffold options, not BLOCK_ITEM, because the
   * restock logic keys off this list and a bot that fetches only quartz cannot light anything.
   */
  const scaffolding = process.env['SCAFFOLD'] === '1';
  /** Take a walkway back out instead of laying it — see the note at the plan site below. */
  const removingScaffold = scaffolding && process.env['SCAFFOLD_REMOVE'] === '1';
  const scaffoldDeck = (process.env['SCAFFOLD_DECK'] ?? 'quartz_block').trim();
  const scaffoldLantern = (process.env['SCAFFOLD_LANTERN'] ?? 'sea_lantern').trim();
  if (scaffolding) items = [scaffoldDeck, scaffoldLantern];
  const item = items[0] as string; // for log lines that name a single default material
  /**
   * BLOCK_MIN_LAYER / BLOCK_MAX_LAYER bound the pass to a slice of the schematic.
   *
   * BUILD ORDER IS THE ONE THING NO MOVEMENT MODE CAN FIX. The plan is sorted bottom-up, so an
   * unbounded block pass lays the floor and then, once that is done, the CEILING — roofing the tower
   * interior before a single chest or hopper is placed inside it. That is how the 19k site ended
   * with 1,264 hoppers and ~389 chest cells sealed beyond the reach of flight or walking.
   *
   * The 40k order is therefore: floor (layer 0) -> chest/hopper towers (1-21) -> water deck -> ceiling.
   * Run the floor with BLOCK_MAX_LAYER=0, hand over to the chest and hopper drivers, and only then
   * let the block pass finish the top.
   */
  const minLayer = Number(process.env['BLOCK_MIN_LAYER'] ?? 0);
  const maxLayer = Number(process.env['BLOCK_MAX_LAYER'] ?? Number.POSITIVE_INFINITY);
  const dry = process.env['BLOCK_DRY'] === '1';
  const limit = Number(process.env['BLOCK_LIMIT'] ?? 0) || Infinity;
  /**
   * WALK BY DEFAULT, FLY ONLY WHEN THE WORK IS OUT OF REACH ON FOOT.
   *
   * Operator's rule, 2026-08-11: "I'd rather a bot walks than fails to fly 100 blocks." The failure
   * log agrees — of the block pass's warnings, 54 were "the jump never left the ground", 23 were
   * "the server never acknowledged the glide", 6 were spent elytras: about 80% of everything that
   * went wrong was takeoff, for cells the bot could often have walked to. Walking needs no elytra,
   * cannot strand a bot away from its chests, and does not wear out.
   *
   * BLOCK_FLY=1 forces flight, BLOCK_FLY=0 forbids it, and the default 'auto' starts on foot and
   * only takes off after the walk has failed repeatedly — which is what happens when the target is
   * genuinely above standable ground, like the upper layers of a tower.
   */
  const flyMode = (process.env['BLOCK_FLY'] ?? 'auto').trim();
  let flying = flyMode === '1';
  const flyIfStuck = flyMode !== '0' && flyMode !== '1';
  const WALK_FAILURES_BEFORE_FLIGHT = Number(process.env['BLOCK_WALK_PATIENCE'] ?? 8);

  const placement = loadBuildFile(process.env['STASH_BUILD_FILE'] ?? './sites/build.json');
  log.info(describe(placement));
  log.info(dry ? 'DRY RUN — nothing will be placed' : 'ARMED — this run places blocks');

  const schematic = await readLitematic(placement.schematicPath);
  const planned: PlannedBlock[] = [];
  if (scaffolding) {
    const region = schematic.regions[0];
    if (region === undefined) {
      log.error('the schematic has no regions — nothing to scaffold around');
      return 4;
    }
    const plan = planScaffold(region, {
      /**
       * THE LADDER. 5,10,15,19 — four decks, 18,173 blocks.
       *
       * Two modelling errors put this at SIX decks with one at level 3, and both were in the
       * verifier rather than the code it checks. `inReach()` here has always been right — eye at
       * feet+1.62, eye-to-cell-centre within reach-0.5 — while verify-scaffold.mjs measured from the
       * FEET and assumed the reachable band was symmetric about them. It is neither: Minecraft
       * measures from the eye, so the envelope sits 1.62 higher and leans hard upward. A deck covers
       * its own layer and the four above, not two up and two down.
       *
       * Corrected (reach 4.5, vanilla on 6b6t per the operator), the tiling falls out as
       * floor 1-4, 5 covers 5-9, 10 covers 10-14, 15 covers 15-19, 19 covers 19-21. Three decks
       * cannot work — the floor only reaches layer 4 — so four is the true floor, at 18,173 blocks
       * against the 27,236 originally planned. All 18 invariants, 0% of walkway cells stranded.
       */
      levels: (process.env['SCAFFOLD_LEVELS'] ?? '5,10,15,19')
        .split(',')
        .map((n) => Number(n.trim()))
        .filter((n) => Number.isFinite(n)),
      deck: scaffoldDeck,
      lantern: scaffoldLantern,
      lanternEvery: Math.max(2, Number(process.env['SCAFFOLD_LANTERN_EVERY'] ?? 6)),
    });
    for (const note of plan.notes) log.info(`scaffold — ${note}`);
    /**
     * SCAFFOLD_REMOVE=1 TAKES A WALKWAY BACK OUT.
     *
     * Needed the moment a walkway level turns out to be the wrong one: the first ladder of levels
     * started at 1, which puts a walkway directly on the floor — no extra reach, since the floor
     * already covers layers 1 to 3, but a one-block curb down every aisle at exactly the height the
     * bots travel and restock at. The operator spotted it in-world ("shouldn't have walkways at
     * level 1") after about a thousand of them were down.
     *
     * The plan is the same set of cells either way, so removal is the same pass with the verdicts
     * inverted: a cell that HAS the scaffold block is work, and the work is to break it.
     */
    if (process.env['SCAFFOLD_REMOVE'] === '1') {
      log.info(`REMOVING scaffold at level(s) ${process.env['SCAFFOLD_LEVELS'] ?? 'default'} — ${plan.cells.length} cell(s) to clear`);
    }
    for (const cell of plan.cells) {
      const world = toWorld(placement, region.min, cell.x, cell.y, cell.z);
      planned.push({
        item: cell.item,
        position: new Vec3(world.x, world.y, world.z),
        label: `${cell.role} ${local(cell.x, cell.y, cell.z)}`,
        layer: cell.y,
        moduleX: Math.floor(cell.x / MODULE),
        moduleZ: Math.floor(cell.z / MODULE),
        localX: cell.x,
        localZ: cell.z,
      });
    }
  } else {
    for (const region of schematic.regions) {
      planned.push(...planRegion(placement, region, items));
    }
  }
  /**
   * How many the SCHEMATIC holds, before the layer band narrows it. The difference between "this
   * build contains no ladders" and "this layer contains no ladders" is the difference between a
   * typo and an ordinary Tuesday, and they were being reported identically — see below.
   */
  const inSchematic = planned.length;
  if (minLayer > 0 || Number.isFinite(maxLayer)) {
    const before = planned.length;
    for (let i = planned.length - 1; i >= 0; i -= 1) {
      const layer = (planned[i] as PlannedBlock).layer;
      if (layer < minLayer || layer > maxLayer) planned.splice(i, 1);
    }
    log.info(`layers ${minLayer}..${Number.isFinite(maxLayer) ? maxLayer : 'top'} only — ${planned.length} of ${before} cell(s)`);
  }
  for (const name of items) {
    log.info(`the schematic asks for ${planned.filter((c) => c.item === name).length} ${name}(s)`);
  }
  if (planned.length === 0) {
    /**
     * AN EMPTY LAYER BAND IS NOT AN EMPTY SCHEMATIC, and conflating them cost a wrong diagnosis the
     * first time the ladder phase ran.
     *
     * Layer 0 holds no ladders — the shafts start at y=2 — so the perfectly normal answer is "nothing
     * here, move on". What came out instead was `the schematic holds none of "ladder" at all — check
     * BLOCK_ITEM`, which is false (it holds 80) and points at the one thing that was right. Worse was
     * the exit code: 4 means OUT OF MATERIAL, so the loop slept two minutes, retried, got the same
     * answer and stopped with "out of material twice" — a bot reporting an empty ladder chest that
     * was, in fact, full. Every layer without ladders would have paid that twice over, and the log
     * would have read like a supply problem for the whole build.
     *
     * Exit 0 is the truth: this band is done. The supervisor's probe reads "nothing to do" and skips
     * the fleet instead of committing it.
     */
    if (inSchematic === 0) {
      log.error(`the schematic holds none of "${items.join(', ')}" at all — check BLOCK_ITEM`);
      return 4;
    }
    log.info(
      `nothing to do — the schematic holds ${inSchematic} ${items.join('/')} cell(s), but none ` +
        `in layers ${minLayer}..${Number.isFinite(maxLayer) ? maxLayer : 'top'}`,
    );
    return 0;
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
  let died = false;
  const buildTop = placement.anchor.y + Math.max(...schematic.regions.map((r) => r.size.y)) + 3;
  const pilot = new HoverPilot(bot, log.child('pilot'), { cruiseY: buildTop });

  const operatorIgn = (process.env['OPERATOR_IGN'] ?? '').trim();
  /**
   * TP_ALLOW adds trusted VISITORS to the teleport allow-list — people, not fleet accounts.
   *
   * This is a security boundary (see operatortp.ts): `/tpy` hands over the stash location, so the
   * list is names we were told to trust and nobody else. Lukus1110 is the operator's partner and
   * visits the sites (operator, 2026-08-11). Names are validated against Mojang's charset before
   * they go anywhere near a command, so a malformed entry is dropped rather than concatenated.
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
  const tpWatch = watchForTeleportRequests(bot, tpAllowed, log);
  log.info(`accepting teleport requests from ${tpAllowed.join(', ')}`);
  const damageWatch = watchDamage(bot, log.child('damage'));
  const waterWatch = watchWater(bot, homeName, log.child('water'));
  /** Assigned once the build file is loaded — the site geometry is what makes "lost" measurable. */
  let strandedWatch: { dispose(): void } | null = null;
  // Bumped on every placement, break, confirm, and restock; the stall watchdog reads it from a
  // timer, so a hang ANYWHERE — grounded, mid-await, mid-window — still gets recycled.
  const progressClock = { at: Date.now() };
  const stallWatch = watchStall(progressClock, log.child('stall'));
  bot.on('death', () => {
    died = true;
    pilot.disengage();
    log.error('the bot DIED — stopping this pass');
  });

  try {
    const anchor = new Vec3(placement.anchor.x, placement.anchor.y, placement.anchor.z);
    /** Off the build is a recall, never a climb — the platform has no route back up. */
    strandedWatch = watchStranded(
      bot,
      homeName,
      { anchor, buildY: placement.anchor.y, radius: Number(process.env['SITE_RADIUS'] ?? 500) },
      log.child('stranded'),
    );
    if (!(await reachSite(bot, anchor, homeName, log))) return 2;
    await settleChunks(bot, log, Number(process.env['SURVEY_SETTLE_MS'] ?? 15_000));

    /**
     * THE ANCHOR BLOCK IS THE GO SIGNAL on a fresh site. Nothing else in the drivers verifies the
     * placement against the world, and this pass is the FIRST one on a new site by design — a
     * mis-set anchor here commits fifty thousand blocks one cell off, every placement individually
     * succeeding. So the operator hand-places one block of the schematic's corner material at the
     * anchor, and this check refuses to start until the world agrees with the file. Sites where
     * the corner is legitimately something else opt out with BLOCK_ANCHOR_UNCHECKED=1.
     */
    if (process.env['BLOCK_ANCHOR_UNCHECKED'] !== '1') {
      const first = schematic.regions[0];
      /**
       * CHECK THE CELL THAT ACTUALLY LANDS ON THE ANCHOR, not local (0,0,0).
       *
       * They are the same cell only while the region's own offset is zero. A region with a negative
       * Position — which is how a build is made to grow AWAY from its anchor rather than out of it —
       * puts local (0,0,0) somewhere else entirely, and this check would then compare the world block
       * under the operator's marker against the material of a cell up to a hundred blocks away. It
       * would usually pass by luck, both being floor quartz, which is worse than failing.
       *
       * toWorld() applies regionMin before the rotation, so the cell sitting on the anchor is exactly
       * local (-min.x, -min.y, -min.z).
       */
      const cornerLocal = first === undefined
        ? { x: 0, y: 0, z: 0 }
        : { x: -first.min.x, y: -first.min.y, z: -first.min.z };
      const cornerInRange =
        first !== undefined &&
        cornerLocal.x >= 0 && cornerLocal.x < first.size.x &&
        cornerLocal.y >= 0 && cornerLocal.y < first.size.y &&
        cornerLocal.z >= 0 && cornerLocal.z < first.size.z;
      const cornerName =
        first === undefined || !cornerInRange
          ? null
          : (first.palette[first.indices[localIndex(first.size, cornerLocal.x, cornerLocal.y, cornerLocal.z)] as number]?.name ?? '')
              .replace('minecraft:', '');
      /**
       * "UNLOADED" IS NOT "WRONG". The check exists to catch a mis-set anchor, and an unloaded
       * chunk says nothing about the anchor at all — it says the chunk has not arrived yet. Treating
       * the two the same refused a perfectly good pass on 2026-08-11 ("the world block at the anchor
       * is unloaded") and would have kept refusing every retry, so wait for the chunk before judging.
       */
      let worldAt = bot.blockAt(anchor)?.name ?? 'unloaded';
      for (let wait = 1; wait <= 6 && worldAt === 'unloaded'; wait += 1) {
        log.info(`the anchor chunk has not arrived yet — waiting (${wait} of 6)`);
        await settleChunks(bot, log, 5_000);
        worldAt = bot.blockAt(anchor)?.name ?? 'unloaded';
      }
      if (worldAt === 'unloaded') {
        /**
         * REFUSING HERE ONLY MAKES SENSE ON A FRESH SITE.
         *
         * The anchor is the go signal because a mis-set one commits fifty thousand blocks a cell off
         * — but that risk exists only while nothing has been built yet. Once the schematic's own
         * blocks are standing in the world, they ARE the confirmation, and demanding a look at the
         * anchor punishes exactly the bots doing the most work: on a 176x176 build a bot on the far
         * corner of its shard is 290 blocks out, the anchor chunk is not loaded from there, and the
         * pass died at exit 3 (live, 2026-08-11, immediately after the site-radius fix let it stay
         * put instead of teleporting home).
         *
         * So sample the plan instead. Anything already correct means we are standing in a build that
         * matches this schematic at this offset, which is the same assurance the corner block gives.
         */
        /**
         * SAMPLE WHAT THE BOT CAN ACTUALLY SEE. The first attempt at this took the first 2,000 cells
         * in schematic order — which all sit beside the anchor, the very place a far-flung bot
         * cannot load. It found nothing standing and refused anyway, which is how the fix produced
         * the failure it was written to prevent. Look at the plan NEAR THE BOT instead.
         */
        const here = bot.entity.position;
        const sample = planned.filter((cell) => cell.position.distanceTo(here) < 64).slice(0, 2_000);
        const standing = sample.filter((cell) => observe(bot, cell, scaffolding).kind === 'correct').length;
        if (sample.length === 0) {
          log.error('not standing anywhere near this schematic — refusing to build');
          return 3;
        }
        if (standing > 0) {
          log.info(
            `the anchor chunk is out of range, but ${standing} of this schematic's blocks are already ` +
              'standing here — the placement is confirmed by the build itself',
          );
        } else {
          log.error(
            'the anchor chunk never loaded and nothing of this schematic is standing nearby — ' +
              'refusing to build rather than risk committing the whole thing one cell off',
          );
          return 3;
        }
      }
      if (worldAt !== 'unloaded' && cornerName && worldAt !== cornerName) {
        /**
         * A BROKEN CORNER IS NOT A MOVED BUILD — ask the build before refusing.
         *
         * This branch used to return 3 outright, which is right on a fresh site and wrong on a live
         * one: the corner sits on the platform's outer edge, it gets cleared and rebuilt by hand,
         * and when it went missing on 2026-08-12 the fleet spent every pass logging in, refusing,
         * and logging out again — eight in thirteen minutes, on a server where relogging is the
         * expensive thing to do. Falling back to the build itself keeps the protection (a genuinely
         * mis-set anchor still finds nothing matching) without letting one block halt the site.
         */
        const proof = buildConfirmsPlacement(bot, placement, first as Region, 400);
        if (proof.matched >= ANCHOR_PROOF_MIN) {
          log.warn(
            `the anchor block is ${worldAt}, not the schematic's ${cornerName} — but ${proof.matched} of ` +
              `${proof.checked} of this schematic's blocks sampled nearby match it exactly, so the placement ` +
              'is confirmed by the build itself. Someone broke the corner marker; replace it when convenient',
          );
        } else {
          log.error(
            `the world block at the anchor is ${worldAt}, but the schematic's corner is ${cornerName}, and ` +
              `only ${proof.matched} of ${proof.checked} blocks sampled nearby match the schematic — ` +
              'refusing to build rather than risk committing the whole thing one cell off. Place the corner ' +
              'block by hand to confirm the anchor, or set BLOCK_ANCHOR_UNCHECKED=1',
          );
          return 3;
        }
      } else if (worldAt !== 'unloaded') {
        log.info('anchor confirmed — the world corner matches the schematic');
      }
    }

    /* ---- classify ------------------------------------------------------------------------- */
    /**
     * DO NOT CLASSIFY A SITE THAT HAS NOT ARRIVED.
     *
     * Unloaded cells count as work — they have to, or the far half of a shard reads as finished.
     * But that makes the work list only as honest as the chunks: a bot that classifies before the
     * site loads sees "already correct: 784, not loaded: 22932", takes a sixth of TWENTY-TWO
     * THOUSAND mostly-finished cells, and spends its whole pass travelling to blocks that are
     * already placed. bot_1 did exactly that on 2026-08-11 — each pass woke, mis-classified,
     * achieved nothing, and was recycled by the stall watchdog, which from outside looks like a bot
     * flickering on and offline and littering a shulker every time.
     *
     * Fifteen seconds is enough when the server is calm and nowhere near it when 6b6t is loaded, so
     * wait on the OBSERVATION rather than the clock: settle again while most of the site is still
     * missing, and give up waiting rather than give up building.
     */
    const sample = () => {
      let seenLoaded = 0;
      for (const cell of planned) if (observe(bot, cell, scaffolding).kind !== 'unloaded') seenLoaded += 1;
      return seenLoaded / Math.max(1, planned.length);
    };
    const wantLoaded = Number(process.env['BLOCK_MIN_LOADED'] ?? 0.5);
    for (let wait = 1; wait <= 8 && sample() < wantLoaded; wait += 1) {
      log.info(
        `only ${Math.round(sample() * 100)}% of the site has arrived — waiting for chunks (${wait} of 8)`,
      );
      await settleChunks(bot, log, 5_000);
    }

    const work: PlannedBlock[] = [];
    const tally = { correct: 0, missing: 0, wrong: 0, unloaded: 0 };
    for (const cell of planned) {
      const seen = observe(bot, cell, scaffolding);
      tally[seen.kind === 'correct' ? 'correct' : seen.kind === 'missing' ? 'missing' : seen.kind === 'wrong' ? 'wrong' : 'unloaded'] += 1;
      /**
       * UNLOADED CELLS ARE WORK, NOT SCENERY.
       *
       * Dropping them is why the Egypt build stalled at 47% with every bot announcing "0 blocks
       * outstanding for this bot" and then idling away its remaining passes (2026-08-11). A bot sees
       * only its render distance, so on a 176x176 build the far half of its own shard is invisible
       * at classify time — and invisible meant finished. The operator found the floor and ceiling
       * half-built with bots standing around "looking at nothing".
       *
       * The place loop already knows how to handle a cell it cannot see: it flies to it, which loads
       * the chunk (`pilot.approach` returns 'loaded'), and only gives up if that fails. So the honest
       * work list is everything not known to be correct, and travel is part of the job.
       */
      /**
       * REMOVAL ASKS THE OPPOSITE QUESTION, AND THE WORK LIST HAS TO ASK IT TOO.
       *
       * Only the placing verdicts were inverted (down in the loop), not the classification — so a
       * removal pass built its work list out of the cells that were ALREADY CLEAR and left out every
       * cell that still held a block. The L1 cleanup on 2026-08-12 classified "331 correct, 8019
       * missing", queued the 8,019 no-ops, walked to each one in turn, broke nothing, and never
       * touched the 331 that were the entire point. It logged nothing for twenty-three minutes
       * (the progress line sat after the skip) and never tripped the stall watchdog (the skip bumps
       * the clock), so from outside it looked like a hang. It was working exactly as written.
       */
      if (removingScaffold) {
        if (seen.kind === 'correct' || seen.kind === 'unloaded') work.push(cell);
      } else if (seen.kind === 'missing' || seen.kind === 'wrong' || seen.kind === 'unloaded') {
        work.push(cell);
      }
    }
    if (removingScaffold) {
      // Same tallies, named for the job actually being done — "already correct: 331" on a pass whose
      // job is to DESTROY those 331 reads as good news and is the opposite.
      log.info(`  still standing:  ${tally.correct} (these get broken)`);
      log.info(`  already clear:   ${tally.missing}`);
      log.info(`  not loaded:      ${tally.unloaded} (out of render distance)`);
    } else {
      log.info(`  already correct: ${tally.correct}`);
      log.info(`  missing:         ${tally.missing}`);
      log.info(`  wrong block:     ${tally.wrong} (broken and replaced)`);
      log.info(`  not loaded:      ${tally.unloaded} (out of render distance — the bot flies out to these)`);
    }

    const shed = pruneDistantChunks(bot, config.connection.chunkKeepRadius);
    if (shed > 0) log.info(`released ${shed} distant chunk column(s) held for classification`);

    /**
     * BOTTOM-UP ACROSS THE WHOLE SITE, not module-first. The floor (layer 0) goes in everywhere
     * before any deck cell, because floor cells are placed from a low hover over open aisle and
     * the deck is what would seal that air off — the same reasoning as "roof LAST" for the fresh
     * sites, applied within one pass. Within a layer, modules in order and a snake along the rows,
     * so consecutive targets stay adjacent and flight legs stay short.
     */
    /**
     * A SCAFFOLD PLAN IS ALREADY IN BUILD ORDER AND MUST NOT BE RESORTED. Its cells form one-wide
     * lines where each block is placed from the one before it; sorting by module and snaking along
     * rows would hand the bot the far end of a catwalk first, with nothing under it and nothing to
     * stand on. See plan/scaffold.ts.
     */
    if (!scaffolding) {
      work.sort((a, b) =>
        a.layer - b.layer ||
        a.moduleX - b.moduleX ||
        a.moduleZ - b.moduleZ ||
        a.localZ - b.localZ ||
        (a.localZ % 2 === 0 ? a.localX - b.localX : b.localX - a.localX));
    }

    /* ---- shard --------------------------------------------------------------------------- */
    const shardSpec = process.env['BLOCK_SHARD'];
    let mine = work;
    if (shardSpec) {
      const [i, n] = shardSpec.split('/').map(Number);
      if (i && n && i >= 1 && i <= n) {
        /**
         * SHARD THE REMAINING WORK EVENLY, NOT THE MAP.
         *
         * Splitting by module column looked tidy and starved the fleet: columns do not empty at the
         * same rate, so once a bot's band was finished it got "6 of 5096 block(s)" and idled while
         * 5,090 cells waited in someone else's band. Three of four bots at Egypt were doing nothing
         * for hours on 2026-08-11 with thousands of blocks outstanding — the operator saw bots
         * standing around and reasonably asked what they were for.
         *
         * The work list is already sorted bottom-up and snakes along each row, so an equal slice by
         * INDEX is still spatially coherent — each bot gets a contiguous run of the build — while
         * every bot always receives its fair quarter of whatever is actually left.
         */
        /**
         * SLICE WITHIN EACH LAYER, NOT ACROSS THE WHOLE LIST.
         *
         * A contiguous slice of a bottom-up list hands the LAST bot the TOP of the build. On the 10k,
         * whose walkway decks are part of the schematic, that meant shard 5/5 was given the level-19
         * deck while shard 1/5 was still laying the floor underneath it — nineteen blocks up, with
         * nothing to stand on and nothing to place against. Two bots spent the first passes walking
         * between targets that could not exist yet, which is exactly what the operator saw: "they're
         * placing layers above them, I thought we were going layer by layer".
         *
         * The old reasoning was not wrong, it was incomplete: an index slice IS spatially coherent,
         * and that is all a flat floor needs. A build with vertical dependencies needs the fleet to
         * finish a layer before anyone starts the next. So take a share of EVERY layer, in layer
         * order — bottom-up globally, fair share locally, and nobody ever works above open air.
         */
        const layers = new Map<number, PlannedBlock[]>();
        for (const cell of work) {
          const bucket = layers.get(cell.layer);
          if (bucket === undefined) layers.set(cell.layer, [cell]);
          else bucket.push(cell);
        }
        mine = [];
        for (const layer of [...layers.keys()].sort((a, b) => a - b)) {
          const cells = layers.get(layer) as PlannedBlock[];
          /**
           * Ceil starved the tail, and here it did so PER LAYER — every layer with fewer cells than
           * bots handed the last shards nothing, so the same bots idled repeatedly rather than once.
           * One shared implementation now, for the reason the drift keeps teaching us.
           */
          mine.push(...shardOf(cells, i, n));
        }
        const columns = new Set(mine.map((c) => c.moduleX)).size;
        log.info(
          `BLOCK_SHARD=${shardSpec} — ${mine.length} of ${work.length} block(s) remaining, ` +
            `an equal slice spanning ${columns} module column(s)`,
        );
      }
    }

    if (dry || mine.length === 0) {
      log.info(
        `${mine.length} block(s) outstanding for this bot — ` +
          items.map((name) => `${mine.filter((c) => c.item === name).length} ${name}`).join(', '),
      );
      return 0;
    }

    /* ---- gear up ------------------------------------------------------------------------- */
    /**
     * MATERIAL comes from its own chest when the site has one — the operator stocks quartz
     * separately from the chest/hopper supply. The SHARED HOME stays anchored on the main supply
     * chest regardless: rehome() and the recall must keep converging the fleet on ONE spot, not
     * drift each pass type toward its own material.
     */
    const supplyChestPos =
      placement.supplyChest === null
        ? null
        : new Vec3(placement.supplyChest.x, placement.supplyChest.y, placement.supplyChest.z);
    /**
     * SEA LANTERNS come from their own box. They are a full cube and place like quartz, but the
     * operator stocks them separately and — more to the point — they are the build's lighting, so a
     * lantern pass must never be blocked by an empty quartz chest or vice versa.
     */
    const lanternChestPos =
      placement.lanternChest === null
        ? null
        : new Vec3(placement.lanternChest.x, placement.lanternChest.y, placement.lanternChest.z);
    const blockChestPos =
      placement.blockChest === null
        ? supplyChestPos
        : new Vec3(placement.blockChest.x, placement.blockChest.y, placement.blockChest.z);
    /**
     * ONE SUPPLIER PER MATERIAL, because they live in different boxes and must not block each other:
     * running dry on quartz has to stop the quartz cells, not the lighting, and vice versa.
     */
    /**
     * A CHEST FOR A MATERIAL THE SITE FILE DOES NOT NAME — read from the environment, deliberately.
     *
     * The site file knows about quartz and sea lanterns because those are what a stash is made of.
     * Ladders are not: they arrived as one shulker in one chest, for one pass, and teaching the build
     * file schema a new field for that means editing the one file in this tree that holds real world
     * positions — the file that is gitignored precisely so those never reach the repo.
     *
     * `.env` is already gitignored and already loaded, so `BLOCK_CHEST_LADDER=x,y,z` puts the
     * coordinate exactly where every other secret on this machine lives, and nothing in the repo or
     * in a log ever carries it. Works for any material, so the next one-off costs nothing.
     */
    const chestFromEnv = (name: string): Vec3 | null => {
      const raw = process.env[`BLOCK_CHEST_${name.toUpperCase()}`]?.trim();
      if (raw === undefined || raw.length === 0) return null;
      const parts = raw.split(/[ ,]+/).map(Number);
      if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
        log.warn(`BLOCK_CHEST_${name.toUpperCase()} is not "x,y,z" — ignoring it`);
        return null;
      }
      return new Vec3(parts[0] as number, parts[1] as number, parts[2] as number);
    };
    const chestFor = (name: string): Vec3 | null =>
      chestFromEnv(name)
      ?? (name === 'sea_lantern' && lanternChestPos !== null ? lanternChestPos : blockChestPos);
    /**
     * EXTRA CHESTS STOCKING THE SAME MATERIAL, so the far end of a big build is not a long walk.
     *
     * The 10k grows south and west from its anchor while the original chests sit at the north-east
     * corner: a bot working the far side faces a ~96 block round trip for every restock, which is
     * past the distance where walking works and turns each one into a `/home` on a ten minute
     * cooldown. A second chest at the far corner halves the worst case. The supplier takes whichever
     * is nearest, so listing them is all that is needed — order does not matter.
     */
    const extraFor = (name: string): Vec3[] =>
      /* A material with its own chest has ONLY that chest — the quartz spares do not stock it. */
      chestFromEnv(name) !== null
        ? []
        : (name === 'sea_lantern' ? placement.lanternChestsExtra : placement.blockChestsExtra)
            .map((c) => new Vec3(c.x, c.y, c.z));
    const suppliers = new Map<string, Supplier>();
    for (const name of items) {
      const pos = chestFor(name);
      if (pos === null) continue;
      const all = [pos, ...extraFor(name)];
      if (all.length > 1) log.info(`${name}: ${all.length} chests stocked — the nearest is used each trip`);
      const made = new Supplier(bot, config.build, log.child(`supply:${name}`), all);
      /**
       * Every material in the plan is protected from being shed as surplus. A pass that lays quartz
       * AND sea lanterns has two suppliers, and without this each one treats the other's material as
       * junk: the quartz trip deposits the lanterns, the lantern trip deposits the quartz, and the
       * bot ends up at a chest with a full bag, nothing it can put down, and cells skipped for a
       * material it was carrying a minute ago.
       */
      made.protect(items);
      suppliers.set(name, made);
    }
    /** The primary material's supplier, for the shared plumbing that predates the multi-item plan. */
    const supplier = suppliers.get(item) ?? null;
    const materialChestPos = chestFor(item);
    const gearChestPos =
      placement.gearChest === null
        ? supplyChestPos
        : new Vec3(placement.gearChest.x, placement.gearChest.y, placement.gearChest.z);
    const gearSupplier =
      gearChestPos === null
        ? supplier
        : new Supplier(bot, config.build, log.child('gear'), gearChestPos,
            // Gear boxes are left standing beside the chest, never broken — see the chest pass.
            true,
            // ...and this chest NEVER receives surplus: it holds the operator's kits, not spare material.
            false);
    const gearState = newGearState();

    if (flying) {
      for (const s of suppliers.values()) s.useFerry((chest) => pilot.ferryTo(chest));
      gearSupplier?.useFerry((chest) => pilot.ferryTo(chest));
    }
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
      // The client can keep the OLD position after a teleport — make the server correct us first.
      await syncPosition(bot);
      return true;
    };
    supplier?.useRecall(recallHome);
    gearSupplier?.useRecall(recallHome);

    const onGroundFor = async <T>(what: string, action: () => Promise<T>, near?: Vec3): Promise<T> => {
      if (!pilot.isEngaged()) return action();
      if (near !== undefined) {
        await pilot.ferryTo(near);
      }
      if (pilot.isEngaged()) {
        await pilot.land();
        pilot.disengage();
      }
      try {
        return await action();
      } finally {
        if (flying && (await pilot.engage()) !== 'gliding') log.debug(`could not take off again after ${what}`);
      }
    };

    if (flying) {
      if (await ensureAirborne(bot, pilot, homeName, log)) log.info(`flying — ${item} placed from a hover`);
      else log.warn('could not get airborne — placing from the ground where reach allows');
    }

    await onGroundFor('gearing up', () => ensureGear(bot, gearSupplier, log, gearState), gearChestPos ?? undefined);
    if (flying && gearSupplier !== null && !hasUsableElytra(bot)) {
      await onGroundFor('fetching an elytra', () => gearSupplier.replenish('elytra', ELYTRA_SPARES), gearChestPos ?? undefined);
    }
    /**
     * Load EVERY material before starting. A mixed plan alternates between them constantly, so
     * arriving with only the first one would mean a restock trip every few blocks.
     */
    /**
     * Size each load to the MIX OF WORK LEFT, not to a flat per-material target. The floor is
     * roughly thirty parts quartz to one part sea lantern, so a fair split of the bag is twelve
     * stacks of quartz and two of lantern — and both then fit alongside the gear.
     */
    const targetFor = (name: string): number => {
      const wanted = mine.filter((c) => c.item === name).length;
      if (wanted === 0) return 0;
      const share = wanted / mine.length;
      const stacks = Math.round(BAG_STACKS_FOR_MATERIAL * share);
      return Math.min(BLOCK_TARGET, Math.max(MIN_MATERIAL_CARRY, stacks * 64));
    };
    {
      const aboard: string[] = [];
      for (const name of items) {
        const s = suppliers.get(name);
        if (s === undefined || s.count(name) >= BLOCK_LOW_WATER) continue;
        const got = await onGroundFor(`the first ${name} restock`, () => s.replenish(name, targetFor(name)), chestFor(name) ?? undefined);
        if (got.have > 0) aboard.push(`${got.have} ${name}`);
        else log.warn(`no ${name} in its chest — this pass will skip those cells`);
      }
      if (aboard.length > 0) log.info(`carrying ${aboard.join(', ')}`);
      // Only give up when NOTHING can be placed; one empty box must not stop the other material.
      if (items.every((name) => (suppliers.get(name)?.count(name) ?? 0) === 0)) {
        log.error(`none of ${items.join(', ')} available in any chest — nothing to place`);
        return 4;
      }
    }

    /* ---- place --------------------------------------------------------------------------- */
    let placed = 0;
    /** Consecutive cells walking could not reach — the signal that the work has left the ground. */
    let walkMisses = 0;
    /**
     * Built ONCE. `new Movements(bot)` walks the whole block registry to classify what is walkable,
     * diggable and dangerous — cheap once, ruinous per cell across thousands of them.
     */
    let walkMovements: InstanceType<typeof Movements> | null = null;
    /** Landings spent this pass, and what the last one earned before the ground failed again. */
    let deescalations = 0;
    let groundPlacements = 0;
    let landingWorthIt = true;
    /** Per-material tally, so a mixed pass says how much FLOOR and how much LIGHT went down. */
    const placedBy = new Map<string, number>();
    let broken = 0;
    let unreachable = 0;
    let refused = 0;
    let noRouteStreak = 0;
    let recoveries = 0;
    let noSpot = 0;
    let interiorLeft = 0;
    const flightFailures: Record<string, number> = {};
    let outOfReachAfterArrival = 0;
    let flightRestarts = 0;
    let restartFailures = 0;
    let displacements = 0;
    let rehomedThisPass = false;
    progressClock.at = Date.now();
    const NO_PROGRESS_MS = 180_000;

    try {
      for (const [index, cell] of mine.entries()) {
        if (index >= limit) {
          log.warn(`stopping at BLOCK_LIMIT=${limit} with ${mine.length - index} outstanding`);
          break;
        }
        if (died) return 6;
        if (flying && pilot.isEngaged() && Date.now() - progressClock.at > NO_PROGRESS_MS) {
          log.error(
            `no ${item} placed, broken, or confirmed in three minutes of flying — the session is ` +
              'wedged (the silent desync); recycling for a fresh reconnect',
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
            // The client can keep the OLD position after a teleport — make the server correct us first.
            await syncPosition(bot);
          }
          if (bot.entity.position.distanceTo(anchor) > 10_000) {
            log.error('still far from the site after /home — stopping this pass');
            return 6;
          }
          log.info('back at the site — carrying on');
          if (flying) await ensureAirborne(bot, pilot, homeName, log);
          continue;
        }
        if (bot.health > 0 && bot.health <= LOW_HEALTH) {
          await onGroundFor('emergency feeding', () => ensureGear(bot, gearSupplier, log, gearState), gearChestPos ?? undefined);
          if (bot.food >= 18) {
            log.info(`health is ${bot.health.toFixed(0)} but the bot has eaten — staying on to regenerate`);
          } else {
            log.warn(`health is ${bot.health.toFixed(0)} and eating failed — logging out with ${mine.length - index} outstanding`);
            return 7;
          }
        }

        if (pilot.isPositionRejected()) {
          await pilot.land();
          pilot.disengage();
          if (await ensureAirborne(bot, pilot, homeName, log)) {
            restartFailures = 0;
            flightRestarts += 1;
            log.info(`flight restored (restart ${flightRestarts} this pass)`);
          } else {
            restartFailures += 1;
            if (restartFailures >= 3) {
              log.error(
                `flight failed to restart ${restartFailures} times in a row — stopping with ` +
                  `${mine.length - index} block(s) outstanding rather than reporting them all unreachable`,
              );
              return 8;
            }
            log.warn(`could not get airborne (failure ${restartFailures} of 3) — will retry`);
          }
        }

        if (index % 25 === 0) {
          pruneDistantChunks(bot, config.connection.chunkKeepRadius);
        }
        if (index % 25 === 0 && gearNeeded(bot)) {
          await onGroundFor('re-gearing', () => ensureGear(bot, gearSupplier, log, gearState), gearChestPos ?? undefined);
        }

        if (flying && homeLooksSealed() && !rehomedThisPass && supplyChestPos !== null) {
          rehomedThisPass = true;
          log.info('home is known roofed — moving it to the shared spot by the supply chest, flying or not');
          if (await rehome(bot, pilot, homeName, supplyChestPos, log)) forgiveSealedHome();
          await ensureAirborne(bot, pilot, homeName, log);
        }

        if (flying && index % 5 === 0 && !pilot.isEngaged() && restartFailures < 3
            && (!homeLooksSealed() || index % 25 === 0)) {
          if (gearSupplier !== null && !hasUsableElytra(bot)) {
            const spent = bot.inventory.items().find((i) => i.name === 'elytra');
            if (spent) {
              try {
                await bot.tossStack(spent);
                log.info('tossed a spent elytra to make room for a fresh one');
              } catch {
                /* a failed toss just means a fuller bag — carry on */
              }
            }
            await onGroundFor('a fresh elytra', () => gearSupplier.replenish('elytra', 1), gearChestPos ?? undefined);
          }
          if (hasUsableElytra(bot) && (await ensureAirborne(bot, pilot, homeName, log))) {
            flightRestarts += 1;
            restartFailures = 0;
            log.info(`flight restored mid-pass (restart ${flightRestarts} this pass)`);
          }
        }
        /**
         * Restock THIS CELL'S material from THIS CELL'S chest. Running out of quartz must not halt
         * the lanterns that light the floor already laid, so an empty box skips its own cells and
         * the pass carries on with whatever it still has.
         */
        const cellSupplier = suppliers.get(cell.item) ?? null;
        if (cellSupplier !== null && cellSupplier.count(cell.item) < BLOCK_LOW_WATER) {
          const got = await onGroundFor(`restocking ${cell.item}`, () => cellSupplier.replenish(cell.item, targetFor(cell.item)), chestFor(cell.item) ?? undefined);
          if (got.have === 0) {
            if (items.every((name) => (suppliers.get(name)?.count(name) ?? 0) === 0)) {
              log.error(`out of ${items.join(' and ')} — every chest is empty, stopping`);
              return 4;
            }
            log.warn(`out of ${cell.item} — skipping its cells and carrying on with the rest`);
            unreachable += 1;
            continue;
          }
          // Only a trip that actually GAINED blocks resets the wedge clock — a failed trip that
          // merely left the bot holding its old stock must run the clock down, or approach-fail
          // churn reads as progress forever and no watchdog ever fires.
          if (got.gained > 0) progressClock.at = Date.now();
        }

        if (pilot.isEngaged() && bot.blockAt(cell.position) === null) {
          const came = await pilot.approach(cell.position);
          pruneDistantChunks(bot, config.connection.chunkKeepRadius);
          if (came !== 'loaded') {
            flightFailures[`approach-${came}`] = (flightFailures[`approach-${came}`] ?? 0) + 1;
            unreachable += 1;
            continue;
          }
        }

        if (!inReach(bot, cell.position, config.build.placementReach) && pilot.isEngaged()) {
          const spots = hoverSpotsFor(pilot, cell.position, config.build.placementReach);
          if (spots.length === 0) {
            noSpot += 1;
            unreachable += 1;
            continue;
          }
          const standoff = Number(process.env['HOVER_STANDOFF'] ?? 2);
          const spacious = spots.filter((s) => pilot.hasStandoff(s, standoff));
          const roomy = spacious.length > 0 ? spacious : spots.filter((s) => pilot.hasElbowRoom(s));
          if (roomy.length === 0) {
            interiorLeft += 1;
            unreachable += 1;
            continue;
          }

          let flight = await pilot.flyToAny(roomy);
          for (let retry = 0; retry < 3 && flight.kind === 'rubber-banded'; retry += 1) {
            await new Promise((resolve) => setTimeout(resolve, 600));
            if (inReach(bot, cell.position, config.build.placementReach)) break;
            flight = await pilot.flyToAny(roomy);
          }
          const arrived =
            flight.kind === 'arrived' || inReach(bot, cell.position, config.build.placementReach);

          if (!arrived) {
            flightFailures[flight.kind] = (flightFailures[flight.kind] ?? 0) + 1;
            if (flight.kind === 'blocked') {
              noRouteStreak += 1;
              if (noRouteStreak >= 20 && recoveries < 2) {
                recoveries += 1;
                noRouteStreak = 0;
                log.warn('20 unreachable in a row — going home and taking off again');
                await pilot.land();
                pilot.disengage();
                bot.chat(renderCommand({ kind: 'home', name: homeName }));
                await new Promise((r) => setTimeout(r, 25_000));
                // The client can keep the OLD position after a teleport — make the server correct us first.
                await syncPosition(bot);
                await pilot.engage();
              }
            }
            unreachable += 1;
            continue;
          }
          noRouteStreak = 0;
        }
        /**
         * A WALKER CLOSES THE GAP ON FOOT.
         *
         * Without this the whole walk-first mode was a lie: nothing in this pass ever moved a
         * grounded bot toward a cell, so every bot stood at its supply chest, measured the first
         * eight cells of its shard as out of reach from where it happened to be standing, and took
         * off inside a second. The escalation counter was counting standing still, not walking.
         *
         * Same rules the chest and hopper walkers were tuned to: never dig a route through the
         * stash, no parkour or sprint-jumps across the aisle shafts, and a hard deadline because an
         * unreachable goal never resolves on its own.
         */
        /**
         * WALK THE LONG LEG IN HOPS BEFORE THE SHORT ONE IN A STRAIGHT LINE.
         *
         * The range gate above is right — handing A* a 270-block goal burns its think budget and
         * fails — but on its own it strands a grounded bot completely: BLOCK_FLY=0 leaves no way to
         * travel at all, so a floor sweep launched from the supply chest reported "out of reach:
         * 250, still short after: 250" in TEN SECONDS without taking a step. Every cell was simply
         * further away than the gate allows.
         *
         * Segmented travel is the missing half, and it is what Baritone does: aim at a waypoint a
         * short way along the vector, walk that, re-plan from there. Each hop is a small solvable
         * search inside loaded world, and the far cell comes into normal walking range on the last
         * one. Only for grounded bots — a pilot already has `approach` for this.
         */
        /**
         * HOPS ARE FOR UNLOADED WORLD ONLY. USING THEM ON A WALKWAY IS WHY NOTHING MOVED.
         *
         * Segmented travel aims at a waypoint 32 blocks along the straight line to the target and
         * paths to that. On a solid floor — what it was written for — the waypoint is always on
         * ground and every hop closes real distance. On the walkway network it is wrong nearly every
         * time: 81% of each layer is open air, so the straight-line waypoint hangs over an aisle with
         * no route to it, the hop closes under 2 blocks, and the pass writes the target off. The log
         * said so 77 times in a row — "walking towards it stopped closing ground after 1 hop(s)" —
         * while three separate stair theories got investigated instead.
         *
         * When the target's chunk is already loaded there is no reason to hop at all: A* can see the
         * whole route and will follow the catwalks, which a straight line cannot. It just needs a
         * think budget that matches the distance, since a route along walkways is far longer than
         * the direct line and the default four seconds is sized for a short hop.
         */
        const far = bot.entity.position.distanceTo(cell.position);
        if (
          !inReach(bot, cell.position, config.build.placementReach) &&
          !pilot.isEngaged() &&
          far > WALK_RANGE &&
          !isPositionLoaded(bot, cell.position)
        ) {
          await walkTowardUntilLoaded(bot, cell.position, log, { hops: 12, hopBlocks: 32, stopWithin: WALK_RANGE });
        }
        if (
          !inReach(bot, cell.position, config.build.placementReach) &&
          !pilot.isEngaged()
        ) {
          try {
            if (walkMovements === null) {
              walkMovements = new Movements(bot);
              /**
               * NEVER PLAN A DROP OFF A WALKWAY. THE BOTS WERE NOT SLIPPING — A* WAS AIMING.
               *
               * On a walkway network there is no such thing as a shortcut worth a drop: a step down
               * of one block is a stair, anything more is a fall with extra steps. So this caller
               * takes the strictest drop limit in the codebase. The rest of the rules — no digging,
               * no parkour, no sprinting, no unlimited dive into water — are shared; see
               * applyTravelRules for what they cost when a caller forgets them.
               */
              applyTravelRules(walkMovements, Number(process.env['BLOCK_WALK_MAX_DROP'] ?? 1));
            }
            bot.pathfinder.setMovements(walkMovements);
            /**
             * Budget by distance. A walkway route doubles back along catwalks and spines, so the
             * node count for a 150-block target is nothing like a 10-block one, and a flat 4s think
             * budget silently returns "no path" for anything across the site.
             */
            bot.pathfinder.thinkTimeout = far > WALK_RANGE ? 20_000 : 4_000;
            await Promise.race([
              bot.pathfinder.goto(
                new GoalNear(cell.position.x, cell.position.y, cell.position.z,
                  Math.max(1.5, config.build.placementReach - 1.5)),
              ),
              new Promise((_, reject) =>
                setTimeout(() => reject(new Error('the walk timed out')),
                  far > WALK_RANGE ? WALK_DEADLINE_MS * 4 : WALK_DEADLINE_MS)),
            ]);
          } catch {
            /* judged by reach below, not by the promise */
          }
          bot.pathfinder.setGoal(null);
        }
        /**
         * A BOT CANNOT PLACE A BLOCK INSIDE ITSELF, AND THIS PASS NEVER CHECKED.
         *
         * The chest pass learned this in the morning — standing in the cell was returning
         * "out-of-reach" and costing 50 seconds a pair — but the block pass had no equivalent, which
         * did not matter while it was laying a floor it stood ON and started mattering the moment it
         * built walkways it stands IN. The bot walks onto the cell, the placement is refused because
         * its own body is there, the walk brings it straight back, and it oscillates: "bot_5 is
         * vibrating, stuck".
         *
         * Stepping one cell aside is enough — the target stays well within reach, so the placement
         * that follows succeeds immediately.
         */
        if (standingIn(bot, cell.position)) {
          if (!(await stepAside(bot, cell.position, config.build.placementReach))) {
            recordBlocker(bot, cell, 'standing-in-it',
              { detail: 'the bot is standing in the cell and could not step aside' },
              config.build.placementReach);
            outOfReachAfterArrival += 1;
            unreachable += 1;
            continue;
          }
        }
        if (!inReach(bot, cell.position, config.build.placementReach)) {
          /**
           * NAME THE REASON, WITH THE COORDINATE. "out of reach: 4" is a count of a conclusion; it
           * cannot tell a sealed cell from one the bot simply never walked to, and both have cost
           * days. This writes what is actually around the cell and which standing spot would have
           * worked — see src/blockers.ts.
           */
          recordBlocker(bot, cell, 'out-of-reach',
            { detail: 'arrived but still short', walkAttempted: true },
            config.build.placementReach);
          outOfReachAfterArrival += 1;
          unreachable += 1;
          /**
           * ESCALATE TO FLIGHT ONLY WHEN THE GROUND HAS RUN OUT.
           *
           * Walking handles anything standable — the whole floor, and every tower course the bot can
           * climb onto. What it cannot do is hover beside a cell twenty layers up with nothing
           * underneath. Rather than decide that from geometry, let the work say so: a run of cells
           * that walking could not get within reach of means the job has left the ground, and only
           * then is an elytra worth the takeoff failures it brings with it.
           */
          if (flyIfStuck && !flying) {
            walkMisses += 1;
            if (walkMisses >= WALK_FAILURES_BEFORE_FLIGHT) {
              log.info(
                `${walkMisses} cells in a row out of reach on foot — the work has left the ground, taking off`,
              );
              // A landing that bought fewer than a handful of placements was not travel, it was
              // tower work — stop paying for takeoffs to re-learn that for the rest of the pass.
              if (deescalations > 0 && groundPlacements < DEESCALATION_PAYOFF) {
                landingWorthIt = false;
                log.info(`the ground gave up after ${groundPlacements} placement(s) — staying airborne from here`);
              }
              flying = true;
              walkMisses = 0;
              if (gearSupplier !== null && !hasUsableElytra(bot)) {
                await onGroundFor('fetching an elytra to climb', () => gearSupplier.replenish('elytra', ELYTRA_SPARES), gearChestPos ?? undefined);
              }
              await ensureAirborne(bot, pilot, homeName, log);
            }
          }
          continue;
        }
        // Reached on foot — the ground is still good, so forget the near misses.
        if (flyIfStuck && !flying) walkMisses = 0;

        const seen = observe(bot, cell, scaffolding);

        /* Removal inverts the verdicts: a cell that still holds a block is the work. */
        if (removingScaffold) {
          const standing = bot.blockAt(cell.position);
          if (!standing || standing.boundingBox === 'empty') {
            progressClock.at = Date.now();
          } else if (await breakAt(bot, cell.position, log)) {
            broken += 1;
            progressClock.at = Date.now();
          } else {
            unreachable += 1;
          }
          // OUTSIDE the skip, deliberately: a removal pass that walks a run of already-clear cells
          // used to print nothing at all, which is indistinguishable from a hang.
          if ((index + 1) % 50 === 0) log.info(progress(index + 1, Math.min(mine.length, limit), broken));
          continue;
        }

        if (seen.kind === 'correct') {
          progressClock.at = Date.now();
          continue;
        }
        if (seen.kind === 'wrong') {
          if (await breakAt(bot, cell.position, log)) { broken += 1; progressClock.at = Date.now(); }
          else { unreachable += 1; continue; }
        }

        if (await placeBlock(bot, cell, cell.item, log)) {
          placed += 1;
          placedBy.set(cell.item, (placedBy.get(cell.item) ?? 0) + 1);
          progressClock.at = Date.now();
          if (!flying) groundPlacements += 1;
          /**
           * PUT IT BACK ON THE GROUND ONCE IT HAS ARRIVED.
           *
           * The takeoff was to cross ~270 blocks of site, not to build: a placement while flying
           * means the bot is now standing (hovering) in its own work, where consecutive cells are a
           * step apart and walking beats flying at everything. Without this the escalation was
           * one-way — a bot flew the whole flat floor, which is precisely the mode that produced
           * the failed jumps, unacknowledged glides and spent elytras.
           */
          if (flyIfStuck && flying && landingWorthIt && deescalations < MAX_DEESCALATIONS) {
            deescalations += 1;
            groundPlacements = 0;
            log.info(`arrived in the work — landing to build on foot (landing ${deescalations})`);
            await pilot.land();
            pilot.disengage();
            /**
             * SYNC BEFORE MEASURING ANYTHING. Coming out of packet flight leaves the client holding
             * the position it flew from, and every distance below is computed from it — so the next
             * eight cells all read as hundreds of blocks away, all eight skip the walk as "too far",
             * and the landing is judged worthless half a second after it happened. That is exactly
             * what "the ground gave up after 0 placement(s)" was reporting: not bad ground, a stale
             * position.
             */
            await syncPosition(bot);
            flying = false;
            walkMisses = 0;
          }
        }
        else refused += 1;

        if ((index + 1) % 50 === 0) log.info(progress(index + 1, Math.min(mine.length, limit), placed));
      }
    } finally {
      if (pilot.isEngaged()) {
        await pilot.land();
        pilot.disengage();
      }
      bot.setControlState('sneak', false);
      bot.clearControlStates();
    }

    /**
     * HAND BACK WHAT THIS SHARD NO LONGER NEEDS.
     *
     * Quartz is the floor's material; the twenty-one layers above it are chest and hopper towers
     * that never ask for it. A bot that finishes its quartz still carrying twelve stacks drags them
     * through every later trip and tops them up again at each restock, for cells that do not exist
     * (operator, 2026-08-11). So the moment a material has no unplaced cells left in this bot's
     * share, it goes back to its own chest — quartz to the quartz box, lanterns to the lantern box.
     *
     * A full chest does not stop anything: returnMaterial keeps whatever will not fit and the pass
     * ends normally, because moving on to the next phase matters more than a tidy bag.
     */
    for (const name of items) {
      const supplierFor = suppliers.get(name);
      if (supplierFor === undefined || supplierFor.count(name) === 0) continue;
      const stillWanted = mine.some((cell) => cell.item === name && observe(bot, cell, scaffolding).kind !== 'correct');
      if (stillWanted) continue;
      log.info(`no ${name} cells left in this shard — handing the leftovers back`);
      await supplierFor.returnMaterial(name).catch((error: Error) => {
        log.info(`could not hand back ${name} (${error.message}) — keeping it, the next phase can dump it`);
        return 0;
      });
    }

    log.info('--- block pass ---');
    for (const name of items) log.info(`  ${name} placed:  ${placedBy.get(name) ?? 0}`);
    log.info(`  blocks broken:   ${broken}`);
    log.info(`  out of reach:    ${unreachable}`);
    if (interiorLeft > 0) {
      log.info(`  interior (cramped-only spots), left for walking: ${interiorLeft}`);
    }
    if (unreachable > 0) {
      const flights = Object.entries(flightFailures).map(([kind, n]) => `${n} ${kind}`).join(', ') || 'none';
      log.info(`    no hover spot:      ${noSpot} (the target is enclosed)`);
      log.info(`    flight failed:      ${flights}`);
      log.info(`    still short after:  ${outOfReachAfterArrival} (flew there and it was still out of reach)`);
    }
    log.info(`  refused:         ${refused}`);
    if (flying) {
      const stats = pilot.stats();
      log.info(`  flight:          ${stats.corrections} correction(s), ${stats.redeploys} re-deploy(s)`);
    }
    return unreachable > 0 || refused > 0 ? 5 : 0;
  } catch (error) {
    log.fail('block pass failed', error);
    return 1;
  } finally {
    stallWatch.dispose();
    waterWatch.dispose();
    strandedWatch?.dispose();
    damageWatch.dispose();
    tpWatch.dispose();
    session.stop('block pass complete');
  }
}

/** Strikes against the home spot itself — same per-pass module state as the hopper pass. */
let sealedHomeStrikes = 0;

function homeLooksSealed(): boolean {
  return sealedHomeStrikes >= 2;
}

function forgiveSealedHome(): void {
  sealedHomeStrikes = 0;
}

async function ensureAirborne(bot: Bot, pilot: HoverPilot, homeName: string, log: Logger): Promise<boolean> {
  if (await takeoffLadder(bot, pilot, log)) return true;

  const feet = bot.blockAt(bot.entity.position);
  const inWater = feet?.name === 'water' || (bot.entity as { isInWater?: boolean }).isInWater === true;
  if (!inWater && pilot.headroom(4) >= 4) return false;
  if (!inWater && homeLooksSealed()) return false;

  /**
   * TRY THE TAKEOFF BEFORE THE TELEPORT — the water branch below is a DEADLOCK.
   *
   * It reasons "a glide cannot start in water, so teleport home and launch from dry ground", and
   * `/home` is precisely what water makes impossible: the warmup cancels on movement and a bot
   * bobbing in the sea never stops moving. Measured 2026-08-13 — "still drifting after 12s", then
   * "/home did not move the bot — still 17 blocks below the build". Four bots sat under the platform
   * all evening taking turns at a command that could never fire, and the ladder placed nothing.
   *
   * The premise is also out of date. Takeoff is a PACKET now, not a rocket (operator: "hover at any
   * height/speed, no rocket takeoff"), so it does not care about water or standing on the ground.
   * Ask it first and keep the teleport as the fallback rather than the first move.
   */
  if (inWater) {
    const result = await pilot.engage();
    if (result === 'gliding') {
      log.info('in water — climbed out on the elytra rather than waiting on a teleport that cannot fire');
      return true;
    }
    log.warn(`could not take off in water (${result}) — falling back to the teleport`);
  }

  log.info(
    inWater
      ? 'in water where a glide cannot start — teleporting home to launch from dry ground'
      : 'sealed in with no room to take off — teleporting home to launch from open ground',
  );
  bot.chat(renderCommand({ kind: 'home', name: homeName }));
  await new Promise((resolve) => setTimeout(resolve, 25_000));
  // The client can keep the OLD position after a teleport — make the server correct us first.
  await syncPosition(bot);
  if ((await pilot.engage()) === 'gliding') {
    sealedHomeStrikes = 0;
    return true;
  }
  if (pilot.headroom(4) < 4) {
    sealedHomeStrikes += 1;
    if (homeLooksSealed()) {
      log.error(
        'HOME IS ROOFED OVER — /home lands under a ceiling with no room to take off. The pass ' +
          'will re-home the account on open ground beside the supply chest as soon as it can.',
      );
    }
  }
  return false;
}

function inReach(bot: Bot, position: Vec3, reach: number): boolean {
  const eye = bot.entity.position.offset(0, 1.62, 0);
  return eye.distanceTo(position.offset(0.5, 0.5, 0.5)) <= reach - 0.5;
}

/** A place to hover from which the cell is in reach — the hopper pass's spot picker, unchanged. */
function hoverSpotsFor(pilot: HoverPilot, target: Vec3, reach: number, howMany = SPOT_CANDIDATES): Vec3[] {
  const centre = target.offset(0.5, 0.5, 0.5);
  const budget = reach - 0.7;
  const here = pilot.stationPosition();
  if (here === null) return [];

  const scored: { feet: Vec3; score: number }[] = [];

  for (let dy = -4; dy <= 4; dy += 1) {
    for (let dx = -5; dx <= 5; dx += 1) {
      for (let dz = -5; dz <= 5; dz += 1) {
        const cellAt = target.offset(dx, dy, dz);
        if (cellAt.equals(target) || cellAt.offset(0, 1, 0).equals(target)) continue;
        const feet = new Vec3(cellAt.x + 0.5, cellAt.y, cellAt.z + 0.5);
        const distance = feet.offset(0, 1.62, 0).distanceTo(centre);
        if (distance > budget) continue;
        if (!pilot.bodyFits(feet)) continue;
        const cramped = pilot.hasElbowRoom(feet) ? 0 : CRAMPED_PENALTY;
        scored.push({ feet, score: distance + cramped + feet.distanceTo(here) * 0.001 });
      }
    }
  }

  scored.sort((a, b) => a.score - b.score);
  return pickDiverse(scored.map((entry) => entry.feet), howMany, SPOT_SEPARATION).map(
    (point) => new Vec3(point.x, point.y, point.z),
  );
}

async function breakAt(bot: Bot, position: Vec3, log: Logger): Promise<boolean> {
  const block = bot.blockAt(position);
  if (!block || block.boundingBox === 'empty') return true;
  try {
    bot.setControlState('sneak', false);
    await bot.dig(block, true);
    return true;
  } catch (error) {
    log.debug(`could not break ${block.name}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/**
 * Place one block. No facing, no pairing — the air-place packet addressed at the cell, on the
 * vertical face that can never force-pair with the chest banks a deck cell sits directly above.
 */
async function placeBlock(bot: Bot, cell: PlannedBlock, item: string, log: Logger): Promise<boolean> {
  const held = bot.inventory.items().find((i) => i.name === item);
  if (!held) return false;

  try {
    if (bot.heldItem?.name !== item) await bot.equip(held, 'hand');
    // Sneak, so a click that lands on a real container places against it instead of opening it.
    bot.setControlState('sneak', false);
    await bot.waitForTicks(1);
    bot.setControlState('sneak', true);
    await bot.waitForTicks(2);

    /**
     * AN ORIENTED BLOCK IS AIMED, AND THE AIM HAS TO LAND BEFORE THE PACKET.
     *
     * Vanilla reads a ladder's facing off the bot's GAZE (getNearestLookingDirections), not off the
     * clicked face — the opposite of a hopper, which is where this function's shape came from. So
     * the bot has to be looking the right way when the server processes the placement.
     *
     * The first version of this called `bot.lookAt(..., true)` and wrote the packet immediately
     * after. That cannot work, and the reason is worth stating because it is invisible: mineflayer's
     * `force: true` branch WRITES NO PACKET (lib/plugins/physics.js) — it assigns yaw locally and
     * returns. Rotation only reaches the wire on the next physics tick, via updatePosition(). Since
     * lookAt resolves on a microtask, block_place went out first and the server placed the ladder
     * against whatever rotation it still believed we had — which is the direction the pathfinder
     * happened to leave the bot facing.
     *
     * Harmless on 64 of the 80 ladders, because a bare shaft cell has exactly one solid neighbour
     * and vanilla tries all four horizontals until one can survive. Decisive on the 16 at deck
     * levels, where the step-off pads make three facings survivable — and those are the only cells a
     * bot ever dismounts at. It is also self-concealing: the confirm loop below checks the block NAME
     * only, so a backwards ladder counts as placed.
     *
     * placement.ts:219 has solved this since the chests: look with an explicit yaw, then wait
     * ROTATION_SETTLE_TICKS so the tick actually carries it. Same fix, same reason.
     */
    const facing = cell.properties?.['facing'] as Facing | undefined;
    if (facing !== undefined && isHorizontal(facing)) {
      /**
       * A LADDER CANNOT BE AIR PLACED. Operator, 2026-08-13: "you cant air place ladders, so it needs
       * quartz first" — and the previous attempt is the proof: the bot drew 256 ladders, addressed
       * the packet at each empty cell, and placed nothing.
       *
       * Air placement works by addressing a cell that is AIR: vanilla sees a replaceable target and
       * puts the block there (see src/airplace.ts). That is fine for quartz, which needs nothing to
       * hold it. A ladder is the opposite — `canSurvive` demands a solid face behind it, and the
       * whole point of the air-place route is that there is nothing there to click. So the placement
       * is refused, silently, exactly as it was.
       *
       * So do it the way a player does: click the SUPPORT block's face. The support is the quartz
       * column behind the ladder — one cell along `opposite(facing)`, because facing names the side
       * the climber stands on. Clicking its `facing`-side face puts the ladder in our cell.
       *
       * The yaw still matters and still has to settle first: vanilla reads the ladder's facing off
       * the gaze, not off the clicked face (see below), and `forceLook: 'ignore'` stops mineflayer
       * aiming at the clicked face and clobbering it — the same guard placement.ts uses for chests.
       */
      await bot.look(yawLookingAt(OPPOSITE[facing] as Horizontal), PITCH_LEVEL, true);
      await bot.waitForTicks(ROTATION_SETTLE_TICKS);

      const supportPos = cell.position.plus(vectorFor(OPPOSITE[facing]));
      const support = bot.blockAt(supportPos);
      if (!support || support.boundingBox !== 'block') {
        recordBlocker(bot, cell, 'no-support', {
          detail: support
            ? `the block behind it is ${support.name} (${support.boundingBox}), which cannot hold a ${item}`
            : 'the chunk behind it is not loaded, so the support could not be read',
          supportAt: `${supportPos.x} ${supportPos.y} ${supportPos.z}`,
        });
        log.debug(`${cell.label}: nothing solid behind it to hang a ${item} on`);
        return false;
      }
      await bot._placeBlockWithOptions(support, vectorFor(facing), {
        forceLook: 'ignore',
        swingArm: 'right',
      });
    } else {
      await bot.lookAt(cell.position.offset(0.5, 0.5, 0.5), true);
      bot.swingArm('right');
      bot._client.write('block_place', airPlaceFields(cell.position, SINGLE_SAFE_FACE));
    }
  } catch (error) {
    log.debug(`${cell.label}: placing failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }

  for (let waited = 0; waited < CONFIRM_TICKS; waited += 1) {
    if (bot.blockAt(cell.position)?.name === item) return true;
    await bot.waitForTicks(1);
  }
  return false;
}
