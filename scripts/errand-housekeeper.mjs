/**
 * THE HOUSEKEEPER — sweep up the shulker boxes the fleet leaves standing and put them back.
 *
 * Every restock sets a shulker down, empties it, and deliberately LEAVES IT PLACED ("never broken,
 * cannot despawn"). That is the right call for the box's contents and the wrong one for the floor:
 * six bots restocking all night ring the supply platform in their own litter, and then
 *
 *   - the spot search finds every nearby cell occupied and the restock spins on a place that the
 *     server refuses, five seconds at a time;
 *   - the ring blocks takeoff, which is the "boxed in — walking to a spot with clear sky" report;
 *   - the operator clears it by hand.
 *
 * Per-bot reclaim cannot fix this on its own, and that is the whole argument for a sweeper: when a
 * session dies mid-restock — and several did on 2026-08-11 — its standing boxes are ORPHANED. The
 * bot that owed them is gone, so nobody is coming back for them. Only a bot that cleans up after
 * everyone closes that gap.
 *
 * Contents are never lost: breaking a shulker drops it as an ITEM that still holds its inventory,
 * so a box someone is mid-way through unpacking is recovered rather than spilled.
 *
 * Coordinates are never logged: names, counts and distances only.
 *
 * Usage: node scripts/errand-housekeeper.mjs <account> [rounds]
 *   ROUNDS default 12, one sweep every SWEEP_EVERY_MS — all in ONE login, because reconnect churn
 *   is what trips 6b6t's verification gate.
 */
import pathfinderPackage from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';

import { loadConfig } from '../dist/config.js';
import { connectionForAccount } from '../dist/fleet/connection.js';
import { Logger } from '../dist/logger.js';
import { connectWithRetry } from '../dist/session.js';
import { loadBuildFile } from '../dist/plan/buildfile.js';
import { renderCommand } from '../dist/fleet/bootstrap.js';

const { Movements, goals } = pathfinderPackage;

const ACCOUNT = process.argv[2] ?? 'bot_3';
const ROUNDS = Number(process.argv[3] ?? process.env['ROUNDS'] ?? 12);
const SITE = process.env['STASH_BUILD_FILE'] ?? 'sites/melonbank-stash-40k-a.build.json';
const HOME = process.env['HOME_NAME'] ?? 'stash';
/** How far from the supply platform to sweep. The litter rings the chests; it does not wander. */
const SWEEP_RADIUS = Number(process.env['SWEEP_RADIUS'] ?? 24);
const SWEEP_EVERY_MS = Number(process.env['SWEEP_EVERY_MS'] ?? 180_000);
/**
 * Leave a box alone if a player is standing on top of it — that is a bot mid-unpack, and taking
 * the box out from under it turns a working restock into a failed one for no gain. It will be
 * standing and abandoned by the next sweep anyway.
 */
const BUSY_RADIUS = 4;

const config = loadConfig();
const log = new Logger('housekeeper', config.logLevel);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const placement = loadBuildFile(SITE);
const vec = (v) => (v === null ? null : new Vec3(v.x, v.y, v.z));

/**
 * Where a recovered box belongs. A shulker's own colour is the fleet's convention for what is in
 * it, but colour is a guess and contents are a fact, so sort on what the box actually holds and
 * fall back to the gear chest — kits are the ones worth never burying under building material.
 */
const chests = {
  block: vec(placement.blockChest),
  lantern: vec(placement.lanternChest),
  gear: vec(placement.gearChest),
  supply: vec(placement.supplyChest),
};

const session = await connectWithRetry(connectionForAccount(config, ACCOUNT, log), log.child(ACCOUNT));
const bot = session.bot;
await sleep(8_000);

/** A stale client position makes every distance and every path below a lie. */
const syncPosition = async () => {
  bot.setControlState('forward', true); await sleep(700); bot.setControlState('forward', false);
  await sleep(600);
  bot.setControlState('back', true); await sleep(700); bot.setControlState('back', false);
  await sleep(2_000);
};
await syncPosition();

const movements = new Movements(bot);
movements.canDig = false;
movements.allowParkour = false;
movements.allowSprinting = false;
bot.pathfinder.setMovements(movements);
bot.pathfinder.thinkTimeout = 6_000;

const anchor = () => chests.supply ?? chests.gear ?? chests.block;
const distanceToAnchor = () => {
  const a = anchor();
  return a === null ? Number.POSITIVE_INFINITY : Math.round(a.distanceTo(bot.entity.position));
};

/** Get to the supply platform. Home is set AT the chest, so recall beats any walk. */
const goHome = async () => {
  if (distanceToAnchor() <= SWEEP_RADIUS) return true;
  log.info(`${distanceToAnchor()} blocks from the supply platform — recalling home`);
  bot.chat(renderCommand({ kind: 'home', name: HOME }));
  await sleep(12_000);
  await syncPosition();
  const away = distanceToAnchor();
  log.info(away <= SWEEP_RADIUS ? `home — ${away} blocks from the chests` : `recall left us ${away} blocks out`);
  return away <= SWEEP_RADIUS;
};

const isShulker = (block) => block !== null && block.name.endsWith('_shulker_box');
const freeSlots = () => bot.inventory.emptySlotCount();

const playerNear = (position) =>
  Object.values(bot.entities).some(
    (e) =>
      e !== bot.entity &&
      e.type === 'player' &&
      e.position.distanceTo(position) < BUSY_RADIUS,
  );

