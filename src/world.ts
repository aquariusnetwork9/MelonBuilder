import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';

/**
 * Mitigation for mineflayer #1123: a bot that teleports or flies long distances never unloads the
 * chunks it leaves behind, so it leaks memory steadily. An elytra run across a stash network loads a
 * very large number of columns, so this matters more here than for a stationary bot — call `prune`
 * after every flight and every teleport.
 *
 * `bot.world` is prismarine-world's WorldSync; `getColumns()` returns coords as STRINGS (they come
 * from splitting the "x,z" map key), hence the Number() coercion.
 */
interface WorldColumnsApi {
  getColumns(): Array<{ chunkX: string | number; chunkZ: string | number; column: unknown }>;
  unloadColumn(chunkX: number, chunkZ: number): void;
}

/**
 * The subset of mineflayer-pathfinder's Movements this codebase insists on. Structural rather than
 * imported so both the static and the dynamic `new Movements(bot)` sites can pass their object in.
 */
export interface TravelRules {
  canDig: boolean;
  allowParkour: boolean;
  allowSprinting: boolean;
  maxDropDown: number;
  infiniteLiquidDropdownDistance: boolean;
}

/**
 * ONE SET OF TRAVEL RULES, APPLIED AT EVERY `new Movements(bot)` IN THE CODEBASE.
 *
 * This exists because setting them per-site DID NOT WORK. The block-placement walk was hardened on
 * 2026-08-12 — parkour off, sprinting off, maxDropDown 1, no unlimited dive into water — and the
 * falls continued at seven an hour. The reason is embarrassing and worth writing down: the walk that
 * actually preceded EVERY fall was not the placement walk at all. It was the supply walk, which runs
 * first in every pass, crosses 52 blocks of a platform that is now a maze of one-wide aisles over
 * open ocean, and still carried pathfinder's defaults — parkour ON, sprinting ON, drops up to four.
 * A sprinting parkour jump between towers that comes up short is a fall into the sea, and the bot
 * floats there ~18 blocks below the floor until /home rescues it, which is what "0 net progress in
 * three hours" was made of.
 *
 * So the rules stop being per-site knowledge. Anything that walks calls this, and a new Movements
 * site that forgets it is a test failure rather than a fall three hours later.
 *
 * `maxDropDown` is the one genuine per-caller difference: a bot working a one-wide catwalk wants 1,
 * a bot crossing the site wants enough to get off a step.
 */
export function applyTravelRules(movements: TravelRules, maxDropDown?: number): void {
  movements.canDig = false;
  movements.allowParkour = false;
  movements.allowSprinting = false;
  movements.maxDropDown = maxDropDown ?? Number(process.env['WALK_MAX_DROP'] ?? 3);
  movements.infiniteLiquidDropdownDistance = false;
}

export function pruneDistantChunks(bot: Bot, keepRadiusChunks: number): number {
  const world = bot.world as unknown as Partial<WorldColumnsApi>;
  const position = bot.entity?.position;
  if (!position || typeof world.getColumns !== 'function' || typeof world.unloadColumn !== 'function') {
    return 0;
  }

  const centerX = Math.floor(position.x / 16);
  const centerZ = Math.floor(position.z / 16);
  let pruned = 0;

  for (const entry of world.getColumns()) {
    const chunkX = Number(entry.chunkX);
    const chunkZ = Number(entry.chunkZ);
    if (!Number.isFinite(chunkX) || !Number.isFinite(chunkZ)) {
      continue;
    }
    if (Math.abs(chunkX - centerX) > keepRadiusChunks || Math.abs(chunkZ - centerZ) > keepRadiusChunks) {
      world.unloadColumn(chunkX, chunkZ);
      pruned += 1;
    }
  }

  return pruned;
}

/**
 * Is the column containing `target` loaded? `blockAt` returns null for unloaded columns, and both
 * pathfinder A* and our placement solver fail hard against an unloaded chunk, so every long-range
 * operation gates on this first.
 */
export function isPositionLoaded(bot: Bot, target: Vec3): boolean {
  return bot.blockAt(target) !== null;
}

/** Wait until `target`'s column is loaded, or throw once `timeoutMs` elapses. */
export async function waitForColumn(bot: Bot, target: Vec3, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isPositionLoaded(bot, target)) {
      return;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('destination chunk did not load in time');
}

