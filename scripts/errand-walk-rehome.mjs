/**
 * Move an account's home OFF a bad spot by walking to a good one, on foot, with patience.
 *
 * bot_2's bootstrap home landed beside open water 81 blocks from the supply chest, and
 * every recall dropped it back in the drink: swim, drown, die, repeat. The earlier rehome errand
 * failed for two reasons worth writing down — it assumed an elytra the account does not have, and
 * it capped the walk at 60 seconds, which is not enough for 81 blocks of anarchy terrain.
 *
 * So: recall, then WALK with a real budget, then verify we are actually beside the chest before
 * touching /sethome. Setting a home from the wrong spot is how this bot got cursed in the first
 * place, and on an unranked account every retry costs a ~10 minute teleport cooldown.
 *
 * Coordinates are never logged: distances, booleans and block names only.
 */
import pathfinderPackage from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';

import { loadConfig } from '../dist/config.js';
import { connectionForAccount } from '../dist/fleet/connection.js';
import { renderCommand, looksLikeHomeSet } from '../dist/fleet/bootstrap.js';
import { Logger } from '../dist/logger.js';
import { connectWithRetry } from '../dist/session.js';
import { loadBuildFile } from '../dist/plan/buildfile.js';
import { watchWater, watchDamage } from '../dist/damage.js';
import { looksLikePlayerChat } from '../dist/worldstate.js';

const { Movements, goals } = pathfinderPackage;

const ACCOUNT = process.argv[2] ?? 'bot_2';
const SITE = process.env['STASH_BUILD_FILE'] ?? 'sites/melonbank-stash-19k.build.json';
const HOME_NAME = (process.env['STASH_HOME_NAME'] ?? 'stash').trim();
const WALK_MS = Number(process.env['WALK_MS'] ?? 600_000);
const config = loadConfig();
const log = new Logger('rehome', config.logLevel);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const placement = loadBuildFile(SITE);
if (placement.supplyChest === null) { log.error('site file has no supplyChest to stand beside'); process.exit(1); }
const chest = new Vec3(placement.supplyChest.x, placement.supplyChest.y, placement.supplyChest.z);

const session = await connectWithRetry(connectionForAccount(config, ACCOUNT, log), log.child(ACCOUNT));
const bot = session.bot;
const damageWatch = watchDamage(bot, log.child('damage'));
/**
 * NO WATER WATCHDOG HERE, deliberately.
 *
 * watchWater exists to rescue a build pass that has fallen in and does not know it. This errand is
 * the opposite case: the account's home IS in the water, so swimming is the plan, not the accident.
 * Armed, the two fight and the watchdog wins — on 2026-08-11 it escalated mid-walk to /home (refused,
 * teleport cooldown), then tore the session down at 88 blocks from the chest, leaving the bad home
 * exactly where it was. The health floor below is the safety net instead: disconnecting in water
 * leaves the bot floating but ALIVE with its inventory, where drowning would scatter it.
 */
const HEALTH_FLOOR = Number(process.env['REHOME_HEALTH_FLOOR'] ?? 7);
const healthGuard = setInterval(() => {
  if (bot.health > 0 && bot.health < HEALTH_FLOOR) {
    log.error(`health fell to ${Math.round(bot.health)} — disconnecting alive rather than drowning`);
    clearInterval(healthGuard);
    damageWatch.dispose();
    session.stop('health floor');
    process.exit(6);
  }
}, 1_000);
let deaths = 0;
bot.on('death', () => { deaths += 1; log.warn(`DIED (${deaths}) — the watery home is exactly what this errand exists to fix`); });

/**
 * LOG WHAT THE SERVER SAYS. The first run of this errand fired 25 /sethome commands into silence
 * and reported "home never confirmed" without a single clue why — and the home really had not
 * moved, so the next recall dropped the bot 82 blocks from the chest, back beside the water that
 * drowned it. These replies carry no coordinates and are the only way to tell a cooldown from a
 * refusal from a command that needs its home deleted first.
 */
const replies = (message) => {
  const line = String(message).trim();
  if (looksLikePlayerChat(line)) return;
  if (/home|teleport|cooldown|wait \d|already|exists|permission|usage/i.test(line)) {
    log.info(`server: ${line.slice(0, 160)}`);
  }
};
bot.on('messagestr', replies);

