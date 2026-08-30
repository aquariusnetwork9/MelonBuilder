/**
 * On-site flight test for Control-mode hovering.
 *
 * The question this answers is not "does the server accept a position packet" — the operator's own
 * capture settled that. It is whether a MINEFLAYER bot, speaking pinned 1.20.1 through ViaVersion,
 * reproduces what their RusherHack client does natively, at the actual build, with the actual
 * account. Those are different clients on different protocol versions, and the only way to know is to
 * fly one.
 *
 * The manoeuvres are chosen to be the things the builder will need, in the order it will need them:
 * get airborne, hold still long enough to place a chest, gain the height that standing cannot reach,
 * hold still up there, move along a bank, and come down under control. Anything that fails here fails
 * in the builder too, and finding out costs one flight instead of a shift's worth of half-built
 * towers.
 *
 * WHAT REPLACED THE OLD PROBE. This file used to measure five position-writing strategies with
 * `bot.physicsEnabled = false`. That premise was wrong twice over: it could not have run as written
 * (with physics off, `physicsTick` never fires and the `waitForTicks(1)` in its own measurement loop
 * rejects after five seconds), and the strategy question it asked has since been answered from a real
 * capture. See flight/hover.ts for the mechanism that replaced it.
 *
 * PRIVACY: reports DELTAS and counts only. Never an absolute position, never a heading that could be
 * combined with one.
 */
import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';

import { loadConfig } from './config.js';
import { connectionForAccount, rosterPath } from './fleet/connection.js';
import { HoverPilot } from './flight/hover.js';
import { loadRoster } from './fleet/roster.js';
import { Logger } from './logger.js';
import { describe, loadBuildFile } from './plan/buildfile.js';
import { connectWithRetry, type Session } from './session.js';
import { Supplier } from './supply.js';
import { reachSite, settleChunks } from './survey.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** How high to climb. Above anything the bots can reach by standing, below the build ceiling. */
const CLIMB_BLOCKS = 20;
/** How far to translate at height, roughly the width of a chest bank. */
const TRANSLATE_BLOCKS = 8;
/** How long a hold has to survive. Placement needs a handful of ticks; ten seconds is 200 of them. */
const HOLD_MS = 10_000;
const SHORT_HOLD_MS = 4_000;

export interface ManoeuvreResult {
  readonly name: string;
  readonly description: string;
  readonly ok: boolean;
  /** What happened, in blocks and counts. Never a position. */
  readonly detail: string;
  readonly corrections: number;
  readonly redeploys: number;
  readonly seconds: number;
}

/**
 * Run one manoeuvre and attribute the server's reaction to it.
 *
 * Corrections and re-deploys are counted as DELTAS across the manoeuvre rather than read as totals,
 * so a hold that draws three corrections is not credited to the climb that happened to precede it.
 * Which one misbehaves is the entire diagnostic value here.
 */
async function manoeuvre(
  pilot: HoverPilot,
  name: string,
  description: string,
  body: () => Promise<{ ok: boolean; detail: string }>,
): Promise<ManoeuvreResult> {
  const before = pilot.stats();
  const startedAt = Date.now();
  let outcome: { ok: boolean; detail: string };
  try {
    outcome = await body();
  } catch (error) {
    outcome = { ok: false, detail: `threw: ${error instanceof Error ? error.message : String(error)}` };
  }
  const after = pilot.stats();
  return {
    name,
    description,
    ok: outcome.ok,
    detail: outcome.detail,
    corrections: after.corrections - before.corrections,
    redeploys: after.redeploys - before.redeploys,
    seconds: (Date.now() - startedAt) / 1000,
  };
}

/**
 * Hold station and report how far we actually moved.
 *
 * A hold that drifts is worse than a hold that fails outright: the bot goes on placing chests from a
 * position it no longer occupies, and the placements land somewhere else or nowhere. Measured against
 * the position at the start of the hold, so any drift at all shows up as a non-zero number.
 */
async function holdStill(bot: Bot, pilot: HoverPilot, ms: number): Promise<{ ok: boolean; detail: string }> {
  pilot.hold();
  const from = bot.entity.position.clone();
  await sleep(ms);
  const drift = bot.entity.position.distanceTo(from);
  const steady = pilot.isSteady();
  return {
    ok: drift < 0.05 && steady,
    detail: `${(ms / 1000).toFixed(0)}s hold, drifted ${drift.toFixed(3)} blocks${steady ? '' : ', station disturbed'}`,
  };
}

