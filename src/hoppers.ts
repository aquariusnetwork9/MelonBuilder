/**
 * The hopper pass: 15,044 hoppers, one block each, no pairing.
 *
 * Geometrically this is the simplest thing in the build and it was expected to be one of the hardest,
 * because a hopper faces the block you click — which reads like "the target has to exist first", and
 * would have forced this pass to interleave with the chest pass bank by bank. It does not. FACING is
 * a blockstate decided at placement time from the clicked face, and a hopper pointing at empty air is
 * legal; it simply starts pushing when a container turns up. See plan/hoppers.ts.
 *
 * That, plus air placement, means every hopper in the build can go in independently, in any order,
 * with no neighbour and no target. So this pass is a flat list and a loop.
 *
 * It shares the chest pass's hard-won machinery rather than reimplementing it: the same hover pilot,
 * the same supplier, the same gear, the same ordering, the same stuck-recovery. What it does NOT
 * share is the step machine, because there is nothing to negotiate — a hopper is right or it is not.
 */
import type { Bot } from 'mineflayer';
import pathfinderPackage from 'mineflayer-pathfinder';
import type { Block } from 'prismarine-block';
import { Vec3 } from 'vec3';

import { airPlaceFields } from './airplace.js';
import { parseLayerBand } from './chests.js';
import { loadConfig } from './config.js';
import { connectionForAccount, rosterPath } from './fleet/connection.js';
import { isValidUsername, renderCommand } from './fleet/bootstrap.js';
import { rehome, takeoffLadder } from './fleet/rehome.js';
import { loadRoster } from './fleet/roster.js';
import { HoverPilot } from './flight/hover.js';
import { pickDiverse } from './flight/hovergeometry.js';
import { ensureGear, gearNeeded, hasAnywhere, hasUsableElytra, newGearState } from './gear.js';
import { Logger, local, progress } from './logger.js';
import { describe, loadBuildFile, toWorld, type BuildPlacement } from './plan/buildfile.js';
import {
  faceForHopperFacing,
  isHopperFacing,
  type HopperFacing,
} from './plan/hoppers.js';
import { localIndex, readLitematic, type Region } from './plan/litematic.js';
import { watchDamage, watchStall, watchStranded, watchWater } from './damage.js';
import { watchForTeleportRequests } from './operatortp.js';
import { resolvePalette } from './plan/palette.js';
import { connectWithRetry, type Session } from './session.js';
import { Supplier } from './supply.js';
import { shardOf } from './shard.js';
import { reachSite, settleChunks } from './survey.js';
import { applyTravelRules, horizontalDistance, isPositionLoaded, pruneDistantChunks, walkTowardUntilLoaded } from './world.js';

const { Movements, goals } = pathfinderPackage;
const { GoalNear } = goals;

const HOPPER = 'hopper';
const MODULE = 16;
const LOW_HEALTH = 12;
const HOPPER_LOW_WATER = 64;
/** Beyond this a target is a TRAVEL problem, walked in hops. Matches the block and chest passes. */
const HOPPER_WALK_RANGE = Number(process.env['HOPPER_WALK_RANGE'] ?? 48);
/** TWELVE STACKS, operator's instruction — the rest of the bag stays free for gear and strays. */
/** Twenty-one stacks — a hoppers-only pass shares the bag with nothing. See CHEST_TARGET. */
const HOPPER_TARGET = 64 * Number(process.env['HOPPER_BAG_STACKS'] ?? 21);
const ELYTRA_SPARES = 1;
/** How long to wait for an air-placed hopper to appear. Covers a proxied round trip. */
const CONFIRM_TICKS = 12;
/** How much worse a hover spot touching blocks is treated as being, in blocks of reach. */
const CRAMPED_PENALTY = 0.5;
/** How many alternative hover spots to try before calling a target unreachable — the other faces. */
const SPOT_CANDIDATES = 6;
/** Minimum spread between candidate spots, so retries genuinely try different approaches. */
const SPOT_SEPARATION = 2.5;

interface PlannedHopper {
  readonly position: Vec3;
  readonly facing: HopperFacing;
  readonly label: string;
  readonly layer: number;
  readonly moduleX: number;
  readonly moduleZ: number;
  readonly localX: number;
  readonly localZ: number;
}

