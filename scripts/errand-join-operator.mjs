/**
 * Send an account to wherever the operator is standing, then PIN it there.
 *
 * The only teleport route that exists on 6b6t is the bot asking and the operator accepting: /tpa,
 * then /tpy from the operator's side. There is no pull command. This errand is for accounts that
 * are NOT stuck in the spawn square — from open world the request goes through, so the whole arc is
 * request, arrive, claim the bed, set home.
 *
 * The bed comes FIRST once we land, on the operator's instruction and for a reason attempt 3 paid
 * for: a bot that dies before its respawn point moves is back at spawn and the trip is wasted.
 * /sethome sits on a multi-minute cooldown; a bed click has none.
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
import { watchForTeleportRequests } from '../dist/operatortp.js';
import { looksLikePlayerChat } from '../dist/worldstate.js';
import { loadBuildFile } from '../dist/plan/buildfile.js';

const { Movements, goals } = pathfinderPackage;

const ACCOUNT = process.argv[2] ?? 'bot_7';
const HOME_NAME = (process.env['STASH_HOME_NAME'] ?? 'stash').trim();
const TRIES = Number(process.env['TPA_TRIES'] ?? 20);
const GAP_MS = Number(process.env['TPA_GAP_MS'] ?? 45_000);
const config = loadConfig();
const log = new Logger('join', config.logLevel);
const operator = (process.env['OPERATOR_IGN'] ?? '').trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** The site tells us where the chests are, so the home can be set where restocks begin. */
const placement = loadBuildFile(process.env['STASH_BUILD_FILE'] ?? './sites/build.json');
const session = await connectWithRetry(connectionForAccount(config, ACCOUNT, log), log.child(ACCOUNT));
const bot = session.bot;

let deaths = 0;
bot.on('death', () => { deaths += 1; log.warn(`DIED (${deaths})`); });
const watch = watchForTeleportRequests(bot, [operator], log);
/** Server chatter about teleports carries no coordinates and is the only way to see a refusal. */
const replies = (message) => {
  const line = String(message).trim();
  if (looksLikePlayerChat(line)) return;
  if (/teleport|spawn area|cooldown|wait \d|home set|no such|unknown command/i.test(line)) {
    log.info(`server: ${line.slice(0, 160)}`);
  }
};
bot.on('messagestr', replies);

await sleep(8_000);
const start = bot.entity.position.clone();
const travelled = () => Math.round(bot.entity.position.distanceTo(start));
log.info(`online — asking ${operator} for a teleport (ACCEPT WITH /tpy ${ACCOUNT})`);

// ---- Stage 1: the ask ---------------------------------------------------------------------------
/**
 * SKIP_TPA=1 when the bot is ALREADY standing with the operator.
 *
 * The arrival test below wants a 1,000-block jump, which is right for a cross-world teleport and
 * wrong for the case that actually turned up: the bot was already on the supply platform beside the
 * operator, the teleport moved it ~0 blocks, and the errand kept asking for a teleport it had
 * already had. Nothing downstream — bed, home — needs a journey to have happened.
 */
let arrived = process.env['SKIP_TPA'] === '1';
if (arrived) log.info('SKIP_TPA — treating the bot as already with the operator');

/**
 * HOME_FIRST=1 — GET OUT OF SPAWN BEFORE ASKING FOR ANYTHING.
 *
 * 6b6t refuses /tpa anywhere inside the 5000x5000 spawn area ("You are not allowed to teleport
 * while in the ... spawn area"), so a bot that died and respawned at spawn cannot ask the operator
 * for a lift — every one of the twenty asks is refused for the same reason. /home has no such
 * restriction and works from anywhere, so a bot with a home can walk itself out of the problem and
 * only then ask for the ride to wherever it is actually needed.
 */