/**
 * Move horizontally at height, trying each compass direction until one is clear.
 *
 * The bot is somewhere inside a partly-built stash and has no idea which way is open. Rather than
 * guess a heading and report "blocked" when it happens to face a chest bank, try all four — a
 * direction being enclosed says nothing about whether flight works, which is what is being measured.
 */
async function translateAnyDirection(
  bot: Bot,
  pilot: HoverPilot,
  blocks: number,
): Promise<{ ok: boolean; detail: string }> {
  const headings: ReadonlyArray<readonly [number, number, string]> = [
    [1, 0, 'east'],
    [-1, 0, 'west'],
    [0, 1, 'south'],
    [0, -1, 'north'],
  ];

  const from = bot.entity.position.clone();
  for (const [dx, dz, label] of headings) {
    const target = from.offset(dx * blocks, 0, dz * blocks);
    const result = await pilot.flyTo(target);
    if (result.kind === 'arrived') {
      const moved = bot.entity.position.distanceTo(from);
      return { ok: moved > blocks - 1, detail: `moved ${moved.toFixed(1)} blocks ${label}` };
    }
    if (result.kind !== 'blocked') {
      return { ok: false, detail: `${label}: ${result.kind}` };
    }
  }
  return { ok: false, detail: `all four directions blocked within ${blocks} blocks — enclosed, not a flight failure` };
}

/**
 * Fetch an elytra rather than requiring one to be handed over.
 *
 * The gear chest on this site holds over a hundred. A probe that fails with "no elytra" when there is
 * a chest full of them twenty blocks away is reporting the wrong problem, and the builder will need
 * to do this for itself anyway.
 */
async function ensureElytra(bot: Bot, supplier: Supplier | null, log: Logger): Promise<boolean> {
  if (bot.inventory.slots[6]?.name === 'elytra') return true;
  if (bot.inventory.items().some((item) => item.name === 'elytra')) return true;
  if (supplier === null) {
    log.error('no elytra carried and no gear chest configured');
    return false;
  }
  log.info('no elytra carried — fetching one from the gear chest');
  const result = await supplier.replenish('elytra', 1);
  if (result.have === 0) {
    log.error('the gear chest has no elytra');
    return false;
  }
  return true;
}

