/**
 * The survey: read the world, compare it against the schematic, and say what is actually left.
 *
 * READ-ONLY. It places nothing, breaks nothing and needs no material, so it is safe to run at any
 * time — including against a half-built site, which is exactly why it exists. "Carry 65 shulkers" is
 * an upper bound for a build that starts from bare ground, and hauling material a fleet does not
 * need across millions of blocks is expensive in a way that is easy not to notice.
 *
 * It is also the acceptance check. The same comparison that produces the work list at the start
 * signs the build off at the end, so the check that certifies a finished stash is one that has been
 * exercised on every survey since.
 */
import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';

import { loadConfig } from './config.js';
import { renderCommand } from './fleet/bootstrap.js';
import { connectionForAccount, rosterPath } from './fleet/connection.js';
import { loadRoster } from './fleet/roster.js';
import { Logger, progress, scrub } from './logger.js';
import { describe, loadBuildFile, toWorld } from './plan/buildfile.js';
import {
  pairChests,
  pairMatches,
  type ChestCell,
  type ChestType,
  type Horizontal,
} from './plan/chests.js';
import { localIndex, readLitematic, type Region, type Schematic } from './plan/litematic.js';
import { resolvePalette, type ResolvedPalette } from './plan/palette.js';
import {
  SurveyAccumulator,
  compareCell,
  completion,
  isComplete,
  type BlockState,
} from './plan/survey.js';
import { connectWithRetry, type Session } from './session.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Read a live block into the shape the pure comparison wants. Null means the chunk is not loaded. */
function observe(bot: Bot, position: Vec3): BlockState | null {
  const block = bot.blockAt(position);
  if (!block) return null;
  let properties: Record<string, string> = {};
  try {
    const raw = block.getProperties() as Record<string, unknown>;
    for (const [key, value] of Object.entries(raw)) {
      properties[key] = String(value);
    }
  } catch {
    properties = {};
  }
  return { name: block.name, properties };
}

/**
 * Get the bot to the build site and confirm it arrived.
 *
 * Confirmation is the anchor's own chunk being loaded — not the teleport message, and not a position
 * jump, because an account that logged out at the site is already there and never jumps. If the
 * anchor chunk never loads we are somewhere else, and a survey run from somewhere else reports the
 * entire build as missing with complete confidence.
 */
/**
 * Force the server to correct our position, and wait until it has.
 *
 * A teleport is the worst offender: after `/home` the client can keep reporting the OLD location,
 * and every block read, path and distance computed from it is then wrong in a way nothing reports as
 * an error. Live on 2026-08-11 a bot stood on an open platform under open sky while insisting it had
 * "0 blocks of headroom" and could not path 11 blocks to a chest — it was reading the world at the
 * place it used to be. The operator spotted it: "AQB5 was just standing on an open platform, nothing
 * but open sky all around it... so it must have tp'd home and just got stuck".
 *
 * A step forward and back costs two seconds and makes the server tell us where we really are. Call it
 * after EVERY teleport, not just at the start of a pass.
 */
export async function syncPosition(bot: Bot): Promise<void> {
  bot.setControlState('forward', true);
  await sleep(700);
  bot.setControlState('forward', false);
  await sleep(600);
  bot.setControlState('back', true);
  await sleep(700);
  bot.setControlState('back', false);
  await sleep(1_500);
}

