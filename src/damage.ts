/**
 * Names the damage, because the fleet kept bleeding out mid-flight and the logs never said why.
 *
 * A pass log full of "health is 11 but the bot has eaten" tells you the bot is losing a fight, not
 * who with. Every candidate has a different fix — phantoms want cover or a sword, suffocation wants
 * the pilot's position control looked at, server-side falls want the glide acknowledged — so
 * guessing is expensive and one line per hit settles it.
 *
 * Coordinates are never logged. Block NAMES and entity DISTANCES only.
 */
import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';

import { airPlaceFields } from './airplace.js';
import type { Logger } from './logger.js';

/**
 * Everything on 6b6t that plausibly hits a builder. Phantoms lead the list on purpose: the fleet
 * never sleeps, insomnia is real (the server posts "N/M players sleeping" votes), and a bot hovering
 * over the build at night is exactly what phantoms exist to punish.
 */
const HOSTILES: ReadonlySet<string> = new Set([
  'phantom',
  'skeleton',
  'stray',
  'zombie',
  'drowned',
  'husk',
  'creeper',
  'spider',
  'cave_spider',
  'witch',
  'enderman',
  'zombified_piglin',
  'pillager',
  'vindicator',
  'vex',
]);

const HOSTILE_RADIUS = 32;

/**
 * Things that fly at you. A hit with one of these in the air nearby is a ranged attack; the same
 * hit with none is the server billing the flight itself (kinetic wall damage during a glide
 * desync). The distinction decides whether the fix is diplomatic or aeronautical.
 */
const PROJECTILES: ReadonlySet<string> = new Set([
  'arrow',
  'spectral_arrow',
  'trident',
  'firework_rocket',
  'snowball',
  'egg',
  'ender_pearl',
  'potion',
  'wind_charge',
]);

function projectilesNearby(bot: Bot): string {
  const seen: string[] = [];
  for (const entity of Object.values(bot.entities)) {
    if (!entity.position || !PROJECTILES.has(entity.name ?? '')) continue;
    const d = entity.position.distanceTo(bot.entity.position);
    if (d > 12) continue;
    seen.push(`${entity.name} at ${d.toFixed(1)}`);
    if (seen.length >= 3) break;
  }
  return seen.length === 0 ? 'no projectiles' : `projectiles: ${seen.join(', ')}`;
}

/** How players hurt each other is not our business to diagnose, but a nearby player IS the answer. */
function nearestThreat(bot: Bot): string {
  let name = '';
  let distance = Infinity;
  for (const entity of Object.values(bot.entities)) {
    if (!entity.position) continue;
    const isPlayer = entity.type === 'player' && entity.username !== bot.username;
    const isHostile = HOSTILES.has(entity.name ?? '');
    if (!isPlayer && !isHostile) continue;
    const d = entity.position.distanceTo(bot.entity.position);
    if (d > HOSTILE_RADIUS || d >= distance) continue;
    distance = d;
    name = isPlayer ? `player ${entity.username ?? 'unknown'}` : (entity.name ?? 'mob');
  }
  return name === '' ? `no threat within ${HOSTILE_RADIUS}` : `${name} at ${distance.toFixed(1)}`;
}

/**
 * Rescue a bot stuck in water, from OUTSIDE the main loop.
 *
 * The tracer proved the need: a chest bot drowned for ninety seconds and was then mauled by a
 * drowned mob for five minutes while the pass's own loop sat hung inside a pathfinder await — which
 * is exactly why the wedge watchdog, a check at the top of that same loop, never fired. Event
 * listeners and timers keep running while the loop is blocked, so the rescue lives here.
 *
 * Escalation: after `HOME_AFTER_MS` continuously in water, say /home (fire-and-forget chat needs no
 * cooperation from the hung loop). If water STILL holds the bot `EXIT_AFTER_MS` later, the /home
 * either failed or landed in more water — end the process loudly so the loop starts a fresh pass,
 * whose takeoff sequence knows how to climb out of both water and a roofed home.
 *
 * Head-under counts fast (drowning); feet-only counts slow (wading beside a drowned is survivable
 * but still nowhere a builder stands on purpose for three minutes).
 */