/** Horizontal distance only — used for travel progress without touching Y. */
/**
 * WALK TOWARDS A TARGET WHOSE CHUNK HAS NOT ARRIVED, IN HOPS.
 *
 * The single largest failure of the tower run, by fifty to one: 4,736 targets reported "the chunk is
 * not loaded — nothing can be read or placed here" against 96 of everything else combined. The
 * flying path has an answer for this — `pilot.approach` flies over and the column arrives — but the
 * WALKING path had none at all, so every target outside render distance was counted unseen and
 * skipped. Bots looked busy and placed nothing.
 *
 * Asking the pathfinder for the target directly cannot work either, and this is the part worth
 * remembering: A* cannot route through chunks it has never received, so the goal is unreachable by
 * definition until the bot is already near it. That is the chicken and egg.
 *
 * Baritone's answer, and the operator's suggestion: go in SEGMENTS. Path to a waypoint a short way
 * along the vector — inside loaded world, so it always has a route — let the walk pull the next
 * columns in, then re-plan from there. Each hop is a small solvable problem, and the chunk arrives
 * long before the bot does.
 */
export async function walkTowardUntilLoaded(
  bot: Bot,
  target: Vec3,
  log: { info(message: string): void; warn(message: string): void },
  options: { hops?: number; hopBlocks?: number; hopTimeoutMs?: number; stopWithin?: number } = {},
): Promise<boolean> {
  const hops = options.hops ?? 10;
  const hopBlocks = options.hopBlocks ?? 32;
  const hopTimeoutMs = options.hopTimeoutMs ?? 20_000;
  /**
   * WHAT "ARRIVED" MEANS depends on why we are walking.
   *
   * Written for unloaded chunks, where the answer is "stop as soon as the column is here". That is
   * useless for a bot that simply needs to BE somewhere: with a 16-chunk keep radius a target 193
   * blocks away is already loaded, so the walk returned "arrived after 0 hops" without moving, and
   * the caller was no closer than when it asked. Pass `stopWithin` to walk until the bot is
   * actually near the target instead.
   */
  const stopWithin = options.stopWithin ?? null;
  const arrived = (): boolean =>
    stopWithin === null
      ? isPositionLoaded(bot, target)
      : horizontalDistance(bot.entity.position, target) <= stopWithin;

  const pathfinder = (bot as unknown as {
    pathfinder?: {
      goto(goal: unknown): Promise<void>;
      setGoal(goal: unknown): void;
      setMovements(movements: unknown): void;
    };
  }).pathfinder;
  if (pathfinder === undefined) return arrived();

  const { goals, Movements } = (await import('mineflayer-pathfinder')).default;

  /**
   * SET THE RULES. THIS FUNCTION DID NOT, AND THAT WAS A REAL BUG.
   *
   * It called `goto` with whatever Movements the caller happened to leave configured — and
   * mineflayer's defaults allow DIGGING, parkour, sprinting and long drops. So a hop could tunnel
   * through the stash it is standing in, or route off a tower edge because some earlier caller had
   * raised `maxDropDown` to 24 for its own reasons. 115 falls were logged across the fleet in one
   * morning, each costing a recall and a 150-block walk back, which is most of why the tower bands
   * stalled.
   *
   * A travel hop wants the strictest rules in the codebase: never dig the build, never parkour or
   * sprint across the aisle shafts, and never take a drop worth taking damage over. Getting there
   * slowly is fine; arriving 41 blocks below the build is not.
   */
  const movements = new Movements(bot);
  applyTravelRules(movements);
  pathfinder.setMovements(movements);
  const started = horizontalDistance(bot.entity.position, target);

  for (let hop = 1; hop <= hops; hop += 1) {
    if (arrived()) {
      if (hop > 1) log.info(`closed on the target in ${hop - 1} hop(s) — started ${Math.round(started)} blocks out`);
      return true;
    }

    const here = bot.entity.position;
    const dx = target.x - here.x;
    const dz = target.z - here.z;
    const flat = Math.hypot(dx, dz);
    if (flat < 1) return arrived();

    const step = Math.min(hopBlocks, flat);
    const waypoint = new Vec3(here.x + (dx / flat) * step, here.y, here.z + (dz / flat) * step);
    const before = horizontalDistance(bot.entity.position, target);

    try {
      await Promise.race([
        pathfinder.goto(new goals.GoalNear(Math.round(waypoint.x), Math.round(waypoint.y), Math.round(waypoint.z), 3)),
        new Promise((resolve) => setTimeout(resolve, hopTimeoutMs)),
      ]);
    } catch {
      /* judged by the distance closed, not by the promise */
    }
    pathfinder.setGoal(null);

    // A hop that closed no ground means the route is blocked, not slow — more hops will not help.
    if (before - horizontalDistance(bot.entity.position, target) < 2) {
      log.warn(`walking towards it stopped closing ground after ${hop} hop(s) — leaving it for a later pass`);
      return arrived();
    }
  }
  return arrived();
}

export function horizontalDistance(a: Vec3, b: Vec3): number {
  return Math.sqrt((a.x - b.x) ** 2 + (a.z - b.z) ** 2);
}
