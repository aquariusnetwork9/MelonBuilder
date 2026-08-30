/**
 * Claim a bed: right-click the nearest bed to set this account's respawn point, so deaths stop
 * bouncing bots across the world. Scans around the bot's OWN position (after a forced movement
 * sync — this account's login position has lied before), walks over, clicks until the server says
 * "respawn point set". Account name is argv[2]. No coordinates logged; distances only.
 */
import pathfinderPackage from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';

import { loadConfig } from '../dist/config.js';
import { connectionForAccount } from '../dist/fleet/connection.js';
import { Logger } from '../dist/logger.js';
import { connectWithRetry } from '../dist/session.js';

const { Movements, goals } = pathfinderPackage;

const ACCOUNT = process.argv[2] ?? 'bot_3';
const config = loadConfig();
const log = new Logger('claimbed', config.logLevel);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const session = await connectWithRetry(connectionForAccount(config, ACCOUNT, log), log.child(ACCOUNT));
const bot = session.bot;
const fail = (why) => { log.error(why); session.stop('claimbed failed'); process.exit(1); };
await sleep(10_000);

// Force a position sync — a step forward and back makes the server correct any stale login read.
bot.setControlState('forward', true);
await sleep(1_000);
bot.setControlState('forward', false);
await sleep(2_000);
bot.setControlState('back', true);
await sleep(1_000);
bot.setControlState('back', false);
await sleep(3_000);

const feet = bot.entity.position;
const origin = new Vec3(Math.floor(feet.x), Math.floor(feet.y), Math.floor(feet.z));
let bed = null;
outer: for (let r = 0; r <= 32; r += 1) {
  for (let dx = -r; dx <= r; dx += 1) {
    for (let dz = -r; dz <= r; dz += 1) {
      if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
      for (let dy = -5; dy <= 5; dy += 1) {
        const block = bot.blockAt(origin.offset(dx, dy, dz));
        if (block && block.name.endsWith('_bed')) { bed = block; break outer; }
      }
    }
  }
}
if (bed === null) fail('no bed within 32 blocks of where the bot stands');
log.info(`found a ${bed.name} ${Math.round(bed.position.distanceTo(feet))} blocks away — walking over`);

try {
  const movements = new Movements(bot);
  movements.canDig = false;
  bot.pathfinder.setMovements(movements);
  bot.pathfinder.thinkTimeout = 4_000;
  await Promise.race([
    bot.pathfinder.goto(new goals.GoalNear(bed.position.x, bed.position.y, bed.position.z, 2)),
    sleep(30_000),
  ]);
} catch {
  /* judged by the click below */
}
bot.pathfinder.setGoal(null);

let respawnSet = false;
const listener = (text) => { if (/respawn point set/i.test(String(text))) respawnSet = true; };
bot.on('messagestr', listener);
for (let attempt = 1; attempt <= 4 && !respawnSet; attempt += 1) {
  await bot.lookAt(bed.position.offset(0.5, 0.5, 0.5), true).catch(() => undefined);
  await bot.activateBlock(bed).catch((e) => log.warn(`bed click failed: ${e.message}`));
  await sleep(3_000);
}
bot.off('messagestr', listener);
if (!respawnSet) {
  log.warn('clicked the bed but never saw "respawn point set" — it MAY still have taken silently');
} else {
  log.info('RESPAWN POINT SET at the site bed');
}
session.stop('claimbed done');
process.exit(0);