/** Nearest land within reach of a swimmer: a solid-topped column whose surface cell is dry. */
function shoreNear(bot: Bot, radius = 24): Vec3 | null {
  const feet = bot.entity.position;
  const origin = new Vec3(Math.floor(feet.x), Math.floor(feet.y), Math.floor(feet.z));
  for (let r = 2; r <= radius; r += 1) {
    for (let dx = -r; dx <= r; dx += 1) {
      for (let dz = -r; dz <= r; dz += 1) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        for (let dy = 1; dy >= -2; dy -= 1) {
          const floor = origin.offset(dx, dy - 1, dz);
          const cell = origin.offset(dx, dy, dz);
          const above = origin.offset(dx, dy + 1, dz);
          const floorBlock = bot.blockAt(floor);
          const cellBlock = bot.blockAt(cell);
          const aboveBlock = bot.blockAt(above);
          if (!floorBlock || !cellBlock || !aboveBlock) continue;
          if (floorBlock.boundingBox !== 'block') continue;
          if (cellBlock.name === 'water' || cellBlock.boundingBox !== 'empty') continue;
          if (aboveBlock.name === 'water' || aboveBlock.boundingBox !== 'empty') continue;
          return cell;
        }
      }
    }
  }
  return null;
}

/**
 * How a watcher reports a condition the session cannot continue through.
 *
 * IT USED TO BE process.exit, HARD-CODED, FROM INSIDE A setInterval. In a one-shot process that was
 * exactly right — the pass WAS the process, so killing it was 'recycle this pass', and the shell
 * started a fresh one. Under a persistent session it is a disaster: a timer with no reference to the
 * loop destroys the very session the refactor exists to keep, and a watcher that outlives its pass can
 * kill the process off a progress clock from a pass that ended an hour earlier.
 *
 * So the decision moves to the caller. The default is unchanged behaviour, so nothing that has not
 * been converted changes; the loop passes a reporter that ends the loop cleanly instead.
 */
export type FatalReporter = (code: number) => void;

const exitProcess: FatalReporter = (code) => process.exit(code);