/** Deposit every carried shulker into the chest its contents call for. */
const putBoxesBack = async () => {
  const carried = () => bot.inventory.items().filter((i) => i.name.endsWith('_shulker_box'));
  if (carried().length === 0) return 0;

  let returned = 0;
  for (const [label, pos] of Object.entries(chests)) {
    if (pos === null) continue;
    const mine = carried().filter((item) => destinationFor(item) === label);
    if (mine.length === 0) continue;

    const away = () => Math.round(pos.distanceTo(bot.entity.position));
    if (away() > 3) {
      try {
        await Promise.race([
          bot.pathfinder.goto(new goals.GoalNear(pos.x, pos.y, pos.z, 2)),
          sleep(30_000),
        ]);
      } catch (error) {
        log.warn(`could not path to the ${label} chest: ${error.message}`);
      }
      bot.pathfinder.setGoal(null);
    }
    if (away() > 4) { log.warn(`still ${away()} blocks from the ${label} chest — holding its boxes`); continue; }

    const block = bot.blockAt(pos);
    if (!block) { log.warn(`the ${label} chest is not loaded`); continue; }
    let container;
    try {
      container = await bot.openContainer(block);
    } catch (error) {
      log.warn(`could not open the ${label} chest: ${error.message}`);
      continue;
    }
    for (const item of carried()) {
      if (destinationFor(item) !== label) continue;
      try {
        await container.deposit(item.type, null, item.count);
        returned += item.count;
        log.info(`returned ${item.count} ${item.name} to the ${label} chest`);
      } catch (error) {
        // A full chest is not a failure worth stopping for — carry it to the next sweep.
        log.warn(`could not return ${item.name}: ${error.message}`);
      }
      await sleep(350);
    }
    container.close();
    await sleep(1_200);
  }
  return returned;
};

/**
 * Sort on CONTENTS, not colour. A box that still holds gear is a kit and belongs with the kits;
 * one holding building material goes home to that material; an empty box can go anywhere it will
 * be found again, and the supply chest is where the fleet already looks.
 */
const destinationFor = (item) => {
  const inside = readContents(item);
  if (inside.has('sea_lantern') && chests.lantern) return 'lantern';
  if (inside.has('quartz_block') && chests.block) return 'block';
  if (inside.size > 0 && chests.gear) return 'gear';
  return chests.supply ? 'supply' : (chests.gear ? 'gear' : 'block');
};

/** Item names inside a shulker ITEM, read from its block-entity NBT when the server sends it. */
const readContents = (item) => {
  const names = new Set();
  const tag = item?.nbt?.value?.BlockEntityTag?.value?.Items?.value?.value;
  if (!Array.isArray(tag)) return names;
  for (const entry of tag) {
    const id = entry?.id?.value;
    if (typeof id === 'string') names.add(id.replace(/^minecraft:/, ''));
  }
  return names;
};

let sweptTotal = 0;
let returnedTotal = 0;

for (let round = 1; round <= ROUNDS; round += 1) {
  if (!bot.entity) { log.error('the session is gone — stopping'); break; }
  log.info(`--- sweep ${round}/${ROUNDS} ---`);

  if (!(await goHome())) {
    log.warn('could not get to the supply platform this round — waiting it out');
    await sleep(SWEEP_EVERY_MS);
    continue;
  }

  const found = bot.findBlocks({
    matching: (block) => isShulker(block),
    maxDistance: SWEEP_RADIUS,
    count: 64,
  });
  log.info(`${found.length} standing shulker box(es) within ${SWEEP_RADIUS} blocks`);

  let swept = 0;
  for (const position of found) {
    if (freeSlots() < 2) {
      log.info('bag is filling — putting boxes back before collecting more');
      returnedTotal += await putBoxesBack();
      if (freeSlots() < 2) { log.warn('still no room after a return trip — ending this sweep'); break; }
    }

    const block = bot.blockAt(position);
    if (!isShulker(block)) continue;
    if (playerNear(position)) { log.info('a bot is working this box — leaving it'); continue; }

    const away = Math.round(position.distanceTo(bot.entity.position));
    if (away > 3) {
      try {
        await Promise.race([
          bot.pathfinder.goto(new goals.GoalNear(position.x, position.y, position.z, 2)),
          sleep(20_000),
        ]);
      } catch { /* judged by reach, not by the promise */ }
      bot.pathfinder.setGoal(null);
    }
    if (position.distanceTo(bot.entity.position) > 4.5) continue;

    // Re-read: the walk takes time and another bot may have taken it in the meantime.
    const still = bot.blockAt(position);
    if (!isShulker(still)) continue;
    if (playerNear(position)) continue;

    try {
      await bot.dig(still);
    } catch (error) {
      log.warn(`could not break a ${still.name}: ${error.message}`);
      continue;
    }
    // Stand on the drop so it is collected rather than left to despawn.
    try {
      await Promise.race([
        bot.pathfinder.goto(new goals.GoalNear(position.x, position.y, position.z, 1)),
        sleep(8_000),
      ]);
    } catch { /* the pickup radius is generous; a near miss still collects */ }
    bot.pathfinder.setGoal(null);
    await sleep(900);
    swept += 1;
  }

  sweptTotal += swept;
  returnedTotal += await putBoxesBack();
  log.info(`sweep ${round}: collected ${swept}, returned so far ${returnedTotal}`);

  if (round < ROUNDS) await sleep(SWEEP_EVERY_MS);
}

log.info(`housekeeping done — ${sweptTotal} box(es) collected, ${returnedTotal} returned to chests`);
session.stop('housekeeping done');
process.exit(0);