function propertyOf(block: Block, name: string): string | null {
  try {
    const props = block.getProperties() as Record<string, unknown>;
    const value = props[name];
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

/** Every hopper the schematic asks for, in world coordinates. */
function planRegion(placement: BuildPlacement, region: Region, log: Logger): PlannedHopper[] {
  const resolved = resolvePalette(region.palette);
  const planned: PlannedHopper[] = [];
  let badFacing = 0;

  for (let y = 0; y < region.size.y; y += 1) {
    for (let z = 0; z < region.size.z; z += 1) {
      for (let x = 0; x < region.size.x; x += 1) {
        const index = region.indices[localIndex(region.size, x, y, z)] as number;
        if (resolved.entries[index]?.blockName !== HOPPER) continue;
        const facing = region.palette[index]?.properties?.['facing'] ?? 'down';
        if (!isHopperFacing(facing)) {
          badFacing += 1;
          continue;
        }
        const world = toWorld(placement, region.min, x, y, z);
        planned.push({
          position: new Vec3(world.x, world.y, world.z),
          facing,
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

  if (badFacing > 0) {
    log.error(`${badFacing} hopper(s) in the SCHEMATIC have a facing that cannot exist — they are skipped`);
  }
  return planned;
}

type Seen =
  | { kind: 'correct' }
  | { kind: 'missing' }
  | { kind: 'wrong'; what: string }
  | { kind: 'unloaded' };

function observe(bot: Bot, planned: PlannedHopper): Seen {
  const block = bot.blockAt(planned.position);
  if (!block) return { kind: 'unloaded' };
  if (block.name === HOPPER) {
    const facing = propertyOf(block, 'facing');
    return facing === planned.facing ? { kind: 'correct' } : { kind: 'wrong', what: `hopper facing ${facing ?? '?'}` };
  }
  // Anything a placement would overwrite counts as missing rather than as an obstruction.
  if (block.boundingBox === 'empty') return { kind: 'missing' };
  return { kind: 'wrong', what: block.name };
}

export async function runHopperPass(username?: string): Promise<number> {
  const config = loadConfig();
  const log = new Logger('hoppers', config.logLevel);

  const dry = process.env['HOPPER_DRY'] === '1';
  const limit = Number(process.env['HOPPER_LIMIT'] ?? 0) || Infinity;
  const flying = process.env['HOPPER_FLY'] !== '0';

  const placement = loadBuildFile(process.env['STASH_BUILD_FILE'] ?? './sites/build.json');
  log.info(describe(placement));
  log.info(dry ? 'DRY RUN — nothing will be placed' : 'ARMED — this run places blocks');

  const schematic = await readLitematic(placement.schematicPath);
  const planned: PlannedHopper[] = [];
  for (const region of schematic.regions) {
    planned.push(...planRegion(placement, region, log));
  }
  log.info(`the schematic asks for ${planned.length} hopper(s)`);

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
  /**
   * The roof height comes from the schematic: anchor plus the tallest region, plus clearance for
   * the body. It enables the climb-cross-drop route that makes any-distance transits cheap.
   */
  const buildTop = placement.anchor.y + Math.max(...schematic.regions.map((r) => r.size.y)) + 3;
  const pilot = new HoverPilot(bot, log.child('pilot'), { cruiseY: buildTop });

  // Accept teleports from the operator and the rest of the fleet — the chest pass has done this
  // for the operator all along; fleet names joined when bot-to-bot rescue became the plan.
  const operatorIgn = (process.env['OPERATOR_IGN'] ?? '').trim();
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
  const tpWatch = watchForTeleportRequests(bot, tpAllowed, log);
  log.info(`accepting teleport requests from ${tpAllowed.join(', ')}`);
  // One line per hit, naming the likely source — the bleed-outs were invisible without it.
  const damageWatch = watchDamage(bot, log.child('damage'));
  // Event-side water rescue: the main loop can hang mid-await while the bot drowns, and every
  // in-loop watchdog hangs with it. This one keeps running.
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
    log.info(`[heap] after chunk settle: ${Math.round(process.memoryUsage().heapUsed / 1e6)}MB`);

    /* ---- classify ------------------------------------------------------------------------- */
    /**
     * DO NOT CLASSIFY A SITE THAT HAS NOT ARRIVED — the same gate the block pass needed.
     *
     * This pass drops unloaded hoppers from the work list, so a bot that looks before the world has
     * loaded concludes there is NOTHING TO DO and exits successfully. bot_7 did exactly that
     * on 2026-08-12: "not loaded: 40656", zero work, exit 0, sleep, log back in — TWENTY-ONE times.
     * Nothing was wrong with the site or the bot; it simply kept asking too early, and each answer
     * cost a login. Reconnect churn is what trips 6b6t's verification gate, so an idle bot spinning
     * like this is worse than a stopped one.
     */
    const loadedFraction = (): number => {
      let seenLoaded = 0;
      for (const hopper of planned) if (observe(bot, hopper).kind !== 'unloaded') seenLoaded += 1;
      return seenLoaded / Math.max(1, planned.length);
    };
    const wantLoaded = Number(process.env['HOPPER_MIN_LOADED'] ?? 0.5);
    for (let wait = 1; wait <= 8 && loadedFraction() < wantLoaded; wait += 1) {
      log.info(`only ${Math.round(loadedFraction() * 100)}% of the site has arrived — waiting for chunks (${wait} of 8)`);
      await settleChunks(bot, log, 5_000);
    }

    const work: PlannedHopper[] = [];
    const tally = { correct: 0, missing: 0, wrong: 0, unloaded: 0 };
    for (const hopper of planned) {
      const seen = observe(bot, hopper);
      tally[seen.kind === 'correct' ? 'correct' : seen.kind === 'missing' ? 'missing' : seen.kind === 'wrong' ? 'wrong' : 'unloaded'] += 1;
      if (seen.kind === 'missing' || seen.kind === 'wrong') work.push(hopper);
    }
    log.info(`  already correct: ${tally.correct}`);
    log.info(`  missing:         ${tally.missing}`);
    log.info(`  wrong block:     ${tally.wrong} (broken and replaced)`);
    log.info(`  not loaded:      ${tally.unloaded} (out of render distance — not in this run's work)`);
    /**
     * A pass that can see NOTHING has not finished the site, it has failed to look at it. Exiting 0
     * tells the loop "success, go again in 30 seconds", which is how one bot turned a bad reading
     * into twenty-one logins. Exit 5 instead: same retry, but the loop's slower cadence, and the
     * log says which of the two actually happened.
     */
    if (tally.unloaded === planned.length && planned.length > 0) {
      log.error('the whole site read as unloaded — the bot cannot see the build, recycling rather than reporting it done');
      return 5;
    }

    /**
     * The classification needed the whole site in memory; the work loop only needs the local ring.
     * On this site a column is fat — every placed chest is a block entity — and holding all of them
     * as a BASELINE is what let one pass OOM before the periodic prune first fired at index 25.
     */
    const shed = pruneDistantChunks(bot, config.connection.chunkKeepRadius);
    if (shed > 0) log.info(`released ${shed} distant chunk column(s) held for classification`);
    log.info(`[heap] after classification+prune: ${Math.round(process.memoryUsage().heapUsed / 1e6)}MB`);

    /**
     * SAME ORDER AS THE CHESTS, and for the same reason. One module at a time, one bank at a time,
     * rows before layers — so a bot works a compact volume instead of criss-crossing the site, and
     * so the flight legs between consecutive targets are a couple of blocks rather than sixty.
     */
    /**
     * ORBIT THE TOWER — the operator's model, and the right one for a flying bot.
     *
     * Flying: one module at a time, one LAYER at a time, snaking around the cells of that layer,
     * then up one. Consecutive targets are horizontally adjacent (or a one-block climb at a layer
     * boundary), so nearly every flight leg is a hop along an open face instead of a descent from
     * the top of one bank to the bottom of the next — which is where the blocked routes and the
     * rubber-bands came from. The snake (x ascending on even rows, descending on odd) is what makes
     * the end of one row adjacent to the start of the next; a plain sort teleports the bot back to
     * x=0 on every row.
     *
     * Walking: the old order — bank before layer, rows before layers — because a walker stands on
     * what it just built and cannot cross the aisle at height. That constraint is real for walkers
     * and pure cost for flyers, so the ordering follows the locomotion.
     */
    work.sort((a, b) =>
      a.moduleX - b.moduleX ||
      a.moduleZ - b.moduleZ ||
      (flying
        ? a.layer - b.layer ||
          a.localZ - b.localZ ||
          (a.localZ % 2 === 0 ? a.localX - b.localX : b.localX - a.localX)
        : a.localZ - b.localZ ||
          a.layer - b.layer ||
          a.localX - b.localX));

    /* ---- layer band ------------------------------------------------------------------------ */
    /**
     * HOPPER_LAYERS="0-4" — the same bottom-up gate the chest pass has, and for the same reason.
     *
     * Hoppers are interior: once the chest courses above them go in, the ones left behind are
     * sealed and no movement mode reaches them. That is exactly how the 19k site ended with 1,264
     * hoppers that placed ZERO in both flying and walking, and Egypt is four times the size. So the
     * hoppers for a band want doing while that band is still open to the sky — which means being
     * able to say which band, and until now this pass could only ever attempt all 40,656 at once.
     */
    const hopperBand = parseLayerBand(process.env['HOPPER_LAYERS']);
    if (hopperBand !== null) {
      const before = work.length;
      for (let i = work.length - 1; i >= 0; i -= 1) {
        const layer = work[i]?.layer ?? 0;
        if (layer < hopperBand.min || layer > hopperBand.max) work.splice(i, 1);
      }
      log.info(`HOPPER_LAYERS=${hopperBand.min}-${hopperBand.max} — ${work.length} of ${before} hopper(s)`);
    }

    /* ---- shard --------------------------------------------------------------------------- */
    const shardSpec = process.env['HOPPER_SHARD'];
    let mine = work;
    if (shardSpec) {
      const [i, n] = shardSpec.split('/').map(Number);
      if (i && n && i >= 1 && i <= n) {
        /**
         * SHARD THE WORK, NOT THE MAP — and hoppers, unlike chests, are allowed to.
         *
         * The chest pass MUST band by module column: force-pairing a double chest needs the partner
         * cell to still be a single at the moment of the click, so two bots on adjacent pairs
         * corrupt each other. None of that applies here. This file's own header says it: "every
         * hopper in the build can go in independently, in any order, with no neighbour and no
         * target." There is nothing for two bots to race over.
         *
         * Banding by column anyway inherited the chest pass's starvation for no benefit. Late in a
         * band the surviving work concentrates into a few columns, so the split hands one bot
         * everything and another almost nothing: bot_6 drew **3 of 2,193 hoppers** on
         * 2026-08-12 and spent its passes logging in and out. An even slice of the sorted list gives
         * every bot the same share of whatever is actually left, and the sort is spatially coherent
         * (it snakes along each row), so each bot still works a contiguous run rather than commuting.
         */
        /**
         * `Math.ceil` here starved the tail. 8 hoppers across 7 bots gave [2,2,2,2,0,0,0]: four bots
         * did all of it and three logged in, drew nothing and logged out. It bites hardest at the end
         * of a layer, when the work is nearly finished and the fleet should be converging on it.
         * chests.ts had already been fixed for exactly this; the fix now lives in one place so the
         * three drivers cannot drift apart again.
         */
        mine = shardOf(work, i, n);
        const columns = new Set(mine.map((h) => h.moduleX)).size;
        log.info(`HOPPER_SHARD=${shardSpec} — ${mine.length} of ${work.length} hopper(s), spanning ${columns} module column(s)`);
      }
    }

    if (dry || mine.length === 0) {
      log.info(`${mine.length} hopper(s) outstanding for this bot`);
      return 0;
    }

    /* ---- gear up ------------------------------------------------------------------------- */
    const supplyChestPos =
      placement.supplyChest === null
        ? null
        : new Vec3(placement.supplyChest.x, placement.supplyChest.y, placement.supplyChest.z);
    const supplier =
      supplyChestPos === null
        ? null
        : new Supplier(bot, config.build, log.child('supply'), supplyChestPos);
    /**
     * A hopper pass carries hoppers AND the chests it breaks off mis-pairs, so "surplus" must not
     * mean "anything that is not the item I am fetching right now". That definition had the block
     * pass depositing its lanterns to collect quartz and its quartz to collect lanterns on every
     * single trip, and then failing the restock outright once the chest had no free slot to take
     * them back — cells skipped for want of a material the bot was holding a minute earlier.
     */
    supplier?.protect(['hopper', 'chest']);
    const gearChestPos =
      placement.gearChest === null
        ? supplyChestPos
        : new Vec3(placement.gearChest.x, placement.gearChest.y, placement.gearChest.z);
    const gearSupplier =
      placement.gearChest === null
        ? supplier
        : new Supplier(bot, config.build, log.child('gear'), gearChestPos as Vec3,
            // Gear boxes are left standing beside the chest, never broken — see the chest pass.
            true,
            // ...and this chest NEVER receives surplus: it holds the kits, not spare material.
            false);
    const gearState = newGearState();

    // The restock trip flies instead of walking the maze — "stopped 88 blocks from the supply
    // chest" ended a pass as "out of hoppers" beside a full chest. ferryTo lands and disengages,
    // so the supplier's ground-bound machinery runs unchanged after it.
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

    const onGroundFor = async <T>(what: string, action: () => Promise<T>, near?: Vec3): Promise<T> => {
      if (!pilot.isEngaged()) return action();
      /**
       * FLY THERE FIRST, land second. Landing where the bot happens to hover strands it in the
       * maze it was flying over — the supplier then has to re-launch from a sealed aisle floor
       * (usually refused) or walk, and the walk has died at "stopped 87 blocks from the supply
       * chest" more than once. The air the bot already owns is the reliable road; use it before
       * giving it up. ferryTo lands beside the destination and disengages on its own.
       */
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

    /**
     * GET AIRBORNE BEFORE FETCHING ANYTHING.
     *
     * A pass begins wherever the last one stopped, which is regularly inside a chest bank — and the
     * first thing this pass used to do was ask the pathfinder to walk 56 blocks to the supply chest.
     * From a sealed pocket that fails instantly, the bot reports no hoppers available, and the run
     * ends before it starts. Taking off first fixes it twice over: flight is how the bot gets out of
     * the pocket, and the restock afterwards lands somewhere it can actually walk from.
     */
    if (flying) {
      if (await ensureAirborne(bot, pilot, homeName, log)) {
        log.info('flying — hoppers placed from a hover');
        log.info(`[heap] after takeoff: ${Math.round(process.memoryUsage().heapUsed / 1e6)}MB`);
      }
      else log.warn('could not get airborne — placing from the ground where reach allows');
    }

    await onGroundFor('gearing up', () => ensureGear(bot, gearSupplier, log, gearState), gearChestPos ?? undefined);
    // Every slot, worn and held included — see the same check in the chest pass.
    if (flying && gearSupplier !== null && !hasUsableElytra(bot)) {
      await onGroundFor('fetching an elytra', () => gearSupplier.replenish('elytra', ELYTRA_SPARES), gearChestPos ?? undefined);
    }
    if (supplier !== null && supplier.count(HOPPER) < HOPPER_LOW_WATER) {
      const got = await onGroundFor('the first restock', () => supplier.replenish(HOPPER, HOPPER_TARGET), supplyChestPos ?? undefined);
      if (got.have === 0) {
        log.error('no hoppers in the supply chest — nothing to place');
        return 4;
      }
      log.info(`carrying ${got.have} hopper(s)`);
    }

    /* ---- place --------------------------------------------------------------------------- */
    let placed = 0;
    let broken = 0;
    let unreachable = 0;
    let refused = 0;
    let noRouteStreak = 0;
    let recoveries = 0;
    /** No hover spot within reach at all — the target is enclosed. */
    let noSpot = 0;
    /** Spots exist but every one is cramped — interior work, left for a walking pass. */
    let interiorLeft = 0;
    /** Why flights failed, keyed by the pilot's own verdict. */
    const flightFailures: Record<string, number> = {};
    /** In reach on arrival but the placement was refused anyway. */
    let outOfReachAfterArrival = 0;
    let flightRestarts = 0;
    /** CONSECUTIVE failed restart attempts. Successes are free — see the rejection handler. */
    let restartFailures = 0;
    /** Times the server displaced the bot far from the site and /home brought it back. */
    let displacements = 0;
    /** The delhome/sethome dance is a minute-plus of standing still — once per pass is plenty. */
    let rehomedThisPass = false;
    /**
     * WALL-CLOCK WATCHDOG for the silent desync — see the chest pass for the story. A flying bot
     * that neither places, breaks, nor confirms a correct target for this long is wedged, and the
     * cure that has worked every time is a fresh session.
     */
    progressClock.at = Date.now();
    const NO_PROGRESS_MS = 180_000;

    try {
      for (const [index, hopper] of mine.entries()) {
        if (index >= limit) {
          log.warn(`stopping at HOPPER_LIMIT=${limit} with ${mine.length - index} outstanding`);
          break;
        }
        if (died) return 6;
        /**
         * NOT AT THE SITE ANY MORE means the pass is over, whatever the cause. A death fires an
         * event; a server restart that dumps the bot in a lobby and back to world spawn does not —
         * one pass sailed straight past it and tried to walk 22 million blocks to the supply chest.
         * The next pass reconnects and teleports home, which heals every variant of this.
         */
        if (flying && pilot.isEngaged() && Date.now() - progressClock.at > NO_PROGRESS_MS) {
          log.error(
            'no hopper placed, broken, or confirmed in three minutes of flying — the session is ' +
              'wedged (the silent desync); recycling for a fresh reconnect',
          );
          return 8;
        }
        if (bot.entity.position.distanceTo(anchor) > 10_000) {
          /**
           * TRY TO COME BACK BEFORE GIVING UP. After the 2026-08-11 server restart one backend
           * displaced this bot to spawn-distance ~18s after every takeoff, no death, no correction
           * logged — and every reconnect found it "already standing in the build area", so the
           * displacement is a shuffle, not a verdict. A reconnect cycle costs ~90 seconds; /home
           * works from anywhere in the main world and costs ~30. If home does not take hold the
           * pass ends exactly as it used to.
           */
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
          if (flying) await ensureAirborne(bot, pilot, homeName, log);
          continue;
        }
        if (bot.health > 0 && bot.health <= LOW_HEALTH) {
          // Eat before bailing — health regenerates at food >= 18, and the gear chest is full of
          // golden apples. Quitting is for when eating FAILED. See the chest pass.
          await onGroundFor('emergency feeding', () => ensureGear(bot, gearSupplier, log, gearState), gearChestPos ?? undefined);
          if (bot.food >= 18) {
            log.info(`health is ${bot.health.toFixed(0)} but the bot has eaten — staying on to regenerate`);
          } else {
            log.warn(`health is ${bot.health.toFixed(0)} and eating failed — logging out with ${mine.length - index} outstanding`);
            return 7;
          }
        }

        /**
         * A DEAD GLIDE MUST STOP THE LOOP, NOT BE IGNORED BY IT.
         *
         * Without this the pass does not fail, it EVAPORATES: with flight gone every remaining
         * target is instantly out of reach, nothing awaits, and the loop chews through the whole work
         * list in seconds. One run placed 109 hoppers and then wrote off 768 in the three seconds
         * between the elytra dying and the limit being reached — reported as "out of reach", which is
         * true and completely misleading.
         *
         * Landing and re-engaging picks a fresh elytra from the bag, which is the usual cause.
         */
        if (pilot.isPositionRejected()) {
          /**
           * RESTARTS ARE ROUTINE — only FAILURES are budgeted.
           *
           * The old accounting gave a pass six restarts total and every one of them SUCCEEDED
           * instantly, because a "rejection" here is usually the noise of working close to banks,
           * not a server verdict. Passes died at "restart 6 of 6" while placing two hoppers a
           * second — killed by their own bookkeeping. A restart that works costs nothing and proves
           * the server is still happy to have us; only consecutive failures mean flight is truly
           * over. Re-engage from somewhere open: ensureAirborne knows the escapes (headroom check,
           * then /home, which works from anywhere).
           */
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
                  `${mine.length - index} hopper(s) outstanding rather than reporting them all unreachable`,
              );
              return 8;
            }
            log.warn(`could not get airborne (failure ${restartFailures} of 3) — will retry`);
          }
        }

        /**
         * PRUNE THE CHUNKS FLIGHT DRAGS IN — mineflayer #1123, and world.ts has carried the warning
         * since the elytra-travel days: a bot that flies never unloads what it leaves behind. On
         * this site the leak is unusually fat, because every column is packed with chest block
         * entities. The first pass with real cross-site flying (via-sky + approach legs) filled a
         * 4GB heap in three and a half minutes; the stationary passes before it survived only
         * because they stayed put.
         */
        if (index % 25 === 0) {
          const pruned = pruneDistantChunks(bot, config.connection.chunkKeepRadius);
          if (pruned > 0) log.debug(`pruned ${pruned} distant chunk column(s)`);
        }

        if (index % 25 === 0 && gearNeeded(bot)) {
          await onGroundFor('re-gearing', () => ensureGear(bot, gearSupplier, log, gearState), gearChestPos ?? undefined);
        }

        /**
         * A KNOWN-ROOFED HOME IS THE CUE TO FIX IT, not merely to stop teleporting. Move the
         * account's home to the shared open-sky spot beside the supply chest — one trip, one
         * delhome/sethome, and every later escape works again. Once per pass; the next pass
         * verifies the result simply by using it. Deliberately NOT gated on flight: the bot most
         * in need of this is standing sealed under the ceiling at its own home, where takeoff is
         * impossible by definition — rehome() walks when it cannot fly.
         */
        if (flying && homeLooksSealed() && !rehomedThisPass && supplyChestPos !== null) {
          rehomedThisPass = true;
          log.info('home is known roofed — moving it to the shared spot by the supply chest, flying or not');
          if (await rehome(bot, pilot, homeName, supplyChestPos, log)) forgiveSealedHome();
          await ensureAirborne(bot, pilot, homeName, log);
        }

        // Walking is a state, not a sentence — replace a spent elytra and retry flight. See chests.
        // With home proven roofed the attempts thin out to every 25th target: the launch-pad walk
        // can still restore flight, but each try costs ~30s and mostly fails deep in the towers.
        if (flying && index % 5 === 0 && !pilot.isEngaged() && restartFailures < 3
            && (!homeLooksSealed() || index % 25 === 0)) {
          if (gearSupplier !== null && !hasUsableElytra(bot)) {
            /**
             * TOSS THE SPENT ONE FIRST. It is worth nothing, it occupies the slot the replacement
             * needs, and a full bag is how a gear fetch ends with a kit box broken on the ground
             * that never came back — which happened twice in one pass and cost the boxes.
             */
            const spent = bot.inventory.items().find((item) => item.name === 'elytra');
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
        if (supplier !== null && supplier.count(HOPPER) < HOPPER_LOW_WATER) {
          const got = await onGroundFor('restocking', () => supplier.replenish(HOPPER, HOPPER_TARGET), supplyChestPos ?? undefined);
          if (got.have === 0) {
            log.error('out of hoppers and the supply chest has no more — stopping');
            return 4;
          }
          // Only a trip that actually GAINED hoppers resets the wedge clock. A failed trip that
          // merely left the bot holding its old stock must run the clock down — otherwise
          // approach-fail churn (recall → stopped 108 blocks short → retry) reads as progress
          // forever and no watchdog ever fires.
          if (got.gained > 0) progressClock.at = Date.now();
        }

        /**
         * Heap telemetry while the OOM hunt is on: the growth curve against the target index is the
         * diagnosis. Cheap enough to leave in — one line per five targets.
         */
        if (index % 5 === 0) {
          const heap = Math.round(process.memoryUsage().heapUsed / 1e6);
          log.info(`[heap] target #${index}: ${heap}MB`);
        }

        /**
         * FAR TARGETS FIRST NEED A WORLD TO BE ROUTED THROUGH. An unloaded chunk reads as solid
         * everywhere in routing — the only safe reading — so a target beyond render distance is
         * unreachable by construction: every spot beside it and every route to it, including the one
         * over the roof, reads as stone. One pass scored 0 of 400 on exactly this, with two server
         * corrections in total: the flying was perfect and the world was absent. Approach hops
         * toward it through loaded sky until the chunk arrives.
         */
        if (pilot.isEngaged() && bot.blockAt(hopper.position) === null) {
          const came = await pilot.approach(hopper.position);
          // The approach just dragged a corridor of columns in — shed the ones behind us.
          pruneDistantChunks(bot, config.connection.chunkKeepRadius);
          if (came !== 'loaded') {
            flightFailures[`approach-${came}`] = (flightFailures[`approach-${came}`] ?? 0) + 1;
            unreachable += 1;
            continue;
          }
        }

        // Get within reach: fly to a spot beside it, or work from where we stand.
        if (!inReach(bot, hopper.position, config.build.placementReach) && pilot.isEngaged()) {
          const spots = hoverSpotsFor(pilot, hopper.position, config.build.placementReach);
          if (spots.length === 0) {
            /**
             * Counted apart from the routing failures. The chest pass spent five live passes
             * reporting "nowhere to hover" when in fact a spot existed every time and the ROUTE was
             * the problem — one counter serving two opposite failures. Not repeating that here.
             */
            noSpot += 1;
            unreachable += 1;
            continue;
          }
          /**
           * ONLY FLY TO SPOTS WITH ELBOW ROOM. Cramped spots — the body touching blocks — are
           * exactly where hovers wedge, glides die, and the operator watches a bot sit motionless
           * inside a tower. A target whose every spot is cramped is interior work: walking's job.
           * This is the discriminator that works UNDER A ROOF — the first attempt filtered on
           * "open sky above" and would have written off the whole top band of a site whose
           * ceiling the operator had already hand-placed.
           */
          const roomy = spots.filter((s) => pilot.hasElbowRoom(s));
          if (roomy.length === 0) {
            interiorLeft += 1;
            unreachable += 1;
            continue;
          }

          /**
           * ONE FLIGHT REQUEST, EVERY FACE ACCEPTABLE. A cell in a two-deep bank is workable from
           * more than one side, and which side is reachable depends on where the bot is — so the
           * pilot floods once and takes whichever candidate the air connects to. (The per-face retry
           * loop this replaces ran the expensive failed search once PER face, six times over, and
           * the allocation rate of that OOM-killed a pass at 4GB.)
           *
           * Rubber-bands get patience, not just retries. A correction is a small displacement — the
           * server putting the bot back a step — so two things are true after one: the bot is often
           * STILL WITHIN REACH of the target (in which case no flight is needed at all), and an
           * instant re-fly contests the same cells the server just objected to, which is how one
           * correction becomes five. So: settle a moment, check reach, then re-route from wherever
           * the bot actually is. This class was the whole residual once routing was fixed — 25 of
           * 27 failures in one pass.
           */
          let flight = await pilot.flyToAny(roomy);
          for (let retry = 0; retry < 3 && flight.kind === 'rubber-banded'; retry += 1) {
            await new Promise((resolve) => setTimeout(resolve, 600));
            if (inReach(bot, hopper.position, config.build.placementReach)) break;
            flight = await pilot.flyToAny(roomy);
          }
          const arrived =
            flight.kind === 'arrived' || inReach(bot, hopper.position, config.build.placementReach);

          if (!arrived) {
            flightFailures[flight.kind] = (flightFailures[flight.kind] ?? 0) + 1;
            if (flight.kind === 'blocked') {
              noRouteStreak += 1;
              // Same self-healing as the chest pass: a long run of unreachable targets is a fact
              // about where the bot is, not about the build.
              if (noRouteStreak >= 20 && recoveries < 2) {
                recoveries += 1;
                noRouteStreak = 0;
                log.warn('20 unreachable in a row — going home and taking off again');
                await pilot.land();
                pilot.disengage();
                bot.chat(renderCommand({ kind: 'home', name: homeName }));
                await new Promise((r) => setTimeout(r, 25_000));
                await pilot.engage();
              }
            }
            unreachable += 1;
            continue;
          }
          noRouteStreak = 0;
        }
        /**
         * CROSS THE SITE IN HOPS FIRST — the same legs the block and chest passes were given.
         *
         * "38 interior targets, zero movement, exit in seconds" below is the walker failing for
         * want of TRAVEL, not for want of a walk: A* cannot solve a few hundred blocks in a
         * four-second budget, so a grounded bot never left the spot it started from. Hopping there
         * 32 blocks at a time, re-planning inside loaded world each time, is what made a walking
         * bot outbuild every flying one on this site (500 of 601 chest pairs in ~15 minutes, while
         * the flyers moved nothing) — and the hopper pass is the last driver still without it.
         */
        /**
         * ONLY WHEN THE CHUNK IS MISSING. THIS IS THE WALKWAY-PATHING BUG.
         *
         * Hops aim at a waypoint 32 blocks along the straight line to the target, AT THE BOT'S OWN Y.
         * Across an open quartz floor that point is always standable, which is what makes this work.
         * On a walkway network it is usually THIN AIR between two catwalks, so A* correctly reports
         * no route, the hop closes no ground, and the whole trip is abandoned — "stopped closing
         * ground after 1 hop(s)", 5 times in 4 targets on the 2026-08-13 section test.
         *
         * The block driver already gates on this and placed 2,950 walkway blocks at a 100% hit rate,
         * walking, on the same site and the same night this pass could not cross it. Same world, same
         * catwalks, one missing condition. When the chunk IS loaded there is nothing to go and fetch,
         * so fall through to the real pathfinder walk below, which routes along the walkway properly.
         */
        if (
          !inReach(bot, hopper.position, config.build.placementReach) &&
          !pilot.isEngaged() &&
          horizontalDistance(bot.entity.position, hopper.position) > HOPPER_WALK_RANGE &&
          !isPositionLoaded(bot, hopper.position)
        ) {
          await walkTowardUntilLoaded(bot, hopper.position, log, {
            hops: 12,
            hopBlocks: 32,
            stopWithin: HOPPER_WALK_RANGE,
          });
        }
        if (!inReach(bot, hopper.position, config.build.placementReach) && !pilot.isEngaged()) {
          /**
           * A WALKER CLOSES THE GAP ON FOOT — everything above this line only serves the pilot,
           * and the first HOPPER_FLY=0 pass proved it: 38 interior targets, zero movement, exit in
           * seconds. Same rules as the chest walker: no digging, no parkour, no sprint-jumping
           * over the aisle shafts, and a hard deadline because an unreachable goal never resolves.
           */
          try {
            const movements = new Movements(bot);
            applyTravelRules(movements);
            bot.pathfinder.setMovements(movements);
            bot.pathfinder.thinkTimeout = 4_000;
            await Promise.race([
              bot.pathfinder.goto(
                new GoalNear(hopper.position.x, hopper.position.y, hopper.position.z,
                  Math.max(1.5, config.build.placementReach - 1.5)),
              ),
              new Promise((_, reject) => setTimeout(() => reject(new Error('the walk timed out')), 30_000)),
            ]);
          } catch {
            /* judged by reach below, not by the promise */
          }
          bot.pathfinder.setGoal(null);
        }
        if (!inReach(bot, hopper.position, config.build.placementReach)) {
          outOfReachAfterArrival += 1;
          unreachable += 1;
          continue;
        }

        const seen = observe(bot, hopper);
        if (seen.kind === 'correct') {
          progressClock.at = Date.now();
          continue;
        }
        if (seen.kind === 'wrong') {
          if (await breakAt(bot, hopper.position, log)) { broken += 1; progressClock.at = Date.now(); }
          else { unreachable += 1; continue; }
        }

        if (await placeHopper(bot, hopper, log)) { placed += 1; progressClock.at = Date.now(); }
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

    log.info('--- hopper pass ---');
    log.info(`  hoppers placed:  ${placed}`);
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
    log.fail('hopper pass failed', error);
    return 1;
  } finally {
    stallWatch.dispose();
    waterWatch.dispose();
    strandedWatch?.dispose();
    damageWatch.dispose();
    tpWatch.dispose();
    session.stop('hopper pass complete');
  }
}

/**
 * Take off, going home first if the bot is sealed in.
 *
 * A takeoff needs air above the bot to be airborne in, and a bot that logged back in inside a chest
 * bank has none — the deploy arrives while the server still has it on the floor and is refused. The
 * home spot is known to be open, and the teleport is the one move that works from anywhere, so it is
 * the reliable escape from a pocket with no walkable way out.
 */
/**
 * Strikes against the home spot itself: incremented when a /home escape landed under a ceiling.
 * Module state is per-pass BY DESIGN — every loop pass is a fresh node process, so a roof the
 * operator has since cleared gets rediscovered on the very next pass.
 */
let sealedHomeStrikes = 0;

/** The pass has proven /home lands somewhere unlaunchable — stop paying 35s to re-prove it. */
function homeLooksSealed(): boolean {
  return sealedHomeStrikes >= 2;
}

/** Called after a successful re-home: the old evidence is about a spot that no longer exists. */
function forgiveSealedHome(): void {
  sealedHomeStrikes = 0;
}

async function ensureAirborne(bot: Bot, pilot: HoverPilot, homeName: string, log: Logger): Promise<boolean> {
  /**
   * WALK BEFORE TELEPORTING. The chest pass has had this escape for a night already: a bot capped
   * by the build usually has an open aisle within a few blocks, and a 10-second walk beats a
   * 25-second teleport warmup — especially now that the teleport's destination can itself be
   * roofed over. takeoffLadder = engage, then launch-pad walk, then engage again.
   */
  if (await takeoffLadder(bot, pilot, log)) return true;

  /**
   * WATER IS A TAKEOFF TRAP with open sky above it. Vanilla refuses to START fall-flying in water,
   * so every engage fails — and the headroom check sees clear sky and concludes a teleport would not
   * help, leaving the bot swimming forever. It cannot walk out (pathfinder flounders) and the next
   * pass does not teleport either, because it is still "at the site". The only reliable exit is
   * /home. This is exactly how bot_4 got stuck mid-campaign.
   */
  const feet = bot.blockAt(bot.entity.position);
  const inWater = feet?.name === 'water' || (bot.entity as { isInWater?: boolean }).isInWater === true;
  if (!inWater && pilot.headroom(4) >= 4) return false; // Room to jump, so a teleport is not the problem.

  /**
   * THE HOME SPOT CAN BE ROOFED OVER — by the build itself. One night the chest pass filled the
   * layers above it, and every escape teleported into a 1-block pocket, failed, and walked back:
   * 35 seconds per attempt, every fifth target, for an hour. Two strikes is proof; after that the
   * pass stops teleporting and the driver re-homes the account on open ground when flight allows.
   * (Water still gets the teleport — a roofed home is at least dry ground.)
   */
  if (!inWater && homeLooksSealed()) return false;

  log.info(
    inWater
      ? 'in water where a glide cannot start — teleporting home to launch from dry ground'
      : 'sealed in with no room to take off — teleporting home to launch from open ground',
  );
  bot.chat(renderCommand({ kind: 'home', name: homeName }));
  await new Promise((resolve) => setTimeout(resolve, 25_000));
  if ((await pilot.engage()) === 'gliding') {
    sealedHomeStrikes = 0;
    return true;
  }
  if (pilot.headroom(4) < 4) {
    sealedHomeStrikes += 1;
    if (homeLooksSealed()) {
      log.error(
        'HOME IS ROOFED OVER — /home lands under a ceiling with no room to take off. The pass ' +
          'will re-home the account on open ground beside the supply chest as soon as it can fly.',
      );
    }
  }
  return false;
}

function inReach(bot: Bot, position: Vec3, reach: number): boolean {
  const eye = bot.entity.position.offset(0, 1.62, 0);
  return eye.distanceTo(position.offset(0.5, 0.5, 0.5)) <= reach - 0.5;
}

/**
 * A place to hover from which the hopper is in reach.
 *
 * Simpler than the chest version because there is only one cell to reach rather than two halves, and
 * the same budget reasoning applies: the clicked face sits half a block from the cell centre, so the
 * margin covers it.
 */
function hoverSpotsFor(pilot: HoverPilot, target: Vec3, reach: number, howMany = SPOT_CANDIDATES): Vec3[] {
  const centre = target.offset(0.5, 0.5, 0.5);
  const budget = reach - 0.7;
  const here = pilot.stationPosition();
  if (here === null) return [];

  const scored: { feet: Vec3; score: number }[] = [];

  for (let dy = -4; dy <= 4; dy += 1) {
    for (let dx = -5; dx <= 5; dx += 1) {
      for (let dz = -5; dz <= 5; dz += 1) {
        const cell = target.offset(dx, dy, dz);
        // Never hover in the cell being filled, or one the body would occupy.
        if (cell.equals(target) || cell.offset(0, 1, 0).equals(target)) continue;
        const feet = new Vec3(cell.x + 0.5, cell.y, cell.z + 0.5);
        const distance = feet.offset(0, 1.62, 0).distanceTo(centre);
        if (distance > budget) continue;
        if (!pilot.bodyFits(feet)) continue;
        const cramped = pilot.hasElbowRoom(feet) ? 0 : CRAMPED_PENALTY;
        scored.push({ feet, score: distance + cramped + feet.distanceTo(here) * 0.001 });
      }
    }
  }

  /**
   * RETURN SEVERAL, ON PURPOSE — this is "fly round the tower and try the other side", in code.
   *
   * The first version returned only the single best spot, so a target got exactly one attempt: if the
   * route to that one spot happened to be blocked, the hopper was written off as unreachable even
   * though three other faces were open and in reach. That was 157 of 400 in one pass.
   *
   * A cell in a two-deep bank is visible from more than one side, and the sides differ in whether the
   * bot can get to them from where it currently is. Offering the alternatives costs one sort and lets
   * the caller keep asking until one routes.
   */
  scored.sort((a, b) => a.score - b.score);
  /**
   * Spread the candidates across different sides rather than taking the six best — which are six
   * neighbours in one pocket, reached by one route, failing on one blockage. See pickDiverse.
   */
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
 * Place one hopper, facing the way the schematic asks.
 *
 * Air placement rather than clicking a neighbour, and not as a fallback: it is the only way to choose
 * the clicked face freely, and the clicked face is the ONLY thing that decides which way the hopper
 * points. Clicking whatever block happens to be adjacent would produce a correctly-placed hopper
 * facing an arbitrary direction — the quietest possible defect, since it is the right block in the
 * right cell and only the item flow is wrong.
 */
async function placeHopper(bot: Bot, hopper: PlannedHopper, log: Logger): Promise<boolean> {
  const item = bot.inventory.items().find((i) => i.name === HOPPER);
  if (!item) return false;

  try {
    if (bot.heldItem?.name !== HOPPER) await bot.equip(item, 'hand');
    /**
     * Sneak, so a click that lands on a real container places against it instead of opening it. A
     * hopper has no pairing branch, so unlike a chest this costs nothing and rules out a 20-second
     * window timeout.
     */
    bot.setControlState('sneak', false);
    await bot.waitForTicks(1);
    bot.setControlState('sneak', true);
    await bot.waitForTicks(2);

    await bot.lookAt(hopper.position.offset(0.5, 0.5, 0.5), true);
    bot.swingArm('right');
    bot._client.write('block_place', airPlaceFields(hopper.position, faceForHopperFacing(hopper.facing)));
  } catch (error) {
    log.debug(`${hopper.label}: placing failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }

  // Wait for it to appear, then check it came out facing the right way — the whole point.
  for (let waited = 0; waited < CONFIRM_TICKS; waited += 1) {
    const block = bot.blockAt(hopper.position);
    if (block?.name === HOPPER) {
      const facing = propertyOf(block, 'facing');
      if (facing === hopper.facing) return true;
      log.debug(`${hopper.label}: came out facing ${facing ?? '?'}, wanted ${hopper.facing}`);
      return false;
    }
    await bot.waitForTicks(1);
  }
  return false;
}
