/**
 * Fix a roofed-over home from the air — and converge the whole fleet on ONE home spot.
 *
 * The build grows over everything, including the spot a bot once called home: one night the chest
 * pass filled the layers above bot_5's home, and every /home escape teleported it into a
 * 1-block pocket it could not launch from. The operator's standing instruction is that every bot
 * should share the same home location, so the fix is not "nudge this one bot" but "compute one
 * good spot and move everyone there".
 *
 * The canonical spot is COMPUTED, not configured: the first column in a deterministic ring scan
 * around the supply chest with a standable floor and clear sky. Determinism is the point — every
 * bot that runs this lands on the same block without ever talking to another bot.
 *
 * THE DANGEROUS WINDOW: between /delhome and a CONFIRMED /sethome the account has no home at all,
 * and home is also the rescue anchor every recovery path leans on. So the sethome is retried until
 * the server's own reply confirms it, and the failure mode is a loud log, never a shrug.
 */
import type { Bot } from 'mineflayer';
import pathfinderPackage from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';

import type { HoverPilot } from '../flight/hover.js';
import type { Logger } from '../logger.js';
import { applyTravelRules } from '../world.js';
import { looksLikeHomeSet, renderCommand } from './bootstrap.js';

const { Movements, goals } = pathfinderPackage;
const { GoalBlock, GoalNear } = goals;

const PASSABLE = new Set(['air', 'cave_air', 'void_air']);

export function standable(bot: Bot, feet: Vec3): boolean {
  const floor = bot.blockAt(feet.offset(0, -1, 0));
  const body = bot.blockAt(feet);
  const head = bot.blockAt(feet.offset(0, 1, 0));
  if (!floor || !body || !head) return false;
  return floor.boundingBox === 'block' && PASSABLE.has(body.name) && PASSABLE.has(head.name);
}

/** Clear blocks needed above a launch pad. A jump peaks around 1.25; this leaves room to climb away. */
const LAUNCH_HEADROOM = 4;