export async function reachSite(bot: Bot, anchor: Vec3, homeName: string, log: Logger): Promise<boolean> {
  /**
   * SYNC THE POSITION BEFORE ANYTHING MEASURES FROM IT.
   *
   * A freshly joined client can hold a stale position, and it lies without any error: on 2026-08-11
   * bot_7 stood on the Egypt supply platform while reporting the 19k site — 25 MILLION blocks
   * out. Every consequence looked like a different bug. The walk to a chest 7 blocks away was
   * "unpathable" because pathfinder planned from the wrong start; `/home` looked like it did
   * nothing; a reach check called the chests unreachable. The operator's own eyes ("he was already
   * at the build supply platform, no issues getting to them from the beds") are what exposed it.
   *
   * A step forward and back forces the server to correct us, and costs two seconds once per pass.
   */
  bot.setControlState('forward', true);
  await sleep(700);
  bot.setControlState('forward', false);
  await sleep(600);
  bot.setControlState('back', true);
  await sleep(700);
  bot.setControlState('back', false);
  await sleep(1_500);

  /**
   * WAIT FOR THE CHUNKS BEFORE DECIDING WE ARE ELSEWHERE.
   *
   * A fresh login has no chunks yet, so `blockAt(anchor)` is null for the first several seconds even
   * when the bot is standing on the build. Reading that as "not at the site" made every pass open
   * with a needless `/home` — and on an unranked account that command is on a ~10 minute cooldown,
   * so it was refused, the anchor chunk never arrived, and the pass died at exit 2. Each recycle
   * then repeated it. bot_7 burned four passes this way on 2026-08-11 while its neighbours,
   * which happened to log in with chunks already cached, built normally.
   *
   * Ten seconds of patience here is far cheaper than a wasted teleport and a dead pass.
   */
  for (let wait = 1; wait <= 10 && !bot.blockAt(anchor); wait += 1) {
    await sleep(1_000);
  }

  /**
   * "AT THE SITE" IS A 3D QUESTION, AND THIS ONLY EVER ASKED IT IN 2D.
   *
   * Both tests below — anchor chunk loaded, and horizontal distance — are satisfied by a bot standing
   * on the seabed UNDER the platform, because the platform is only ~18 blocks up and the anchor chunk
   * loads fine from below. So a bot that ended one session off the build rejoined the next one off
   * the build, was told "already standing in the build area", and went straight into classifying and
   * walking. It could not reach anything. Thirty-eight seconds later the stranded watchdog worked out
   * what this function should have said at the start, spent a `/home` (~10 min cooldown on an
   * unranked account, so usually refused), and the pass died.
   *
   * That is a TRAP: the state reproduces itself every pass, forever, with no fall involved after the
   * first one. bot_2 sat in it all evening — every pass logging "16 blocks below the build"
   * about a minute in — and it read as "the bots keep falling" when the bot had fallen exactly once
   * and simply kept logging back in where it landed. The giveaway was in the damage line: "feet in
   * tall_grass". There is no tall grass on a quartz platform.
   *
   * So check the height before believing either test, and if we are underneath, fall through to the
   * recall rather than starting a pass that cannot place anything.
   */
  const drop = Number(process.env['SITE_MAX_BELOW'] ?? 8);
  const under = (): boolean => anchor.y - bot.entity.position.y > drop;

  if (bot.blockAt(anchor) && !under()) {
    log.info('already standing in the build area');
    return true;
  }
  if (under()) {
    log.warn(
      `${Math.round(anchor.y - bot.entity.position.y)} blocks below the build on arrival — ` +
        'recalling before the pass starts rather than working from underneath it',
    );
  }

  /**
   * DISTANCE, NOT CHUNK LOAD, DECIDES WHETHER WE ARE HOME.
   *
   * "Is the anchor chunk loaded?" is the wrong question on a big build. The 40k is 176x176, so a bot
   * working the far corner of its own shard sits 200+ blocks from the anchor — outside render
   * distance, anchor chunk absent, and therefore judged to be somewhere else entirely. It then spent
   * a `/home` it did not need, and on an unranked account that command is refused for ~10 minutes,
   * so the pass died (exit 2) and the next one repeated the whole thing. Two of the four Egypt bots
   * burned most of an hour this way on 2026-08-11 while the ranked one, whose cooldown recovered
   * fast enough to hide the bug, built normally.
   *
   * The position is trustworthy now (it is synced above), so measure. Anything within the build's
   * own footprint plus a wide margin IS the site, whatever the chunk loader has got around to.
   */
  const reach = Number(process.env['SITE_RADIUS'] ?? 500);
  const here = bot.entity.position;
  const away = Math.round(Math.hypot(here.x - anchor.x, here.z - anchor.z));
  if (away <= reach && !under()) {
    log.info(`already at the site — ${away} blocks from the anchor, no teleport needed`);
    return true;
  }

  /**
   * LISTEN TO WHAT THE SERVER SAYS. The previous version sent the command, watched the anchor chunk
   * for thirty seconds, and on failure guessed out loud that the home might not be at the site. The
   * server had in fact answered "Could not find this home!" in the first 80ms — the account had no
   * such home at all — and that answer went in the bin, turning a one-line diagnosis into a long one.
   *
   * `/home` also runs a FIFTEEN SECOND warmup on this server before the teleport happens, so the
   * window has to be comfortably longer than the warmup or a perfectly good teleport reads as a
   * failure.
   */
  const replies: string[] = [];
  const listener = (message: { toString(): string }): void => {
    replies.push(message.toString());
  };
  bot.on('message', listener);

  try {
    const literal = renderCommand({ kind: 'home', name: homeName });

    /**
     * BE STILL BEFORE ASKING. The warmup is ~15 seconds and CANCELS ON MOVEMENT, and a bot that has
     * fallen off the platform is rarely still: it is sinking through water, or sliding down terrain,
     * or drifting. Clearing the control states stops the bot's own inputs but not its momentum, so
     * the command went out while the entity was still moving and the teleport was cancelled before
     * it fired — silently, with no server reply at all, which is exactly what the logs show.
     *
     * Waiting for velocity to settle costs a couple of seconds and is the difference between a
     * teleport that happens and one that never does. Two bots spent this evening stranded under the
     * platform because of it, and /home is their only way back up over open water.
     */
    for (const control of ['forward', 'back', 'left', 'right', 'jump', 'sprint'] as const) {
      bot.setControlState(control, false);
    }
    bot.pathfinder?.setGoal(null);
    const STILL = 0.02;
    let stillFor = 0;
    for (let waited = 0; waited < 12_000 && stillFor < 1_500; waited += 250) {
      await sleep(250);
      const v = bot.entity?.velocity;
      const speed = v ? Math.hypot(v.x, v.y, v.z) : 0;
      stillFor = speed < STILL ? stillFor + 250 : 0;
    }
    if (stillFor < 1_500) {
      log.warn('still drifting after 12s — sending the teleport anyway, the warmup may cancel');
    }

    log.info(`> ${literal}`);
    bot.chat(literal);

    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      await sleep(1_000);
      // Same 3D test as above: /home landing us under the platform is not arriving.
      if (bot.blockAt(anchor) && !under()) {
        log.info('arrived — the anchor chunk is loaded');
        return true;
      }
      const refusal = replies.find((line) => looksLikeHomeRefusal(line));
      if (refusal) {
        log.error(`the server refused the teleport: "${scrub(refusal.trim())}"`);
        return false;
      }
    }
    /**
     * SAY WHICH FAILURE IT WAS. "The anchor chunk never loaded" was the only message here, and once
     * the arrival test also required not being under the build it became a lie: a bot stranded 21
     * blocks BELOW the platform has the anchor chunk loaded the whole time. Reporting a chunk problem
     * for a teleport problem sent me looking in the wrong place.
     */
    const loaded = bot.blockAt(anchor) !== null;
    log.error(
      loaded
        ? `/home ${homeName} did not move the bot — still ${Math.round(anchor.y - bot.entity.position.y)} ` +
          'blocks below the build after 45s. Teleport cooldown, or the warmup kept cancelling'
        : `the anchor chunk never loaded within 45s of /home ${homeName}`,
    );
    for (const line of replies.slice(-6)) {
      log.error(`  server said: ${scrub(line.trim())}`);
    }
    return false;
  } finally {
    bot.removeListener('message', listener);
  }
}

