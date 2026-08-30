/**
 * Put the bag back in the chests, so there is room to take gear OUT.
 *
 * A bot that fills its inventory with building material cannot pick up an elytra — and the gear
 * fetch answers that with "no inventory room to carry anything out" once per second, forever, with
 * no backoff. That hammered the kit chest at Egypt on 2026-08-11 until the loop was killed by hand.
 *
 * Material goes back where it belongs (quartz to the block chest, lanterns to the lantern chest,
 * anything else to the supply chest) rather than being dropped, so nothing is lost and the kit chest
 * stays uncontaminated. Food, tools, armour, elytra and totems are KEPT — those are what the bot
 * needs to survive the next pass.
 *
 * Coordinates are never logged: item names, counts and distances only.
 */
import pathfinderPackage from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';

import { loadConfig } from '../dist/config.js';
import { connectionForAccount } from '../dist/fleet/connection.js';
import { Logger } from '../dist/logger.js';
import { connectWithRetry } from '../dist/session.js';
import { loadBuildFile } from '../dist/plan/buildfile.js';

const { Movements, goals } = pathfinderPackage;

const ACCOUNT = process.argv[2] ?? 'bot_7';
const SITE = process.env['STASH_BUILD_FILE'] ?? 'sites/melonbank-stash-40k-a.build.json';
const config = loadConfig();
const log = new Logger('unload', config.logLevel);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Never deposit these — they are the bot's ability to survive and work. */
const KEEP = /^(.*_sword|.*_pickaxe|.*_axe|.*_shovel|.*_helmet|.*_chestplate|.*_leggings|.*_boots|elytra|totem_of_undying|firework_rocket|cooked_.*|golden_apple|enchanted_golden_apple|bread|.*_stew|shield)$/;

const placement = loadBuildFile(SITE);
const vec = (v) => (v === null ? null : new Vec3(v.x, v.y, v.z));

/**
 * DUMP_CHEST="x,y,z" sends everything to one empty box instead of sorting it home. The operator
 * supplied a dedicated empty chest for exactly this, which beats sorting: one trip, one container,
 * and no chance of burying the kit shulkers under building material.
 */
const dumpEnv = (process.env['DUMP_CHEST'] ?? '').trim();
const dump = dumpEnv.length > 0
  ? (() => { const [x, y, z] = dumpEnv.split(/[,\s]+/).map(Number); return new Vec3(x, y, z); })()
  : null;

const chests = dump !== null
  ? { dump }
  : {
      block: vec(placement.blockChest),
      lantern: vec(placement.lanternChest),
      supply: vec(placement.supplyChest),
    };
/** Which chest each item belongs in — material home, not wherever we happen to stand. */
const destination = (name) => {
  if (dump !== null) return 'dump';
  if (name === 'sea_lantern' && chests.lantern) return 'lantern';
  if (name === 'quartz_block' && chests.block) return 'block';
  return chests.supply ? 'supply' : (chests.block ? 'block' : null);
};

const session = await connectWithRetry(connectionForAccount(config, ACCOUNT, log), log.child(ACCOUNT));
const bot = session.bot;
await sleep(8_000);

// Position sync first — a stale position makes every distance and every path below a lie.
bot.setControlState('forward', true); await sleep(700); bot.setControlState('forward', false);
await sleep(600);
bot.setControlState('back', true); await sleep(700); bot.setControlState('back', false);
await sleep(2_000);

const freeSlots = () => bot.inventory.emptySlotCount();
const summarise = () => {
  const counts = new Map();
  for (const i of bot.inventory.items()) counts.set(i.name, (counts.get(i.name) ?? 0) + i.count);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([n, c]) => `${c} ${n}`).join(', ');
};
log.info(`carrying: ${summarise()}`);
log.info(`free slots: ${freeSlots()} of ${bot.inventory.inventoryEnd - bot.inventory.inventoryStart}`);

const movements = new Movements(bot);
movements.canDig = false;
bot.pathfinder.setMovements(movements);
bot.pathfinder.thinkTimeout = 10_000;

let deposited = 0;
for (const [label, pos] of Object.entries(chests)) {
  if (pos === null) continue;
  const wanted = bot.inventory.items().filter((i) => !KEEP.test(i.name) && destination(i.name) === label);
  if (wanted.length === 0) continue;

  const away = () => Math.round(pos.distanceTo(bot.entity.position));
  if (away() > 3) {
    log.info(`walking to the ${label} chest (${away()} blocks)`);
    try {
      await Promise.race([
        bot.pathfinder.goto(new goals.GoalNear(pos.x, pos.y, pos.z, 2)),
        sleep(60_000),
      ]);
    } catch (error) {
      log.warn(`could not path to the ${label} chest: ${error.message}`);
    }
    bot.pathfinder.setGoal(null);
  }
  if (away() > 4) { log.warn(`still ${away()} blocks from the ${label} chest — skipping it`); continue; }

  const block = bot.blockAt(pos);
  if (!block) { log.warn(`the ${label} chest is not loaded`); continue; }
  let container;
  try {
    container = await bot.openContainer(block);
  } catch (error) {
    log.warn(`could not open the ${label} chest: ${error.message}`);
    continue;
  }
  for (const item of bot.inventory.items()) {
    if (KEEP.test(item.name) || destination(item.name) !== label) continue;
    try {
      await container.deposit(item.type, null, item.count);
      deposited += item.count;
      log.info(`deposited ${item.count} ${item.name} into the ${label} chest`);
    } catch (error) {
      log.warn(`could not deposit ${item.name}: ${error.message}`);
    }
    await sleep(400);
  }
  container.close();
  await sleep(1_500);
}

log.info(`deposited ${deposited} item(s) — free slots now ${freeSlots()}`);
log.info(`carrying: ${summarise()}`);
session.stop('unload done');
process.exit(freeSlots() > 0 ? 0 : 1);
