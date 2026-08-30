/**
 * Confirmed-sethome errand for an account that is standing at the 40k site with NO home: the
 * delhome went through and the sethome ran into the unranked ~10-minute home-family cooldown, so
 * this asks patiently — once a minute, for up to twenty minutes — until the server's own reply
 * confirms the home exists. Refuses to set a home anywhere except beside the new supply chest.
 * No coordinates are logged; distances only.
 */
import { Vec3 } from 'vec3';
import pathfinderPackage from 'mineflayer-pathfinder';

import { loadConfig } from '../dist/config.js';
import { connectionForAccount } from '../dist/fleet/connection.js';
import { looksLikeHomeSet, renderCommand } from '../dist/fleet/bootstrap.js';
import { canonicalHomeSpot } from '../dist/fleet/rehome.js';
import { HoverPilot } from '../dist/flight/hover.js';
import { Logger } from '../dist/logger.js';
import { loadBuildFile } from '../dist/plan/buildfile.js';
import { connectWithRetry } from '../dist/session.js';

const { Movements, goals } = pathfinderPackage;
const { GoalBlock } = goals;

const ACCOUNT = 'bot_3';
const config = loadConfig();
const log = new Logger('sethome', config.logLevel);
const homeName = (process.env['STASH_HOME_NAME'] ?? 'stash').trim();
const placement = loadBuildFile(process.env['STASH_BUILD_FILE'] ?? './sites/melonbank-stash-40k-a.build.json');
const chest = new Vec3(placement.supplyChest.x, placement.supplyChest.y, placement.supplyChest.z);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const session = await connectWithRetry(connectionForAccount(config, ACCOUNT, log), log.child(ACCOUNT));
const bot = session.bot;
const fail = (why) => { log.error(why); session.stop('sethome errand failed'); process.exit(1); };
bot.on('death', () => fail('the bot DIED mid-errand'));
await sleep(8_000);

const away = bot.entity.position.distanceTo(chest);
if (away > 250) fail(`${Math.round(away)} blocks from the new chest — refusing to set a home here`);

// Stand exactly on the canonical spot so every account converges on the same block.
const pilot = new HoverPilot(bot, log.child('pilot'));
const spot = canonicalHomeSpot(bot, pilot, chest);
if (spot === null) fail('no open-sky column near the chest to call home');
const standing = bot.entity.position;
if (Math.floor(standing.x) !== spot.x || Math.floor(standing.z) !== spot.z) {
  try {
    const movements = new Movements(bot);
    movements.canDig = false;
    bot.pathfinder.setMovements(movements);
    bot.pathfinder.thinkTimeout = 4_000;
    await Promise.race([
      bot.pathfinder.goto(new GoalBlock(spot.x, spot.y, spot.z)),
      sleep(20_000).then(() => { throw new Error('walk to the home spot timed out'); }),
    ]);
  } catch (error) {
    bot.pathfinder.setGoal(null);
    fail(`could not stand on the home spot: ${error.message}`);
  }
}

let confirmed = false;
const listener = (text) => { if (looksLikeHomeSet(String(text), homeName)) confirmed = true; };
bot.on('messagestr', listener);
for (let attempt = 1; attempt <= 20 && !confirmed; attempt += 1) {
  const c = renderCommand({ kind: 'sethome', name: homeName });
  log.info(`> ${c} (attempt ${attempt} of 20)`);
  bot.chat(c);
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && !confirmed) await sleep(250);
  if (!confirmed) await sleep(45_000);
}
bot.off('messagestr', listener);
if (!confirmed) fail('sethome never confirmed in twenty minutes — the account still has NO HOME');
log.info('HOME CONFIRMED beside the 40k supply chest');
session.stop('sethome errand complete');
process.exit(0);
