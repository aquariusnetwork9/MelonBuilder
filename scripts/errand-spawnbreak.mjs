/**
 * Break an account out of the 5000x5000 spawn area, bootstrap-style: the operator teleports IN
 * (allowed inbound), drops an elytra and food at the bot's feet, and leaves; the bot collects,
 * equips, flies out past the boundary, lands, and tpa-dances to the operator. One session for the
 * whole arc — the account's login position has lied before, so nothing here trusts coordinates
 * except the spawn-area escape check (|x| and |z| against the boundary, printed as distances).
 */
import pathfinderPackage from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';

import { loadConfig } from '../dist/config.js';
import { connectionForAccount } from '../dist/fleet/connection.js';
import { renderCommand } from '../dist/fleet/bootstrap.js';
import { HoverPilot } from '../dist/flight/hover.js';
import { Logger } from '../dist/logger.js';
import { connectWithRetry } from '../dist/session.js';
import { watchForTeleportRequests } from '../dist/operatortp.js';
import { watchDamage } from '../dist/damage.js';

const { Movements, goals } = pathfinderPackage;

const ACCOUNT = process.argv[2] ?? 'bot_3';
const BOUNDARY = 2_500;
const EXIT_MARGIN = 800;
const config = loadConfig();
const log = new Logger('spawnbreak', config.logLevel);
const operator = (process.env['OPERATOR_IGN'] ?? '').trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const session = await connectWithRetry(connectionForAccount(config, ACCOUNT, log), log.child(ACCOUNT));
const bot = session.bot;
bot.on('death', () => log.warn('DIED — still in spawn either way; the operator can drop another kit'));
/**
 * Attempt 3 died seven seconds after a successful landing and the log could only say "DIED". The
 * per-hit watcher names the damage: fall vs mob vs drowning, the block under our feet, the nearest
 * hostile. Without it the next failure is another guess.
 */
const damageWatch = watchDamage(bot, log.child('damage'));
await sleep(10_000);

const insideSpawn = () => {
  const p = bot.entity.position;
  return Math.max(Math.abs(p.x), Math.abs(p.z)) <= BOUNDARY + 50;
};
log.info(insideSpawn() ? 'inside the spawn square — waiting for the operator' : 'not reading as inside spawn — proceeding anyway');

// Stage 1: accept the operator's inbound teleport and wait for them to appear.
const watch = watchForTeleportRequests(bot, [operator], log);
log.info(`accepting teleport requests from ${operator} — waiting up to 15 minutes for their visit`);
{
  const deadline = process.env['SKIP_WAIT'] === '1' ? 0 : Date.now() + 900_000;
  while (Date.now() < deadline) {
    const entity = bot.players[operator]?.entity;
    if (entity && entity.position.distanceTo(bot.entity.position) < 24) break;
    await sleep(2_000);
  }
}
if (!bot.players[operator]?.entity) {
  log.warn('never saw the operator nearby — continuing in case the drop happened out of sight');
} else {
  log.info('operator sighted — watching for dropped items');
}

// Stage 2: chase dropped items for up to 3 minutes, equip elytra (and totem if given).
{
  const deadline = Date.now() + 180_000;
  const movements = new Movements(bot);
  movements.canDig = false;
  bot.pathfinder.setMovements(movements);
  bot.pathfinder.thinkTimeout = 4_000;
  while (Date.now() < deadline) {
    const hasElytra = bot.inventory.items().some((i) => i.name === 'elytra');
    const hasRockets = bot.inventory.items().some((i) => i.name === 'firework_rocket');
    // Keep sweeping until BOTH are aboard — the rockets are the anticheat-legal thrust.
    if (hasElytra && hasRockets) break;
    const drop = Object.values(bot.entities).find(
      (e) => (e.name === 'item' || e.displayName === 'Item') && e.position.distanceTo(bot.entity.position) < 12,
    );
    if (drop) {
      try {
        await Promise.race([
          bot.pathfinder.goto(new goals.GoalBlock(Math.floor(drop.position.x), Math.floor(drop.position.y), Math.floor(drop.position.z))),
          sleep(8_000),
        ]);
      } catch { /* keep looking */ }
      bot.pathfinder.setGoal(null);
      await bot.waitForTicks(20);
    } else {
      await sleep(2_000);
    }
  }
  const elytra = bot.inventory.items().find((i) => i.name === 'elytra');
  if (!elytra) { log.error('no elytra collected — cannot fly out; rerun after another drop'); watch.dispose(); session.stop('no elytra'); process.exit(1); }
  await bot.equip(elytra, 'torso').catch((e) => log.warn(`equip failed: ${e.message}`));
  const totem = bot.inventory.items().find((i) => i.name === 'totem_of_undying');
  if (totem) await bot.equip(totem, 'off-hand').catch(() => undefined);
  log.info('elytra equipped — flying out of the spawn square');
}

