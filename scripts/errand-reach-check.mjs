/**
 * READ-ONLY: can this account actually reach its site chests?
 *
 * bot_7 stalled at Egypt 7 blocks from the chest holding its spare elytra, unable to path
 * there in 90 seconds, from its position AND after a /home. Before asking the operator to intervene,
 * find out whether that is a short-budget problem (fixable by us) or a walled-in problem (theirs).
 *
 * Places nothing, breaks nothing, sets no home. Reports distances, block names and booleans only —
 * never coordinates.
 */
import pathfinderPackage from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';

import { loadConfig } from '../dist/config.js';
import { connectionForAccount } from '../dist/fleet/connection.js';
import { renderCommand } from '../dist/fleet/bootstrap.js';
import { Logger } from '../dist/logger.js';
import { connectWithRetry } from '../dist/session.js';
import { loadBuildFile } from '../dist/plan/buildfile.js';

const { Movements, goals } = pathfinderPackage;

const ACCOUNT = process.argv[2] ?? 'bot_7';
const SITE = process.env['STASH_BUILD_FILE'] ?? 'sites/melonbank-stash-40k-a.build.json';
const HOME_NAME = (process.env['STASH_HOME_NAME'] ?? 'stash').trim();
const WALK_MS = Number(process.env['REACH_WALK_MS'] ?? 300_000);
const config = loadConfig();
const log = new Logger('reach', config.logLevel);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const placement = loadBuildFile(SITE);
const targets = [
  ['gear', placement.gearChest],
  ['supply', placement.supplyChest],
  ['block', placement.blockChest],
  ['lantern', placement.lanternChest],
].filter(([, v]) => v !== null).map(([name, v]) => [name, new Vec3(v.x, v.y, v.z)]);

const session = await connectWithRetry(connectionForAccount(config, ACCOUNT, log), log.child(ACCOUNT));
const bot = session.bot;
await sleep(10_000);

const report = (when) => {
  const feet = bot.entity.position;
  const list = targets.map(([name, pos]) => `${name} ${Math.round(pos.distanceTo(feet))}`).join(', ');
  log.info(`${when}: on-ground=${bot.entity.onGround} health=${Math.round(bot.health)} — chest distances: ${list}`);
};
report('on login');

/** What is actually around the bot — the difference between "walled in" and "just needs longer". */
const surroundings = () => {
  const feet = bot.entity.position.floored();
  const names = [];
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const at = bot.blockAt(feet.offset(dx, 0, dz));
    const above = bot.blockAt(feet.offset(dx, 1, dz));
    names.push(`${dx},${dz}:${at?.name ?? '?'}/${above?.name ?? '?'}`);
  }
  const head = bot.blockAt(feet.offset(0, 1, 0))?.name ?? '?';
  const floor = bot.blockAt(feet.offset(0, -1, 0))?.name ?? '?';
  const sky = bot.blockAt(feet.offset(0, 3, 0))?.name ?? '?';
  log.info(`standing on ${floor}, head in ${head}, 3 above ${sky} — sides ${names.join(' ')}`);
};
surroundings();

// Recall first: the build loop always starts from home, so that is the trip that matters.
log.info('recalling home to test the trip the build pass actually makes');
bot.chat(renderCommand({ kind: 'home', name: HOME_NAME }));
await sleep(25_000);
report('after /home');
surroundings();

const [nearestName, nearestPos] = targets
  .map((t) => [t[0], t[1], t[1].distanceTo(bot.entity.position)])
  .sort((a, b) => a[2] - b[2])[0] ?? [];
if (nearestPos === undefined) { log.error('site file lists no chests'); session.stop('no chests'); process.exit(1); }

const movements = new Movements(bot);
movements.canDig = false;
bot.pathfinder.setMovements(movements);
bot.pathfinder.thinkTimeout = 20_000;
log.info(`walking to the ${nearestName} chest with a ${Math.round(WALK_MS / 1000)}s budget (the pass allows 30-90s)`);
const startedAt = Date.now();
try {
  await Promise.race([
    bot.pathfinder.goto(new goals.GoalNear(nearestPos.x, nearestPos.y, nearestPos.z, 2)),
    sleep(WALK_MS),
  ]);
} catch (error) {
  log.warn(`pathfinder refused: ${error.message}`);
}
bot.pathfinder.setGoal(null);
await sleep(2_000);

const left = Math.round(nearestPos.distanceTo(bot.entity.position));
const took = Math.round((Date.now() - startedAt) / 1000);
report('after the walk');
surroundings();
if (left <= 3) {
  log.info(`REACHABLE — got to the ${nearestName} chest in ${took}s. The pass just needed a longer walk budget; no operator action required.`);
} else {
  log.error(`STILL ${left} BLOCKS SHORT after ${took}s with a ${Math.round(WALK_MS / 1000)}s budget — this is not a timeout, the bot cannot get there. Operator has to open a path or move the chest.`);
}
session.stop('reach check done');
process.exit(left <= 3 ? 0 : 1);