/** Nearest standable cell with sky enough to jump-deploy from — the chest pass's escape, shared. */
export function launchPadNear(bot: Bot, pilot: HoverPilot, log: Logger): Vec3 | null {
  const here = bot.entity.position;
  const origin = new Vec3(Math.floor(here.x), Math.floor(here.y), Math.floor(here.z));

  let best: Vec3 | null = null;
  let bestDistance = Infinity;
  for (let dy = -3; dy <= 3; dy += 1) {
    for (let dx = -8; dx <= 8; dx += 1) {
      for (let dz = -8; dz <= 8; dz += 1) {
        const feet = origin.offset(dx, dy, dz);
        if (!standable(bot, feet)) continue;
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

export async function walkTo(bot: Bot, spot: Vec3, log: Logger): Promise<boolean> {
  try {
    const movements = new Movements(bot);
    applyTravelRules(movements);
    bot.pathfinder.setMovements(movements);
    bot.pathfinder.thinkTimeout = 4_000;
    await Promise.race([
      bot.pathfinder.goto(new GoalBlock(spot.x, spot.y, spot.z)).then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 30_000)),
    ]);
  } catch (error) {
    log.debug(`could not path to a standing spot: ${error instanceof Error ? error.message : String(error)}`);
    bot.pathfinder.setGoal(null);
    return false;
  }
  bot.pathfinder.setGoal(null);
  return true;
}

/**
 * Engage, and if the spot refuses, walk to the nearest clear-sky cell and try again. The two-rung
 * ladder shared by anything that needs air without wanting the /home teleport's problems.
 */
export async function takeoffLadder(bot: Bot, pilot: HoverPilot, log: Logger): Promise<boolean> {
  if ((await pilot.engage()) === 'gliding') return true;
  if (pilot.headroom(4) >= 1) {
    const pad = launchPadNear(bot, pilot, log);
    if (pad !== null) {
      /**
       * SAY WHICH FAILURE THIS IS. This used to report "boxed in" for EVERY refused takeoff, so a
       * bot standing under open sky with a dead elytra logged the same line as one sealed inside the
       * build — and the operator watching it saw a bot on flat ground apparently unable to walk. The
       * headroom is right there; print it, so "the sky is blocked" and "the wings are spent" stop
       * looking identical.
       */
      const air = pilot.headroom(8);
      log.info(
        air >= 3
          ? `takeoff refused with ${air} block(s) of open sky — not the ceiling, so trying another pad`
          : `boxed in under ${air} block(s) of headroom — walking to a spot with clear sky`,
      );
      if ((await walkTo(bot, pad, log)) && (await pilot.engage()) === 'gliding') return true;
    }
  }
  return false;
}

/** 6b6t wants about a minute between /delhome and /sethome. Padded rather than trusted. */
const REHOME_WAIT_MS = 70_000;

/**
 * Sky clearance that counts as "will not be roofed by accident". The bank home area offers ~16
 * blocks before the schematic's own structure resumes — and that ceiling is already built, so it
 * cannot creep lower. Twelve accepts those columns while still refusing any 1-block pocket.
 */
const OPEN_SKY = 12;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The one home spot the whole fleet converges on: nearest ring around the supply chest, scanned in
 * a fixed order, first column with a solid floor, two blocks of body room, and OPEN_SKY of air
 * above. Null when the chunks are not loaded or the area is genuinely closed over.
 */
export function canonicalHomeSpot(bot: Bot, pilot: HoverPilot, chest: Vec3): Vec3 | null {
  for (let radius = 2; radius <= 10; radius += 1) {
    for (let dx = -radius; dx <= radius; dx += 1) {
      for (let dz = -radius; dz <= radius; dz += 1) {
        // Ring only — inner cells were already judged at a smaller radius.
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== radius) continue;
        const feet = new Vec3(chest.x + dx, chest.y, chest.z + dz);
        const below = bot.blockAt(feet.offset(0, -1, 0));
        const at = bot.blockAt(feet);
        const above = bot.blockAt(feet.offset(0, 1, 0));
        if (!below || !at || !above) continue;
        if (below.boundingBox !== 'block') continue;
        if (at.name !== 'air' || above.name !== 'air') continue;
        if (pilot.headroom(OPEN_SKY, { x: feet.x + 0.5, y: feet.y, z: feet.z + 0.5 }) < OPEN_SKY) {
          continue;
        }
        return feet;
      }
    }
  }
  return null;
}

/**
 * Send one home command and watch the server's reply for confirmation.
 *
 * The reply matters more than the send: /sethome behind a cooldown fails as a chat message, not an
 * error, and believing the send would leave the account homeless while every log line says fine.
 */
async function commandConfirmed(
  bot: Bot,
  command: string,
  confirm: (text: string) => boolean,
  windowMs: number,
): Promise<boolean> {
  let confirmed = false;
  const listener = (text: string): void => {
    if (confirm(text)) confirmed = true;
  };
  bot.on('messagestr', listener);
  try {
    bot.chat(command);
    const deadline = Date.now() + windowMs;
    while (Date.now() < deadline && !confirmed) {
      await sleep(250);
    }
  } finally {
    bot.off('messagestr', listener);
  }
  return confirmed;
}

/**
 * Move this bot's home to the canonical spot. The pilot must be ENGAGED on entry (the bot flies to
 * the chest); it is landed and disengaged on return either way. Returns true only when the server
 * confirmed the new home.
 */
export async function rehome(
  bot: Bot,
  pilot: HoverPilot,
  homeName: string,
  chest: Vec3,
  log: Logger,
): Promise<boolean> {
  // Get beside the chest first — the scan needs those chunks loaded, and the walk to the exact
  // block needs to be short. Fly when the air (and an elytra) allows; walk when it does not — the
  // validation run had a bot 20 blocks from the chest fail the whole errand over a missing elytra
  // it never actually needed. ferryTo lands and disengages whatever happens.
  if (!(await pilot.ferryTo(chest))) {
    let walked = false;
    try {
      const movements = new Movements(bot);
      applyTravelRules(movements);
      bot.pathfinder.setMovements(movements);
      bot.pathfinder.thinkTimeout = 4_000;
      await Promise.race([
        bot.pathfinder.goto(new GoalNear(chest.x, chest.y, chest.z, 3)).then(() => {
          walked = true;
        }),
        sleep(60_000),
      ]);
    } catch {
      /* judged by distance below, not by the promise */
    }
    bot.pathfinder.setGoal(null);
    const away = bot.entity.position.distanceTo(chest.offset(0.5, 0.5, 0.5));
    if (!walked && away > 6) {
      log.warn('could not get beside the supply chest to re-home — staying on the old home');
      return false;
    }
  }

  const spot = canonicalHomeSpot(bot, pilot, chest);
  if (spot === null) {
    log.warn('no open-sky column near the supply chest to call home — staying on the old home');
    return false;
  }

  // Stand EXACTLY on the spot: /sethome uses the bot's block, and the operator wants every bot on
  // the same one. The walk is a few blocks at most.
  try {
    const movements = new Movements(bot);
    applyTravelRules(movements);
    bot.pathfinder.setMovements(movements);
    bot.pathfinder.thinkTimeout = 4_000;
    await Promise.race([
      bot.pathfinder.goto(new GoalBlock(spot.x, spot.y, spot.z)),
      sleep(15_000).then(() => {
        throw new Error('the walk to the home spot timed out');
      }),
    ]);
  } catch (error) {
    bot.pathfinder.setGoal(null);
    log.fail('could not stand on the home spot', error);
    return false;
  }
  const standing = bot.entity.position;
  if (Math.floor(standing.x) !== spot.x || Math.floor(standing.z) !== spot.z) {
    log.warn('ended the walk beside the home spot rather than on it — staying on the old home');
    return false;
  }

  log.info('re-homing: /delhome, a minute of patience, then /sethome on open ground');
  bot.chat(renderCommand({ kind: 'delhome', name: homeName }));
  await sleep(REHOME_WAIT_MS);

  /**
   * RETRY UNTIL CONFIRMED. From here the account is homeless; an unconfirmed sethome (cooldown not
   * quite elapsed, chat eaten by the proxy) must be asked again, not assumed. Five tries spans well
   * past any cooldown that "about a minute" could mean.
   */
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    if (await commandConfirmed(bot, renderCommand({ kind: 'sethome', name: homeName }), looksLikeHomeSet, 8_000)) {
      log.info('home re-set on the shared open-sky spot beside the supply chest');
      return true;
    }
    log.warn(`sethome not confirmed (attempt ${attempt} of 5) — asking again in 15s`);
    await sleep(15_000);
  }
  log.error(
    'THE ACCOUNT HAS NO HOME — /delhome went through and five /sethome attempts were never ' +
      'confirmed. It must not be left this way: run the pass again or set the home by hand.',
  );
  return false;
}