/**
 * Replies that mean the teleport is not going to happen, so there is no point waiting out the rest
 * of the window. Matched on shape rather than exact wording — a server message is not an API.
 */
function looksLikeHomeRefusal(line: string): boolean {
  const text = line.toLowerCase();
  if (text.includes('»') || text.includes('<')) return false; // player chat, not a command reply
  return (
    text.includes('could not find this home') ||
    text.includes('home not found') ||
    (text.includes('no home') && text.includes('set')) ||
    text.includes('unknown command') ||
    text.includes('invalid command')
  );
}

/** Wait for the surrounding columns to settle, so the first pass is not racing chunk delivery. */
export async function settleChunks(bot: Bot, log: Logger, ms: number): Promise<void> {
  log.info(`waiting ${Math.round(ms / 1000)}s for chunks to arrive before reading anything`);
  await sleep(ms);
}

interface ChestObservation {
  readonly facing: string;
  readonly type: string;
}

function chestStateAt(bot: Bot, position: Vec3): ChestObservation | null {
  const state = observe(bot, position);
  if (!state || state.name !== 'chest') return null;
  return { facing: state.properties['facing'] ?? '', type: state.properties['type'] ?? 'single' };
}

const HORIZONTALS = new Set(['north', 'east', 'south', 'west']);
const CHEST_TYPES = new Set(['single', 'left', 'right']);