export async function runHoverProbe(username?: string): Promise<number> {
  const config = loadConfig();
  const log = new Logger('hover', config.logLevel);

  const placement = loadBuildFile(process.env['STASH_BUILD_FILE'] ?? './sites/build.json');
  log.info(describe(placement));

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
  const results: ManoeuvreResult[] = [];

  try {
    const anchor = new Vec3(placement.anchor.x, placement.anchor.y, placement.anchor.z);
    if (!(await reachSite(bot, anchor, homeName, log))) {
      return 2;
    }
    await settleChunks(bot, log, Number(process.env['SURVEY_SETTLE_MS'] ?? 15_000));

    const gearChest = placement.gearChest ?? placement.supplyChest;
    const supplier =
      gearChest === null
        ? null
        : new Supplier(bot, config.build, log.child('gear'), new Vec3(gearChest.x, gearChest.y, gearChest.z));

    if (!(await ensureElytra(bot, supplier, log))) {
      return 3;
    }

    const pilot = new HoverPilot(bot, log.child('pilot'));

    try {
      /**
       * Ground truth for the climb. Taken before the takeoff so the reported height gain includes the
       * jump and the deploy, which is the number that matters — "can it get up there", not "can it
       * climb once it is already up".
       */
      const groundY = bot.entity.position.y;

      results.push(
        await manoeuvre(pilot, 'engage', 'jump, START_FALL_FLYING, take over the position stream', async () => {
          const engaged = await pilot.engage();
          return { ok: engaged === 'gliding', detail: engaged };
        }),
      );
      if (!pilot.isEngaged()) {
        log.error('never got airborne — nothing else can be measured');
        return 4;
      }

      results.push(
        await manoeuvre(pilot, 'hold-low', 'hold station just off the ground — the placement primitive', () =>
          holdStill(bot, pilot, HOLD_MS),
        ),
      );

      results.push(
        await manoeuvre(pilot, 'climb', `gain ${CLIMB_BLOCKS} blocks — above anything standing can reach`, async () => {
          const from = bot.entity.position.clone();
          /**
           * Report the headroom whatever happens. A refused climb has two very different causes —
           * something solid overhead, or a clearance test that rejects everything — and the number
           * that tells them apart costs one scan.
           */
          const overhead = pilot.headroom(CLIMB_BLOCKS + 4);
          /**
           * Ask for what the SITE offers, not for a round number.
           *
           * The first flight demanded a flat twenty blocks, got refused, and reported a flight
           * failure — when the truth was that this spot has sixteen blocks of sky and the chest banks
           * resume above it. That is a fact about the build, and measuring flight against it is the
           * only way the result means anything: a bot that climbs everything available has done
           * exactly its job, whether the number is twenty or four.
           */
          const want = Math.min(CLIMB_BLOCKS, overhead);
          if (want < 1) {
            return { ok: false, detail: `no headroom at all — nothing to climb into from here` };
          }
          const result = await pilot.flyTo(from.offset(0, want, 0));
          const gained = bot.entity.position.y - from.y;
          return {
            ok: result.kind === 'arrived' && gained > want - 0.5,
            detail:
              `${result.kind}, gained ${gained.toFixed(1)} of ${want} available ` +
              `(${overhead} clear overhead; ${CLIMB_BLOCKS} was the ask)`,
          };
        }),
      );

      results.push(
        await manoeuvre(pilot, 'hold-high', 'hold station at height — this is what replaces a standing spot', () =>
          holdStill(bot, pilot, HOLD_MS),
        ),
      );

      results.push(
        await manoeuvre(pilot, 'translate', `move ${TRANSLATE_BLOCKS} blocks sideways at height`, () =>
          translateAnyDirection(bot, pilot, TRANSLATE_BLOCKS),
        ),
      );

      results.push(
        await manoeuvre(pilot, 'hold-after-move', 'settle after moving — placement follows a move every time', () =>
          holdStill(bot, pilot, SHORT_HOLD_MS),
        ),
      );

      results.push(
        await manoeuvre(pilot, 'land', 'descend under control and hand position back to physics', async () => {
          const from = bot.entity.position.y;
          const result = await pilot.land();
          const dropped = from - bot.entity.position.y;
          return { ok: result === 'landed', detail: `${result}, descended ${dropped.toFixed(1)} blocks` };
        }),
      );

      const netY = bot.entity.position.y - groundY;
      log.info(`ended ${netY >= 0 ? '' : '-'}${Math.abs(netY).toFixed(1)} blocks from where it took off, vertically`);
    } finally {
      // A throw mid-flight must not leave a tick hook writing positions for a bot nobody is steering.
      pilot.disengage();
    }

    process.stdout.write(formatResults(results));

    const failed = results.filter((r) => !r.ok);
    const totalCorrections = results.reduce((sum, r) => sum + r.corrections, 0);

    if (failed.length === 0 && totalCorrections === 0) {
      log.info('packet-control flight works here — zero server corrections across every manoeuvre');
      log.info('the builder can stop needing somewhere to stand');
      return 0;
    }
    if (failed.length === 0) {
      log.warn(`every manoeuvre passed but the server sent ${totalCorrections} correction(s) — usable, worth watching`);
      return 0;
    }
    log.error(`${failed.length} manoeuvre(s) failed: ${failed.map((r) => r.name).join(', ')}`);
    return 5;
  } catch (error) {
    log.fail('hover probe failed', error);
    if (results.length > 0) process.stdout.write(formatResults(results));
    return 1;
  } finally {
    session.stop('hover probe complete');
  }
}

/** Render the results as a table. Deltas and counts only — never a position. */
export function formatResults(results: readonly ManoeuvreResult[]): string {
  const rows = results.map((r) =>
    [
      (r.ok ? 'ok  ' : 'FAIL') + ' ' + r.name.padEnd(16),
      String(r.corrections).padStart(5),
      String(r.redeploys).padStart(6),
      `${r.seconds.toFixed(1)}s`.padStart(7),
      '  ' + r.detail,
    ].join(''),
  );

  return [
    '',
    '     manoeuvre         corr  redeps     time  detail',
    '-'.repeat(78),
    ...rows,
    '-'.repeat(78),
    'corr    = server position corrections during that manoeuvre. 0 means it was accepted.',
    'redeps  = times the server dropped the gliding state and we re-sent START_FALL_FLYING.',
    '          Non-zero is NORMAL — it is what AutoRedeploy does and why no firework is needed.',
    '',
  ].join('\n');
}