if (!arrived && process.env['HOME_FIRST'] === '1') {
  log.info(`recalling /home ${HOME_NAME} first — /tpa is refused inside the spawn area`);
  bot.chat(renderCommand({ kind: 'home', name: HOME_NAME }));
  await sleep(15_000);
  // The client keeps the position it teleported FROM until the server corrects it.
  bot.setControlState('forward', true); await sleep(700); bot.setControlState('forward', false);
  await sleep(600);
  bot.setControlState('back', true); await sleep(700); bot.setControlState('back', false);
  await sleep(2_000);
  log.info(`recall moved the bot ${travelled()} blocks`);
}
for (let attempt = 1; attempt <= TRIES && !arrived; attempt += 1) {
  bot.chat(renderCommand({ kind: 'tpa', target: operator }));
  log.info(`> /tpa ${operator} (ask ${attempt} of ${TRIES})`);
  for (let tick = 0; tick * 2_000 < GAP_MS && !arrived; tick += 1) {
    await sleep(2_000);
    // A teleport across the world is unmistakable; nothing else moves an idle bot 1,000 blocks.
    if (travelled() > 1_000) {
      await sleep(4_000);
      arrived = true;
      log.info(`TELEPORT LANDED — moved ${travelled()} blocks from where it started`);
    }
  }
}
if (!arrived) {
  log.error('no teleport landed — the operator never accepted, or the request never arrived');
  bot.off('messagestr', replies); watch.dispose(); session.stop('tpa never landed'); process.exit(1);
}

// ---- Stage 2: the bed, immediately --------------------------------------------------------------
/**
 * FORCE A POSITION SYNC FIRST. This account's client position lied by 25 MILLION blocks on
 * 2026-08-11 — it reported the old site while standing at the new one, which made a 7-block walk to
 * a chest unpathable, a /home look like it did nothing, and a reach check nonsense. A step forward
 * and back makes the server correct us before anything measures or paths from where we think we are.
 */
bot.setControlState('forward', true);
await sleep(1_000);
bot.setControlState('forward', false);
await sleep(2_000);
bot.setControlState('back', true);
await sleep(1_000);
bot.setControlState('back', false);
await sleep(3_000);
log.info('position re-synced with the server before pathing');

const movements = new Movements(bot);
movements.canDig = false;
bot.pathfinder.setMovements(movements);
bot.pathfinder.thinkTimeout = 4_000;

const feet = bot.entity.position;
const origin = new Vec3(Math.floor(feet.x), Math.floor(feet.y), Math.floor(feet.z));
let bed = null;
outer: for (let r = 0; r <= 32; r += 1) {
  for (let dx = -r; dx <= r; dx += 1) {
    for (let dz = -r; dz <= r; dz += 1) {
      if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
      for (let dy = -6; dy <= 6; dy += 1) {
        const block = bot.blockAt(origin.offset(dx, dy, dz));
        if (block && block.name.endsWith('_bed')) { bed = block; break outer; }
      }
    }
  }
}
let bedClaimed = false;
if (bed === null) {
  log.warn('no bed within 32 blocks of the landing spot — respawn point NOT moved');
} else {
  log.info(`found a ${bed.name} ${Math.round(bed.position.distanceTo(feet))} blocks away — walking over`);
  try {
    await Promise.race([
      bot.pathfinder.goto(new goals.GoalNear(bed.position.x, bed.position.y, bed.position.z, 2)),
      sleep(30_000),
    ]);
  } catch { /* judged by the click */ }
  bot.pathfinder.setGoal(null);
  const listener = (text) => { if (/respawn point set|spawn point set/i.test(String(text))) bedClaimed = true; };
  bot.on('messagestr', listener);
  for (let attempt = 1; attempt <= 5 && !bedClaimed; attempt += 1) {
    await bot.lookAt(bed.position.offset(0.5, 0.5, 0.5), true).catch(() => undefined);
    await bot.activateBlock(bed).catch((e) => log.warn(`bed click failed: ${e.message}`));
    await sleep(3_000);
  }
  bot.off('messagestr', listener);
  /**
   * GET OUT OF THE BED. At night a right-click does not just set the spawn point, it puts the bot
   * IN the bed — which is fine for the respawn (entering it is what sets the point, so a missing
   * "respawn point set" line at night means success, not failure) and useless for everything after:
   * a sleeping bot cannot walk to a chest or pick up a dropped elytra.
   */
  if (bot.isSleeping) {
    log.info('the bed put it to sleep (so the respawn point IS set) — waking up');
    await bot.wake().catch((e) => log.warn(`could not wake: ${e.message}`));
    await sleep(2_000);
  }
  log.info(
    bedClaimed
      ? 'RESPAWN POINT SET — deaths now land here, not at spawn'
      : 'no confirmation line, but if it slept the point is set anyway',
  );
}

