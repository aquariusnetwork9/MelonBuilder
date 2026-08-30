/**
 * Fused move-and-rehome errand, paranoid edition. The first attempts failed on three server
 * behaviours discovered the hard way: a dead account LOGS IN AT ITS DEATH POSITION and only then
 * respawns (so an early position read lies about where the bot will actually be), the unranked
 * home-family cooldown (~10 min) silently eats /sethome, and death appears to respawn at the
 * still-set OLD home. So: wait for the position to STABILISE before believing it, require the
 * arrival reading to hold for ten straight seconds, and give the sethome loop enough patience to
 * outlast a full cooldown. One session end to end. No coordinates logged; distances only.
 */
import { Vec3 } from 'vec3';

import { loadConfig } from '../dist/config.js';
import { connectionForAccount } from '../dist/fleet/connection.js';
import { looksLikeHomeSet, renderCommand } from '../dist/fleet/bootstrap.js';
import { Logger } from '../dist/logger.js';
import { loadBuildFile } from '../dist/plan/buildfile.js';
import { connectWithRetry } from '../dist/session.js';

const ACCOUNT = process.argv[2] ?? 'bot_3';
const config = loadConfig();
const log = new Logger('errand', config.logLevel);
const operator = (process.env['OPERATOR_IGN'] ?? '').trim();
const homeName = (process.env['STASH_HOME_NAME'] ?? 'stash').trim();
const placement = loadBuildFile(process.env['STASH_BUILD_FILE'] ?? './sites/melonbank-stash-40k-a.build.json');
const chest = new Vec3(placement.supplyChest.x, placement.supplyChest.y, placement.supplyChest.z);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const session = await connectWithRetry(connectionForAccount(config, ACCOUNT, log), log.child(ACCOUNT));
const bot = session.bot;
const fail = (why) => { log.error(why); session.stop('errand failed'); process.exit(1); };
bot.on('death', () => log.warn('the bot died mid-errand — the operator should clear whatever did it'));

// Believe the position only after it has stopped moving for five straight seconds.
const stablePosition = async (label) => {
  let last = bot.entity.position.clone();
  let stableSince = Date.now();
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    await sleep(1_000);
    const now = bot.entity.position;
    if (now.distanceTo(last) > 1) { last = now.clone(); stableSince = Date.now(); }
    if (Date.now() - stableSince >= 5_000) return now.clone();
  }
  fail(`position never stabilised (${label})`);
};

await sleep(10_000);
let here = await stablePosition('after join');
log.info(`stable at ${Math.round(here.distanceTo(chest))} blocks from the new chest, health ${bot.health}`);

if (here.distanceTo(chest) > 300) {
  const send = () => { const c = renderCommand({ kind: 'tpa', target: operator }); log.info('> ' + c); bot.chat(c); };
  send();
  const deadline = Date.now() + 900_000;
  let lastSend = Date.now();
  let arrivedAt = null;
  while (Date.now() < deadline) {
    await sleep(1_000);
    const near = bot.entity.position.distanceTo(chest) <= 300;
    if (near && arrivedAt === null) arrivedAt = Date.now();
    if (!near) arrivedAt = null;
    if (arrivedAt !== null && Date.now() - arrivedAt >= 10_000) break;
    if (Date.now() - lastSend > 60_000) { lastSend = Date.now(); send(); }
  }
  if (bot.entity.position.distanceTo(chest) > 300) {
    fail('never arrived (and stayed) within 300 of the new chest in 15 minutes');
  }
  log.info('arrived beside the new chest and the reading held for ten seconds');
}

/**
 * CLAIM THE BED FIRST — the operator placed one at the site, and one right-click sets the respawn
 * point (a daytime click works; no sleep needed). This is the fix for the death-bounce that
 * wrecked the first two attempts: with the bed claimed, dying here returns the bot HERE.
 */
const bedSearch = (() => {
  const origin = new Vec3(Math.floor(chest.x), Math.floor(chest.y), Math.floor(chest.z));
  for (let r = 0; r <= 24; r += 1) {
    for (let dx = -r; dx <= r; dx += 1) {
      for (let dz = -r; dz <= r; dz += 1) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        for (let dy = -4; dy <= 4; dy += 1) {
          const block = bot.blockAt(origin.offset(dx, dy, dz));
          if (block && block.name.endsWith('_bed')) return block;
        }
      }
    }
  }
  return null;
})();
if (bedSearch === null) {
  log.warn('no bed found within 24 of the chest — skipping the respawn claim (deaths still bounce away)');
} else {
  let respawnSet = false;
  const bedListener = (text) => { if (/respawn point set/i.test(String(text))) respawnSet = true; };
  bot.on('messagestr', bedListener);
  try {
    const { default: pathfinderPackage } = await import('mineflayer-pathfinder');
    const { Movements, goals } = pathfinderPackage;
    const movements = new Movements(bot);
    movements.canDig = false;
    bot.pathfinder.setMovements(movements);
    bot.pathfinder.thinkTimeout = 4_000;
    await Promise.race([
      bot.pathfinder.goto(new goals.GoalNear(bedSearch.position.x, bedSearch.position.y, bedSearch.position.z, 2)),
      sleep(20_000),
    ]);
    bot.pathfinder.setGoal(null);
    for (let attempt = 1; attempt <= 3 && !respawnSet; attempt += 1) {
      await bot.activateBlock(bedSearch).catch((e) => log.warn(`bed click failed: ${e.message}`));
      await sleep(3_000);
    }
  } finally {
    bot.off('messagestr', bedListener);
  }
  log.info(respawnSet ? 'RESPAWN POINT SET at the site bed' : 'bed clicked but no confirmation seen — continuing anyway');
}

// The home dance, with cooldown-scale patience. Delete first — this server will not overwrite.
log.info(`> /delhome ${homeName} (then the patient sethome loop)`);
bot.chat(renderCommand({ kind: 'delhome', name: homeName }));
await sleep(75_000);

let confirmed = false;
const listener = (text) => { if (looksLikeHomeSet(String(text))) confirmed = true; };
bot.on('messagestr', listener);
for (let attempt = 1; attempt <= 20 && !confirmed; attempt += 1) {
  if (bot.entity.position.distanceTo(chest) > 300) fail('drifted away from the chest mid-dance — aborting before homing the wrong spot');
  const c = renderCommand({ kind: 'sethome', name: homeName });
  log.info(`> ${c} (attempt ${attempt} of 20)`);
  bot.chat(c);
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && !confirmed) await sleep(250);
  if (!confirmed) await sleep(45_000);
}
bot.off('messagestr', listener);
if (!confirmed) fail('sethome never confirmed — the account may have NO home; do not disconnect it near mobs');
log.info('HOME CONFIRMED beside the 40k supply chest — safe to launch the block loop');
session.stop('errand complete');
process.exit(0);
