/**
 * Get an account OUT of the spawn square and PIN it at Egypt, in one session.
 *
 * Attempt 3 proved the rocket-elytra escape works (4,495 blocks past the boundary) and then threw
 * it all away: the bot died ~7s after landing, respawned at spawn, and the operator's accept hit a
 * corpse ("teleport failed"). The lesson is that an escape is worthless until the RESPAWN POINT
 * moves. So this errand front-loads the bed — operator's call, and the right one: /sethome carries a
 * multi-minute cooldown on an unranked account, a bed click carries none.
 *
 * Order of operations, cheapest first:
 *   1. PULL   — the operator sends /tpahere from Egypt and we accept. Free: no kit, no flight, no
 *               rockets, no death. Also try /tpa outbound in case the square only blocks one way.
 *   2. BED    — the instant we are out, claim the bed. Deaths stop resetting the whole campaign.
 *   3. HOME   — only then the patient delhome/sethome dance, which may sit on cooldown for minutes.
 *
 * Coordinates are never logged: booleans, distances, and block names only.
 */
import pathfinderPackage from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';

import { loadConfig } from '../dist/config.js';
import { connectionForAccount } from '../dist/fleet/connection.js';
import { renderCommand } from '../dist/fleet/bootstrap.js';
import { Logger } from '../dist/logger.js';
import { connectWithRetry } from '../dist/session.js';
import { watchForTeleportRequests } from '../dist/operatortp.js';
import { looksLikePlayerChat } from '../dist/worldstate.js';

const { Movements, goals } = pathfinderPackage;

const ACCOUNT = process.argv[2] ?? 'bot_3';
const BOUNDARY = 2_500;
const HOME_NAME = (process.env['STASH_HOME_NAME'] ?? 'stash').trim();
const PULL_MINUTES = Number(process.env['PULL_MINUTES'] ?? 25);
const config = loadConfig();
const log = new Logger('egypt', config.logLevel);
const operator = (process.env['OPERATOR_IGN'] ?? '').trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const session = await connectWithRetry(connectionForAccount(config, ACCOUNT, log), log.child(ACCOUNT));
const bot = session.bot;

let deaths = 0;
bot.on('death', () => { deaths += 1; log.warn(`DIED (${deaths}) — respawn puts it back at spawn until the bed is claimed`); });

const insideSpawn = () => {
  const p = bot.entity.position;
  return Math.max(Math.abs(p.x), Math.abs(p.z)) <= BOUNDARY + 50;
};
/** Distance from world origin — a radius, never a position. Safe to log, and the only escape proof. */
const radius = () => Math.round(Math.max(Math.abs(bot.entity.position.x), Math.abs(bot.entity.position.z)));

/** Hold still for 5s and require the reading to stop moving: this account's position has lied before. */
async function stableRadius() {
  let last = null;
  for (let i = 0; i < 6; i += 1) {
    const now = radius();
    if (last !== null && Math.abs(now - last) < 2) return now;
    last = now;
    await sleep(1_000);
  }
  return radius();
}

await sleep(10_000);
log.info(`state: inside-spawn=${insideSpawn()} radius=${await stableRadius()} health=${Math.round(bot.health)} food=${bot.food}`);

/**
 * Accept BOTH request shapes. The shared watcher only knows "<name> wants to teleport to you" —
 * the /tpa form. A /tpahere pull is worded differently, and we do not have that wording captured,
 * so this matches the instruction line instead, which the server prints for every request kind and
 * which no player chat line can imitate (the chat gate still applies, and the name must be allowed).
 */
const watch = watchForTeleportRequests(bot, [operator], log);
let lastAcceptAt = 0;
const acceptInstruction = (message) => {
  const line = String(message).trim();
  if (looksLikePlayerChat(line)) return;
  const match = /^Type \/tpy ([A-Za-z0-9_]{3,16}) to accept\b/.exec(line);
  if (!match || match[1].toLowerCase() !== operator.toLowerCase()) return;
  if (Date.now() - lastAcceptAt < 3_000) return;
  lastAcceptAt = Date.now();
  log.info(`pull request from ${match[1]} — accepting`);
  bot.chat(renderCommand({ kind: 'tpy', target: match[1] }));
};
bot.on('message', acceptInstruction);