/**
 * Survey one region, cell by cell.
 *
 * Chest pairs are checked SEPARATELY from the per-cell pass and this is deliberate. Per-cell the two
 * halves of a double look perfect: both are chests, both face the right way, and `type` is a
 * property the world sets. It is only by asking "did these two specific blocks become one container"
 * that two singles standing where a double belongs shows up as the defect it is — and that is the
 * one failure mode a 18,816-pair build cannot afford to discover afterwards.
 */
async function surveyRegion(
  bot: Bot,
  placement: ReturnType<typeof loadBuildFile>,
  region: Region,
  resolved: ResolvedPalette,
  log: Logger,
): Promise<{ accumulator: SurveyAccumulator; chestReport: { checked: number; bad: string[] } }> {
  const accumulator = new SurveyAccumulator();
  const chestCells: ChestCell[] = [];
  const localOf = new Map<string, { x: number; y: number; z: number }>();

  const total = region.volume;
  let scanned = 0;
  let lastReport = Date.now();

  for (let y = 0; y < region.size.y; y += 1) {
    for (let z = 0; z < region.size.z; z += 1) {
      for (let x = 0; x < region.size.x; x += 1) {
        const entry = region.palette[region.indices[localIndex(region.size, x, y, z)] as number];
        const resolvedBlock = resolved.entries[region.indices[localIndex(region.size, x, y, z)] as number];
        scanned += 1;

        if (!entry) continue;
        const expected: BlockState | null = resolvedBlock
          ? { name: resolvedBlock.blockName, properties: entry.properties }
          : null;

        const world = toWorld(placement, region.min, x, y, z);
        const position = new Vec3(world.x, world.y, world.z);
        const verdict = compareCell(expected, expected === null ? null : observe(bot, position));
        accumulator.add(verdict, resolvedBlock?.itemName ?? null);

        // Collect chests for the pairing pass, in SCHEMATIC-LOCAL coordinates so the geometry is
        // done in the same frame the schematic describes.
        if (resolvedBlock?.blockName === 'chest') {
          const facing = entry.properties['facing'];
          const type = entry.properties['type'] ?? 'single';
          if (facing && HORIZONTALS.has(facing) && CHEST_TYPES.has(type)) {
            chestCells.push({ x, y, z, facing: facing as Horizontal, type: type as ChestType });
            localOf.set(`${x},${y},${z}`, { x, y, z });
          }
        }

        if (Date.now() - lastReport > 15_000) {
          lastReport = Date.now();
          log.info(`scanning — ${scanned}/${total} cell(s) read (${total === 0 ? 100 : Math.floor((scanned / total) * 100)}%)`);
        }
      }
    }
    // Yield between layers so a 387k-cell scan does not block the event loop and starve the
    // keepalive handler, which would have the watchdog kill a perfectly healthy connection.
    await sleep(0);
  }

  const pairing = pairChests(chestCells);
  const bad: string[] = [];
  let checked = 0;

  for (const pair of pairing.pairs) {
    const firstWorld = toWorld(placement, region.min, pair.first.x, pair.first.y, pair.first.z);
    const secondWorld = toWorld(placement, region.min, pair.second.x, pair.second.y, pair.second.z);
    const first = chestStateAt(bot, new Vec3(firstWorld.x, firstWorld.y, firstWorld.z));
    const second = chestStateAt(bot, new Vec3(secondWorld.x, secondWorld.y, secondWorld.z));
    if (first === null && second === null) continue; // not built yet — the per-cell pass counted it
    checked += 1;
    const verdict = pairMatches(pair, { first, second });
    if (!verdict.ok) {
      /**
       * Tally by REASON, because the reasons mean completely different things and lumping them into
       * one number is useless. "One or both halves are missing" is a half-finished pair — ordinary
       * mid-build state, and the per-cell pass already counted the missing block. "The halves did
       * not pair" is a real defect in blocks that are already placed: it needs breaking and
       * re-placing, and it is invisible to every per-block check.
       */
      bad.push(verdict.reason);
    }
  }

  if (pairing.broken.length > 0) {
    log.error(`${pairing.broken.length} chest(s) in the SCHEMATIC do not describe a valid double:`);
    for (const problem of pairing.broken.slice(0, 10)) {
      log.error(`  local[${problem.cell.x},${problem.cell.y},${problem.cell.z}]: ${problem.reason}`);
    }
    if (pairing.broken.length > 10) log.error(`  ...and ${pairing.broken.length - 10} more`);
  }
  log.info(`${pairing.pairs.length} double chest(s) planned, ${pairing.singles.length} single(s)`);

  return { accumulator, chestReport: { checked, bad } };
}