/**
 * Stage 3: fly out on REAL elytra physics with rocket thrust — the packet-control hover got the
 * last attempt KILLED by the spawn area's stricter anticheat at cruise speed. ElytraPilot is the
 * bootstrap-era machinery that has always flown bots out of spawn legally.
 */
const { ElytraPilot } = await import('../dist/elytra.js');
{
  const start = bot.entity.position.clone();
  const dir = (() => {
    const len = Math.hypot(start.x, start.z);
    if (len < 100) return { x: 1 / Math.SQRT2, z: 1 / Math.SQRT2 };
    return { x: start.x / len, z: start.z / len };
  })();
  const target = new Vec3(
    Math.round(start.x + dir.x * (BOUNDARY + EXIT_MARGIN + 500)),
    Math.max(start.y, 90),
    Math.round(start.z + dir.z * (BOUNDARY + EXIT_MARGIN + 500)),
  );
  const pilot = new ElytraPilot(bot, { ...config.elytra, cruiseY: Math.max(start.y + 50, 160) }, log.child('elytra'));
  await pilot.ensureElytra();
  const result = await pilot.travelTo(target, 12 * 60_000);
  if (result.kind !== 'arrived') {
    const p = bot.entity.position;
    const past = Math.round(Math.max(Math.abs(p.x), Math.abs(p.z)) - BOUNDARY);
    log.warn(`flight ended early (${result.reason ?? result.kind}) — ${past} blocks relative to the boundary`);
    if (past < 200) {
      log.error('still inside or too close to the square — rerun with more rockets');
      watch.dispose(); session.stop('flight fell short'); process.exit(1);
    }
  }
  const p = bot.entity.position;
  log.info(`flight leg done — ${Math.round(Math.max(Math.abs(p.x), Math.abs(p.z)) - BOUNDARY)} blocks past the boundary reading, ${result.rocketsUsed} rocket(s) used`);
  /**
   * SETTLE BEFORE ASKING. A /tpa sent the instant the flight ends races the landing: last time the
   * request reached the operator and the bot was dead before they could accept it. Standing on the
   * ground with full health for a few seconds is what makes the teleport worth sending.
   */
  for (let tick = 0; tick < 15 && !bot.entity.onGround; tick += 1) await sleep(1_000);
  await sleep(3_000);
  log.info(`settled — on-ground=${bot.entity.onGround} health=${Math.round(bot.health)} food=${bot.food}`);
  if (bot.health < 6) {
    log.warn('landed badly hurt — holding 20s to regenerate before asking for a teleport');
    await sleep(20_000);
  }
}

// Stage 4: tpa to the operator until accepted, then hold.
log.info('outside the square — starting the tpa dance to the operator (ACCEPT AT EGYPT)');
for (let i = 1; i <= 10; i += 1) {
  bot.chat(renderCommand({ kind: 'tpa', target: operator }));
  log.info(`> /tpa ${operator} (send ${i} of 10)`);
  await sleep(60_000);
}
log.info('dance window over — holding 3 minutes then exiting (operator eyes are the verdict)');
await sleep(180_000);
watch.dispose();
session.stop('spawnbreak done');
process.exit(0);