/** Server replies about teleporting carry no coordinates and are the only way to learn the rules. */
const replies = (message) => {
  const line = String(message).trim();
  if (looksLikePlayerChat(line)) return;
  if (/teleport|spawn area|cooldown|wait \d|home/i.test(line)) log.info(`server: ${line.slice(0, 160)}`);
};
bot.on('messagestr', replies);

// ---- Stage 1: get out of the square -------------------------------------------------------------
log.info(`waiting for the operator's /tpahere from Egypt (auto-accept armed) — also trying /tpa outbound, ${PULL_MINUTES} min`);
let out = !insideSpawn();
for (let minute = 1; minute <= PULL_MINUTES && !out; minute += 1) {
  if (insideSpawn()) {
    bot.chat(renderCommand({ kind: 'tpa', target: operator }));
    log.info(`> /tpa ${operator} (try ${minute} of ${PULL_MINUTES}) — accept it, or send /tpahere ${ACCOUNT}`);
  }
  for (let tick = 0; tick < 30 && !out; tick += 1) {
    await sleep(2_000);
    if (!insideSpawn()) {
      const held = await stableRadius();
      // A death respawn also jumps the position, but always lands back INSIDE the square.
      if (!insideSpawn()) { out = true; log.info(`OUT of the spawn square — radius ${held}`); }
    }
  }
}
if (!out) {
  log.error('never left the spawn square — the pull did not land; rerun after the operator retries');
  bot.off('message', acceptInstruction); bot.off('messagestr', replies); watch.dispose();
  session.stop('pull failed'); process.exit(1);
}

// ---- Stage 2: the bed, immediately --------------------------------------------------------------
await sleep(3_000);
const movements = new Movements(bot);
movements.canDig = false;
bot.pathfinder.setMovements(movements);
bot.pathfinder.thinkTimeout = 4_000;

async function claimBed() {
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
  if (bed === null) { log.warn('no bed within 32 blocks — respawn point NOT moved'); return false; }
  log.info(`found a ${bed.name} ${Math.round(bed.position.distanceTo(feet))} blocks away — walking over`);
  try {
    await Promise.race([
      bot.pathfinder.goto(new goals.GoalNear(bed.position.x, bed.position.y, bed.position.z, 2)),
      sleep(30_000),
    ]);
  } catch { /* judged by the click */ }
  bot.pathfinder.setGoal(null);
  let set = false;
  const listener = (text) => { if (/respawn point set|spawn point set/i.test(String(text))) set = true; };
  bot.on('messagestr', listener);
  for (let attempt = 1; attempt <= 5 && !set; attempt += 1) {
    await bot.lookAt(bed.position.offset(0.5, 0.5, 0.5), true).catch(() => undefined);
    await bot.activateBlock(bed).catch((e) => log.warn(`bed click failed: ${e.message}`));
    await sleep(3_000);
  }
  bot.off('messagestr', listener);
  log.info(set ? 'RESPAWN POINT SET at the Egypt bed — deaths no longer reset the escape' : 'clicked the bed but saw no confirmation; it may still have taken');
  return set;
}
const bedClaimed = await claimBed();

// ---- Stage 3: the home, patiently ---------------------------------------------------------------
log.info(`starting the home dance (bed=${bedClaimed ? 'claimed' : 'unconfirmed'}) — cooldowns here run to several minutes`);
bot.chat(renderCommand({ kind: 'delhome', name: HOME_NAME }));
await sleep(20_000);
let homeSet = false;
const homeListener = (text) => { if (/home set|set your home|home .*set/i.test(String(text))) homeSet = true; };
bot.on('messagestr', homeListener);
for (let attempt = 1; attempt <= 20 && !homeSet; attempt += 1) {
  bot.chat(renderCommand({ kind: 'sethome', name: HOME_NAME }));
  log.info(`> /sethome ${HOME_NAME} (attempt ${attempt} of 20)`);
  for (let tick = 0; tick < 30 && !homeSet; tick += 1) await sleep(2_000);
}
bot.off('messagestr', homeListener);
log.info(homeSet ? 'HOME SET at Egypt — the bot can recall here' : 'home never confirmed; the bed is the failsafe');

log.info(`done — inside-spawn=${insideSpawn()} radius=${radius()} bed=${bedClaimed} home=${homeSet} deaths=${deaths}`);
bot.off('message', acceptInstruction);
bot.off('messagestr', replies);
watch.dispose();
session.stop('egypt landing done');
process.exit(bedClaimed || homeSet ? 0 : 1);