export async function runSurvey(username?: string): Promise<number> {
  const config = loadConfig();
  const log = new Logger('survey', config.logLevel);

  const placement = loadBuildFile(process.env['STASH_BUILD_FILE'] ?? './sites/build.json');
  log.info(describe(placement));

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

  try {
    const anchor = new Vec3(placement.anchor.x, placement.anchor.y, placement.anchor.z);
    if (!(await reachSite(session.bot, anchor, homeName, log))) {
      return 2;
    }
    await settleChunks(session.bot, log, Number(process.env['SURVEY_SETTLE_MS'] ?? 15_000));

    let anyIncomplete = false;
    for (const region of schematic.regions) {
      const resolved = resolvePalette(region.palette);
      if (resolved.rejections.length > 0) {
        log.error(`region "${region.name}" has unresolvable palette entries — run "npm run schematic" first`);
        return 3;
      }

      const { accumulator, chestReport } = await surveyRegion(session.bot, placement, region, resolved, log);
      const tally = accumulator.tally();

      log.info(`--- region "${region.name}" ---`);
      log.info(`  already correct: ${tally.counts.correct}`);
      log.info(`  missing:         ${tally.counts.missing}`);
      log.info(`  wrong block:     ${tally.counts['wrong-block']} (must be broken first)`);
      log.info(`  wrong state:     ${tally.counts['wrong-state']} (right block, wrong facing or pairing)`);
      log.info(`  not loaded:      ${tally.counts.unloaded}`);
      log.info(`  nothing to do:   ${tally.counts['nothing-to-do']}`);
      log.info(`  ${Math.round(completion(tally) * 100)}% of what we could see is already built`);

      if (chestReport.checked > 0) {
        log.info(`  double chests with at least one half present: ${chestReport.checked}`);
        const byReason = new Map<string, number>();
        for (const reason of chestReport.bad) {
          byReason.set(reason, (byReason.get(reason) ?? 0) + 1);
        }
        log.info(`  ...of which ${chestReport.checked - chestReport.bad.length} are correctly paired doubles`);
        for (const [reason, count] of [...byReason].sort((a, b) => b[1] - a[1])) {
          const severe = reason.includes('did not pair') || reason.includes('wrong way');
          const line = `    ${count}x ${reason}`;
          if (severe) log.warn(`${line}  <-- ALREADY PLACED AND WRONG: must be broken and re-placed`);
          else log.info(`${line}  (half-built; the missing block is already in the count above)`);
        }
      }

      if (!isComplete(tally)) {
        anyIncomplete = true;
        log.error(
          `${tally.counts.unloaded} cell(s) were in unloaded chunks. This survey is a PARTIAL list, ` +
            'not a work list — do not pack kits from it. Move the bot toward the missing side and re-run.',
        );
      }

      if (tally.remaining.size > 0) {
        /**
         * REAL stack sizes, not an assumed 64.
         *
         * The first version of this report divided everything by 64 and told the operator that 392
         * water buckets were "7 stacks, ~1 shulkers". Buckets do not stack at all: that is 392
         * occupied slots, more than five double chests of inventory. Phase 1 carries the real
         * stackSize on every resolved block precisely so a bill cannot make this mistake, and this
         * report simply was not asking for it.
         */
        const stackSizes = new Map<string, number>();
        for (const entry of resolved.entries) {
          if (entry) stackSizes.set(entry.itemName, entry.stackSize);
        }

        log.info('--- material still needed ---');
        let shulkers = 0;
        for (const [item, count] of [...tally.remaining].sort((a, b) => b[1] - a[1])) {
          const stackSize = stackSizes.get(item) ?? 64;
          const stacks = Math.ceil(count / stackSize);
          const boxes = Math.ceil(stacks / 27);
          shulkers += boxes;
          const note = stackSize === 1 ? ' — does NOT stack' : stackSize !== 64 ? ` — stacks to ${stackSize}` : '';
          log.info(`  ${String(count).padStart(7)}x ${item}  (${stacks} stacks, ~${boxes} shulkers${note})`);
        }
        log.info(`roughly ${shulkers} shulker box(es) — versus 65 for a build from bare ground`);
      } else {
        log.info('nothing left to place in this region');
      }
    }

    return anyIncomplete ? 2 : 0;
  } catch (error) {
    log.fail('survey failed', error);
    return 1;
  } finally {
    session.stop('survey complete');
  }
}