const away = () => Math.round(bot.entity.position.distanceTo(chest));
const finish = (code, why) => {
  log.info(why);
  damageWatch.dispose(); clearInterval(healthGuard);
  session.stop('walk-rehome done');
  process.exit(code);
};

await sleep(10_000);
log.info(`online — ${away()} blocks from the supply chest, health ${Math.round(bot.health)}`);

// ---- Stage 1: recall, unless we are already close ------------------------------------------------
if (away() > 200) {
  log.info('too far to walk — recalling first');
  bot.chat(renderCommand({ kind: 'home', name: HOME_NAME }));
  for (let tick = 0; tick < 60 && away() > 200; tick += 1) await sleep(2_000);
  log.info(`after the recall — ${away()} blocks from the chest`);
}
if (away() > 200) finish(1, 'the recall never landed; nothing safe to do without it');

// ---- Stage 2: the walk, with a real budget -------------------------------------------------------
const movements = new Movements(bot);
movements.canDig = false;
movements.allowParkour = false;
movements.allowSprinting = false;
bot.pathfinder.setMovements(movements);
bot.pathfinder.thinkTimeout = 10_000;
log.info(`walking to the chest — ${away()} blocks out, budget ${Math.round(WALK_MS / 60_000)} min`);
try {
  await Promise.race([
    bot.pathfinder.goto(new goals.GoalNear(chest.x, chest.y, chest.z, 3)),
    sleep(WALK_MS),
  ]);
} catch (error) {
  log.warn(`pathfinder gave up: ${error.message}`);
}
bot.pathfinder.setGoal(null);
await sleep(3_000);

/**
 * VERIFY BEFORE SETTING. The whole failure this errand undoes was a home set from wherever the bot
 * happened to be standing. Four blocks is close enough that a recall lands on the chest's doorstep.
 */
if (away() > 5) finish(2, `still ${away()} blocks from the chest after the walk — refusing to set a home here`);
if (!bot.entity.onGround) finish(2, 'not standing on solid ground — refusing to set a home here');
log.info(`standing ${away()} blocks from the chest on solid ground — safe to rehome`);

/**
 * Stage 3: delhome AND sethome, together, every round.
 *
 * The previous shape sent one /delhome, waited 20s, then spent 25 minutes on /sethome alone. That
 * fails as silence whenever the delhome is the command that got refused — 6b6t will not overwrite an
 * existing home, so every later /sethome bounces off a home that was never deleted, and the log
 * shows 25 identical attempts with no reason given. Which is exactly what happened to this account:
 * its /delhome went out 19 seconds after a /home, inside the ~10 minute teleport cooldown.
 *
 * Sending both each round means whichever half is blocked simply gets retried, and the pair goes
 * through in the right order the moment the cooldown clears. Cheap, and it cannot deadlock.
 */
let homeSet = false;
/** Shared matcher — a hand-rolled regex missed the real confirmation once already. */
const homeListener = (text) => { if (looksLikeHomeSet(String(text))) homeSet = true; };
for (let round = 1; round <= 20 && !homeSet; round += 1) {
  bot.chat(renderCommand({ kind: 'delhome', name: HOME_NAME }));
  log.info(`> /delhome ${HOME_NAME} (round ${round} of 20)`);
  await sleep(15_000);
  // Only listen while the sethome reply is in flight, so a delhome confirmation cannot be mistaken
  // for one — both mention "home", and the difference decides whether this errand claims success.
  bot.on('messagestr', homeListener);
  bot.chat(renderCommand({ kind: 'sethome', name: HOME_NAME }));
  log.info(`> /sethome ${HOME_NAME} (round ${round} of 20, ${away()} blocks from the chest)`);
  for (let tick = 0; tick < 15 && !homeSet; tick += 1) await sleep(2_000);
  bot.off('messagestr', homeListener);
  if (!homeSet) await sleep(15_000);
}
bot.on('messagestr', homeListener); // re-attached so the shared cleanup below is unconditional
bot.off('messagestr', homeListener);
finish(homeSet ? 0 : 3, homeSet ? 'HOME SET beside the supply chest — the water loop is broken' : 'home never confirmed; the old watery home still stands');