export function watchWater(bot: Bot, homeName: string, log: Logger, onFatal: FatalReporter = exitProcess): { dispose(): void } {
  /**
   * SWIM FIRST, TELEPORT SECOND. The /home warmup (~15s of standing still) cancels on movement,
   * and a floating body bobs — one bot spent six pass-recycles sending /home from open water and
   * never once completed the warmup. Land is usually a few strokes away; the teleport is kept as
   * the fallback for water with no reachable shore (mid-ocean, walled moats).
   */
  const SWIM_AFTER_MS = 30_000;
  const PILLAR_AFTER_MS = 55_000;
  const HOME_AFTER_MS = 90_000;
  const FEET_SWIM_AFTER_MS = 180_000;
  const EXIT_AFTER_MS = 135_000;
  /** Anything solid a stranded builder might be carrying. Never its chests or hoppers. */
  const PILLAR_BLOCKS = new Set(['quartz_block', 'cobblestone', 'stone', 'dirt', 'netherrack', 'obsidian']);
  let wetSince: number | null = null;
  let feetWetSince: number | null = null;
  let swimming = false;
  let announcedHome = false;
  let pillarTried = false;

  const stopSwim = (): void => {
    if (!swimming) return;
    swimming = false;
    bot.setControlState('forward', false);
    bot.setControlState('jump', false);
  };

  const timer = setInterval(() => {
    if (!bot.entity?.position) return;
    const feet = bot.entity.position;
    const headWet = bot.blockAt(feet.offset(0, 1, 0))?.name === 'water';
    const feetWet = headWet || bot.blockAt(feet)?.name === 'water';
    const now = Date.now();

    if (!feetWet) {
      wetSince = feetWetSince = null;
      announcedHome = false;
      pillarTried = false;
      stopSwim();
      return;
    }
    feetWetSince = feetWetSince ?? now;
    wetSince = headWet ? (wetSince ?? now) : null;

    const submergedFor = wetSince === null ? 0 : now - wetSince;
    const wadingFor = now - feetWetSince;
    const stuckFor = Math.max(submergedFor, wadingFor >= FEET_SWIM_AFTER_MS ? wadingFor : 0);
    if (stuckFor < SWIM_AFTER_MS) return;

    if (stuckFor >= HOME_AFTER_MS + EXIT_AFTER_MS) {
      stopSwim();
      log.error('still in water after swimming and the watchdog /home — recycling the pass to escape');
      onFatal(5);
      /**
       * STOP. This return is load-bearing now and was not before.
       *
       * These fatal branches used to call process.exit, which never returns — so everything below was
       * unreachable by construction. With the decision handed to the caller, execution FALLS THROUGH
       * into the recovery this branch just gave up on, and the interval keeps firing every tick.
       * Measured over one simulated hour by adversarial review: 596 onFatal(5) calls and 596 /home
       * chats AFTER the first fatal for the water watcher, and 755 onFatal(6) plus 29 /home commands
       * sent INSIDE limbo for the stranded watcher — a dimension this file's own comment says /home
       * cannot escape. That is ~10 chat commands a minute at 6b6t, which is a mute, and ~800 error
       * lines an hour in the log at the moment it most needs reading.
       */
      stopSwim(); clearInterval(timer);
      return;
    }

    /**
     * PILLAR OUT: a builder in water is usually carrying hundreds of solid blocks, and one
     * air-placed in its own feet cell floats it up onto dry footing — the escape that works when
     * the bank is too tall to swim up and the /home warmup cancels from bobbing.
     */
    if (stuckFor >= PILLAR_AFTER_MS && !pillarTried) {
      pillarTried = true;
      const solid = bot.inventory.items().find((i) => PILLAR_BLOCKS.has(i.name));
      if (solid) {
        stopSwim();
        void (async () => {
          try {
            await bot.equip(solid, 'hand');
            const cell = new Vec3(Math.floor(feet.x), Math.floor(feet.y), Math.floor(feet.z));
            await bot.lookAt(cell.offset(0.5, 0.5, 0.5), true);
            bot.swingArm('right');
            bot._client.write('block_place', airPlaceFields(cell, 'up'));
            log.warn(`placed a ${solid.name} under our own feet to climb out of the water`);
          } catch (error) {
            log.warn(`pillar-out failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        })();
        return;
      }
    }

    if (stuckFor >= HOME_AFTER_MS) {
      stopSwim();
      if (!announcedHome) {
        announcedHome = true;
        log.warn('no shore reached by swimming — trying /home from the watchdog (the warmup may cancel while afloat)');
      }
      bot.chat(`/home ${homeName}`);
      return;
    }

    // Swim stage: face the nearest dry column and hold forward+jump. Re-aimed every tick of this
    // timer, because currents and geometry drift the line.
    const shore = shoreNear(bot);
    if (shore === null) return; // no land in range — the /home stage will have to do
    if (!swimming) {
      swimming = true;
      log.warn(`in water for ${Math.round(stuckFor / 1000)}s with the pass not reacting — swimming for shore (${Math.round(shore.distanceTo(feet))} blocks)`);
    }
    void bot.lookAt(shore.offset(0.5, 0.5, 0.5), true).catch(() => undefined);
    bot.setControlState('jump', true);
    bot.setControlState('forward', true);
  }, 5_000);

  return {
    dispose(): void {
      stopSwim();
      clearInterval(timer);
    },
  };
}

/**
 * Recycle a pass that has made no real progress for a long time, from OUTSIDE the main loop.
 *
 * The in-loop wedge watchdog has two structural blind spots: it only runs while FLYING, and it
 * only runs BETWEEN targets — a grounded bot hung inside a pathfinder await (the operator watched
 * one "vibrate in place" for twelve minutes with a spent elytra) never reaches either condition.
 * The drivers bump `progress.at` on every placement, break, confirm, and restock; this timer needs
 * nothing else from them, so it fires no matter where the hang lives. Ten minutes is deliberately
 * lax — a slow walking pass or a long restock trip must never be mistaken for a hang.
 */
/**
 * OFF THE BUILD IS A RECALL, NEVER A CLIMB.
 *
 * The 40k platform stands ~60 blocks above the ground beneath it. A bot that slips off it is not
 * lost in the ordinary sense — it knows exactly where it is and exactly where it should be — but
 * the route back up does not exist: there is nothing to path along, and asking the pathfinder to
 * find one burns its whole think budget before failing, every target, for the rest of the pass.
 * That is what "the bot fell and then could not move around the world" has been all night.
 *
 * /home is the right answer and the cheap one: it works from anywhere, it lands the bot at the
 * supply chest where its restocks start, and it costs a teleport cooldown rather than a pass.
 *
 * Generalised deliberately. This does not test for "fell off the platform" — it tests for "is not
 * where its work is", which also covers being knocked into a hole, wandering out of the site
 * chasing an unloaded cell, and a botched flight that ends somewhere far away. One recovery for
 * the whole class, rather than a new watchdog per way of getting lost.
 */
export function watchStranded(
  bot: Bot,
  homeName: string,
  site: { anchor: Vec3; buildY: number; radius: number },
  log: Logger,
  onFatal: FatalReporter = exitProcess,
): { dispose(): void } {
  /** How far below the build counts as "underneath it" rather than "working low on it". */
  const DROP_BELOW = 12;
  /** Held continuously before acting, so a descent or a jump is never mistaken for a fall. */
  const CONFIRM_MS = 8_000;
  /** The /home warmup is ~15s and cancels on movement; leave room for it plus the trip. */
  const RECALL_EVERY_MS = 120_000;
  /**
   * A FRESH SESSION DOES NOT KNOW WHERE IT IS YET.
   *
   * The client holds whatever position it logged in with until the server corrects it, and this
   * watchdog fired sixteen seconds after EVERY spawn on that stale reading — burning a /home, which
   * costs a ~10 minute teleport cooldown, at the start of every pass across seven bots. Exactly the
   * mistake this file keeps finding elsewhere: measuring the world before the world has answered.
   */
  const SETTLE_MS = 45_000;
  /**
   * Beyond this it is a DESYNC, not a fall. A bot reading "9,800,068 blocks from the site" has not
   * travelled there; it is holding a garbage position, and the pass's own displacement guard knows
   * how to re-sync. Recalling home on that reading only spends a cooldown to fix nothing.
   */
  const SANE_RADIUS = 10_000;

  let strandedSince: number | null = null;
  let lastRecallAt = 0;
  let recalls = 0;
  let settledAt = Date.now() + SETTLE_MS;
  // A reconnect starts the clock over — the new session's position is just as untrusted.
  // Named and removed in dispose(). It used to be an anonymous listener that dispose() left attached,
  // which is harmless when the process is about to die and a slow leak when it is not.
  const onSpawn = (): void => {
    settledAt = Date.now() + SETTLE_MS;
    strandedSince = null;
  };
  bot.on('spawn', onSpawn);

  const timer = setInterval(() => {
    const here = bot.entity?.position;
    if (!here) return;
    if (Date.now() < settledAt) return;

    const away = here.distanceTo(site.anchor);
    if (away > SANE_RADIUS) {
      /**
       * THIS IS USUALLY NOT A DESYNC — IT IS A DIFFERENT WORLD.
       *
       * 6b6t keeps a limbo server (presented as the End) in a restricted creative mode: real chunks,
       * vanilla flight, and NO ability to place or break anything. Players are kicked to it for all
       * sorts of reasons, the same way 2b2t drops people into a queue. A bot sent there is not
       * broken and not lost — it is in another dimension, where its coordinates have nothing to do
       * with the overworld site, which is why the distance reads in the millions.
       *
       * Everything the pass would try next is wasted there: /home does not bring it back, the
       * pathfinder has nowhere to go, and every placement silently fails, so the pass grinds until
       * a ten-minute stall watchdog notices. Ending now turns that into a reconnect, which is the
       * only thing that actually returns a bot to the world.
       */
      log.error(
        `${Math.round(away)} blocks from the site — this is not the build's world. ` +
          'Kicked to the limbo server (no placing, no breaking); reconnecting is the only way back',
      );
      onFatal(6);
      /**
       * STOP. This return is load-bearing now and was not before.
       *
       * These fatal branches used to call process.exit, which never returns — so everything below was
       * unreachable by construction. With the decision handed to the caller, execution FALLS THROUGH
       * into the recovery this branch just gave up on, and the interval keeps firing every tick.
       * Measured over one simulated hour by adversarial review: 596 onFatal(5) calls and 596 /home
       * chats AFTER the first fatal for the water watcher, and 755 onFatal(6) plus 29 /home commands
       * sent INSIDE limbo for the stranded watcher — a dimension this file's own comment says /home
       * cannot escape. That is ~10 chat commands a minute at 6b6t, which is a mute, and ~800 error
       * lines an hour in the log at the moment it most needs reading.
       */
      clearInterval(timer);
      return;
    }

    const fellBelow = here.y < site.buildY - DROP_BELOW;
    const wanderedOff = away > site.radius;
    if (!fellBelow && !wanderedOff) {
      strandedSince = null;
      recalls = 0;
      return;
    }

    const now = Date.now();
    strandedSince = strandedSince ?? now;
    if (now - strandedSince < CONFIRM_MS) return;
    if (now - lastRecallAt < RECALL_EVERY_MS) return;
    lastRecallAt = now;
    recalls += 1;
    /**
     * Say when the recall is not working. bot_3 sat 16 blocks under the build re-sending /home
     * every two minutes for twelve minutes; the teleport was refused (cooldown) and the watchdog
     * had no idea, so it just kept asking. Three failures means something else is wrong.
     */
    if (recalls > 3) {
      /**
       * GIVE THE PASS UP RATHER THAN SWIM FOR TEN MINUTES.
       *
       * Warning about it was not enough. A canary fell 80 blocks off a walkway into the water below
       * the site, /home failed to retrieve it, and it swam until the stall watchdog gave up ten
       * minutes later — a whole pass, and 7,569 cells, lost to one misstep. Exiting hands the loop a
       * clean restart: a fresh session rejoins at the home point in about forty-five seconds, which
       * is the difference between a fall costing a minute and costing a pass.
       *
       * Exit 7 is distinct from the limbo exit 6 so the two are separable in the logs.
       */
      log.error(
        `still off the build after ${recalls} recalls — /home is not rescuing this bot ` +
          '(teleport cooldown, or the home itself is off the build). Ending the pass so the loop ' +
          'can rejoin cleanly instead of burning it here',
      );
      onFatal(7);
      /**
       * STOP. This return is load-bearing now and was not before.
       *
       * These fatal branches used to call process.exit, which never returns — so everything below was
       * unreachable by construction. With the decision handed to the caller, execution FALLS THROUGH
       * into the recovery this branch just gave up on, and the interval keeps firing every tick.
       * Measured over one simulated hour by adversarial review: 596 onFatal(5) calls and 596 /home
       * chats AFTER the first fatal for the water watcher, and 755 onFatal(6) plus 29 /home commands
       * sent INSIDE limbo for the stranded watcher — a dimension this file's own comment says /home
       * cannot escape. That is ~10 chat commands a minute at 6b6t, which is a mute, and ~800 error
       * lines an hour in the log at the moment it most needs reading.
       */
      clearInterval(timer);
      return;
    }

    log.warn(
      fellBelow
        ? `${Math.round(site.buildY - here.y)} blocks below the build — recalling home rather than trying to climb back`
        : `${Math.round(here.distanceTo(site.anchor))} blocks from the site — recalling home rather than walking back`,
    );
    // Stand still: the warmup cancels on movement, and a bot that keeps walking never teleports.
    for (const control of ['forward', 'back', 'left', 'right', 'jump', 'sprint'] as const) {
      bot.setControlState(control, false);
    }
    bot.pathfinder?.setGoal(null);
    bot.chat(`/home ${homeName}`);
  }, 4_000);

  return {
    dispose(): void {
      clearInterval(timer);
      bot.removeListener('spawn', onSpawn);
    },
  };
}

export function watchStall(progress: { at: number }, log: Logger, stallMs = 600_000, onFatal: FatalReporter = exitProcess): { dispose(): void } {
  const timer = setInterval(() => {
    if (Date.now() - progress.at <= stallMs) return;
    log.error(
      `no placement, break, confirm, or restock for ${Math.round(stallMs / 60_000)} minutes — ` +
        'the pass is hung somewhere its own watchdogs cannot see; recycling',
    );
    // Same fall-through hazard as the others: process.exit never returned, so this
    // interval had no reason to stop itself. It does now, or it reports a stall every 15s forever.
    onFatal(8);
    clearInterval(timer);
  }, 15_000);
  return {
    dispose(): void {
      clearInterval(timer);
    },
  };
}

/**
 * Log one line per health DROP: how much, what the head and feet were inside (suffocation reads as
 * head-in-a-solid-block), and the nearest thing that could have done it. Heals are silent.
 */
export function watchDamage(bot: Bot, log: Logger): { dispose(): void } {
  let last = bot.health ?? 20;
  const onHealth = (): void => {
    const now = bot.health;
    const drop = last - now;
    last = now;
    if (drop < 0.5 || now <= 0) return;
    const feet = bot.entity.position;
    const headBlock = bot.blockAt(feet.offset(0, 1.4, 0))?.name ?? 'unloaded';
    const feetBlock = bot.blockAt(feet)?.name ?? 'unloaded';
    log.warn(
      `took ${drop.toFixed(1)} damage → health ${now.toFixed(1)}, food ${bot.food} — ` +
        `head in ${headBlock}, feet in ${feetBlock}, ${nearestThreat(bot)}, ${projectilesNearby(bot)}`,
    );
  };
  bot.on('health', onHealth);
  return {
    dispose(): void {
      bot.off('health', onHealth);
    },
  };
}