/**
 * WALK TO THE CHEST BEFORE SETTING HOME.
 *
 * Claiming the bed means standing AT the bed, and setting the home there put every bot's recall 7-11
 * blocks from the chests — across the one-block ledge that keeps defeating the pathfinder. The bots
 * then piled up on the beds between failed restock trips ("some of the bots are on the 3 beds placed
 * here"), which is not what the operator asked for: "its home should be on the build supply platform".
 * The bed still sets the RESPAWN point; the HOME belongs at the chests, where every restock begins.
 */
{
  const chestSpot = placement.supplyChest ?? placement.blockChest ?? null;
  if (chestSpot !== null) {
    const target = new Vec3(chestSpot.x, chestSpot.y, chestSpot.z);
    const away = () => Math.round(target.distanceTo(bot.entity.position));
    if (away() > 3) {
      log.info(`walking to the supply chest before setting home (${away()} blocks)`);
      try {
        await Promise.race([
          bot.pathfinder.goto(new goals.GoalNear(target.x, target.y, target.z, 2)),
          sleep(120_000),
        ]);
      } catch (error) {
        log.warn(`could not reach the chest: ${error.message}`);
      }
      bot.pathfinder.setGoal(null);
      await sleep(2_000);
    }
    if (away() > 5) {
      log.warn(`still ${away()} blocks from the chest — setting home here rather than not at all`);
    } else {
      log.info(`standing ${away()} blocks from the chest — setting home where the restocks start`);
    }
  }
}

/**
 * Stage 3: the home, on the SUPPLY PLATFORM where we now stand.
 *
 * This is where the home belongs (operator, 2026-08-11): the build sits ~20 blocks off the ground,
 * so a home out on the build strands a bot with a worn elytra — it cannot walk to the chests because
 * there is nothing to walk across. A home AT the chests means every restock trip starts beside them.
 *
 * delhome AND sethome every round, not one delhome up front. 6b6t will not overwrite an existing
 * home, and a delhome refused by the teleport cooldown — which is guaranteed here, we just
 * teleported in — makes every later sethome bounce off a home that was never deleted. That failed
 * silently 25 times on bot_2 before the reply logging showed it.
 */
log.info('setting the home HERE, on the supply platform — cooldowns run to ~10 minutes');
let homeSet = false;
/**
 * Use the SHARED matcher, not a hand-rolled regex. `/home set|set your home/` missed 6b6t's actual
 * confirmation on 2026-08-11: the home WAS set and the errand kept asking for another seven minutes,
 * because the only evidence it accepted was wording the server does not use.
 */
const homeListener = (text) => { if (looksLikeHomeSet(String(text))) homeSet = true; };
for (let round = 1; round <= 20 && !homeSet; round += 1) {
  bot.chat(renderCommand({ kind: 'delhome', name: HOME_NAME }));
  log.info(`> /delhome ${HOME_NAME} (round ${round} of 20)`);
  await sleep(15_000);
  bot.on('messagestr', homeListener);
  bot.chat(renderCommand({ kind: 'sethome', name: HOME_NAME }));
  log.info(`> /sethome ${HOME_NAME} (round ${round} of 20)`);
  for (let tick = 0; tick < 15 && !homeSet; tick += 1) await sleep(2_000);
  bot.off('messagestr', homeListener);
  if (!homeSet) await sleep(15_000);
}
log.info(homeSet ? 'HOME SET — the bot can recall here' : 'home never confirmed; the bed is the failsafe');

log.info(`done — bed=${bedClaimed} home=${homeSet} deaths=${deaths}`);
bot.off('messagestr', replies);
watch.dispose();
session.stop('join done');
process.exit(bedClaimed || homeSet ? 0 : 1);
