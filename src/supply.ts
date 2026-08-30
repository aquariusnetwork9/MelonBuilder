/**
 * Self-resupply: walk to the supply chest, take what the build needs, come back.
 *
 * The whole fleet hinges on this. A bot that has to be hand-fed is a bot that stops the moment
 * nobody is watching, and the build is 52,554 blocks — nobody is watching for all of it. So this has
 * to work unattended, which mostly means it has to be honest: every withdrawal is confirmed by an
 * inventory delta, every shulker is confirmed to come back after being emptied, and anything it
 * cannot do it says plainly instead of quietly carrying on empty-handed.
 *
 * The decisions live in `src/plan/supply.ts` and are proved offline. This file is the hands: pathing,
 * windows, clicks, and the confirmations that turn a click into a fact.
 *
 * THE 6b6t GOTCHA, inherited from Restocker: behind ViaVersion the player inventory only reflects a
 * container move AFTER the window closes, and the delay is variable. Confirming inside the window,
 * or trusting a promise to resolve, reports a false zero and sends the bot back for material it is
 * already carrying.
 */
import type { Bot } from 'mineflayer';
import type { Item } from 'prismarine-item';
import pathfinderPackage from 'mineflayer-pathfinder';
import { simplify } from 'prismarine-nbt';
import { Vec3 } from 'vec3';

import type { BuildConfig } from './config.js';
import { applyTravelRules } from './world.js';
import { Restocker, SHULKER_NAMES } from './inventory.js';
import { dist, type Logger } from './logger.js';
import {
  availableFrom,
  planWithdrawals,
  shulkerContents,
  type SupplySlot,
} from './plan/supply.js';

const { Movements, goals } = pathfinderPackage;
const { GoalNear } = goals;

/** Container blocks the supply position is allowed to be. */
const SUPPLY_BLOCKS = new Set(['chest', 'trapped_chest', 'barrel']);

/**
 * What a bot must never deposit when clearing space: the gear that keeps it alive, flying and
 * working. Everything else in the bag is cargo and can go back in the chest.
 */
const KEEP_IN_BAG =
  /^(.*_sword|.*_pickaxe|.*_axe|.*_shovel|.*_hoe|.*_helmet|.*_chestplate|.*_leggings|.*_boots|elytra|totem_of_undying|firework_rocket|shield|cooked_.*|golden_apple|enchanted_golden_apple|bread|.*_stew|.*_bucket)$/;

/** How close to stand before trying to open it. Interaction reach is ~4.5; 3 leaves margin. */
const STAND_WITHIN = 3;

/**
 * Beyond this, the chest is not "far away" — the bot is not at the site at all. Death and server
 * restarts both dump it at world spawn, neither reliably fires an event, and asking the pathfinder
 * to close 22 million blocks hung a pass for good once: the A* goal is unreachable, so the promise
 * never settles. The next loop pass comes home by /home; this trip just says no.
 */
const OFF_SITE_DISTANCE = 1_000;

/** Walks shorter than this are quicker than a takeoff-fly-land dance, litter permitting. */
const FERRY_BEYOND = 16;

/** The longest a walk may take before it is declared hung and abandoned. */
/**
 * Ninety seconds was sized for a walk across an open quartz floor. The same trip now winds between
 * 242 towers and up a staircase, so the ROUTE is two or three times its straight-line length — 169
 * blocks of separation can be four hundred blocks of walking, which is past ninety seconds before
 * the pathfinder has done anything wrong. Raised, and made tunable, because a restock that times out
 * costs the whole pass behind it.
 */
const WALK_TIMEOUT_MS = Number(process.env['SUPPLY_WALK_TIMEOUT_MS'] ?? 210_000);
/** A recall costs a ~30s teleport ritual — worth it once, a failure loop if repeated back-to-back. */
/** Stable identity for a chest position, for the empty-chest set. */
function chestKey(v: { x: number; y: number; z: number }): string {
  return `${v.x},${v.y},${v.z}`;
}

const RECALL_COOLDOWN_MS = 60_000;
/**
 * How long a material stays written off after a chest reads empty.
 *
 * Not permanent, which is what it used to be. The operator refills these chests by hand while the
 * fleet is running, so "empty" is a fact with a timestamp on it — and a permanent marker turned a
 * short gap in supply into a bot that skipped every cell needing that material for the rest of the
 * pass. It fired 98 times for sea_lantern alone.
 */
const EXHAUSTED_TTL_MS = Number(process.env['SUPPLY_EXHAUSTED_TTL_MS'] ?? 300_000);
/** How long to stop asking for `/home` after one is refused — the server's own cooldown, near enough. */
const RECALL_FAILED_BACKOFF_MS = Number(process.env['SUPPLY_RECALL_BACKOFF_MS'] ?? 600_000);
/**
 * Beyond this, take the teleport instead of the walk.
 *
 * Set from measurements, and revised down once already. The first guess was 64, on the split between
 * bots that started ~4 blocks out (built fine) and 130+ blocks out (placed nothing). bot_4 then
 * drew a 56-block trip — just under the line, so it walked — and lost the entire 210 second budget to
 * it. On a site of 242 towers and a walkway maze, a straight-line distance of 56 is a route of
 * several hundred, and the pathfinder is not the problem: the geometry is.
 *
 * So the bar is what a bot can cross WITHOUT leaving its own neighbourhood. Anything past that is a
 * teleport, which costs ~16 seconds against a 210 second gamble.
 */
const RECALL_RATHER_THAN_WALK = Number(process.env['SUPPLY_RECALL_BEYOND'] ?? 32);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Race a promise that may never settle. mineflayer's window clicks can hang behind a proxy. */
async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type DrawResult =
  | { readonly kind: 'took'; readonly gained: ReadonlyMap<string, number> }
  /** The chest genuinely holds nothing that yields the item. Worth remembering. */
  | { readonly kind: 'nothing-available' }
  /** The trip went wrong. Says nothing about the contents, so nothing is written off. */
  | { readonly kind: 'failed'; readonly reason: string };

export interface ReplenishResult {
  readonly gained: number;
  readonly have: number;
  /** True when the supply chest has nothing left that yields the wanted item. */
  readonly exhausted: boolean;
}

export class Supplier {
  private readonly restocker: Restocker;
  /** Remembered so a dry chest is not walked to again and again. */
  /** Material -> when it last read as genuinely unavailable. Decays; see replenish(). */
  private exhaustedFor = new Map<string, number>();
  /** A way to FLY to the chest, provided by drivers that own a pilot. See `useFerry`. */
  private flyToChest: ((chest: Vec3) => Promise<boolean>) | null = null;
  /** A way to TELEPORT beside the chest when both flying and walking have failed. See `useRecall`. */
  private recallHome: (() => Promise<boolean>) | null = null;
  /** When the last recall ran — one teleport per minute is a rescue, one per trip is a loop. */
  private lastRecallAt = 0;
  /**
   * EVERY MATERIAL THIS PASS IS BUILDING WITH — not just the one being fetched right now.
   *
   * Without it a multi-material pass eats itself. "Surplus" was defined as anything that is not the
   * item being fetched, so a walkway bot carrying quartz and sea lanterns deposited all its lanterns
   * to collect quartz, then deposited all its quartz to collect lanterns, on every single trip. The
   * logs showed it as `depositing 31 surplus stack(s)` followed by `the restock trip failed (no
   * inventory room to carry anything out)`, and then cells skipped for want of a material the bot
   * had been holding ten seconds earlier.
   */
  private protectedItems = new Set<string>();

  /** Name every material the current pass places, so a restock cannot shed the others. */
  public protect(names: readonly string[]): void {
    this.protectedItems = new Set(names);
  }

  /** Surplus is what the bot is neither building with nor kept alive by. */
  private isSurplus(name: string, fetching: string): boolean {
    return name !== fetching && !this.protectedItems.has(name) && !KEEP_IN_BAG.test(name);
  }

  constructor(
    private readonly bot: Bot,
    private readonly config: BuildConfig,
    private readonly log: Logger,
    /**
     * REAL WORLD POSITIONS. Arithmetic only — never logged, never formatted into a message.
     *
     * A LIST, because one chest at one corner is a distance problem on a stash this size. The 10k
     * grows south and west from its anchor while the original chests sit at the north-east corner,
     * so a bot finishing the far side faces a ~96 block round trip for every restock — past the
     * threshold where walking stops working, which turns every restock into a `/home` on a ten
     * minute cooldown. A second chest stocking the same item at the far corner halves the worst
     * case and takes the teleport off the critical path entirely.
     *
     * Whichever is nearest wins, chosen once per trip and pinned for its duration so the target
     * cannot flip mid-walk.
     */
    chestPositions: Vec3 | readonly Vec3[],
    /** Leave used boxes standing beside the chest instead of breaking them — see Restocker. */
    leaveBoxesPlaced = false,
    /**
     * May this chest receive SURPLUS when the bag is full?
     *
     * Only a material's own chest may. The gear chest holds the operator's kit shulkers, and tipping
     * building blocks into it buries the kits under quartz — which is exactly what happened live on
     * 2026-08-11 once the full-bag deposit shipped: a bot arriving at the KIT chest for an elytra
     * emptied its floor material straight into it ("so now one of the bots trying to put stuff in
     * the kit supply chest"). A full bag at the gear chest is still a failed trip, as it was before.
     */
    private readonly acceptsSurplus = true,
  ) {
    this.restocker = new Restocker(bot, config, log, leaveBoxesPlaced);
    this.chests = Array.isArray(chestPositions) ? [...chestPositions] : [chestPositions as Vec3];
    if (this.chests.length === 0) throw new Error('a supplier needs at least one chest position');
  }

  /** Every chest stocking this supplier's item. */
  private readonly chests: Vec3[];
  /** The one chosen for the trip in progress, so the target cannot change while walking to it. */
  private pinnedChest: Vec3 | null = null;
  /** Chests already found empty for this supplier's item, so the next trip skips them. */
  private readonly emptyChests = new Set<string>();
  /** Which chest the last trip actually reached — the one an empty result is about. */
  private lastChestUsed: Vec3 | null = null;

  /**
   * The chest this supplier is working with right now: pinned during a trip, otherwise the nearest.
   * A getter rather than a field so every existing use reads the right one without changing.
   */
  private get chestPosition(): Vec3 {
    if (this.pinnedChest !== null) return this.pinnedChest;
    const here = this.bot.entity?.position;
    // Prefer chests not yet known to be empty; fall back to all of them if every one has come up dry,
    // since stock can be replenished under us and "empty an hour ago" is not "empty now".
    const usable = this.chests.filter((c) => !this.emptyChests.has(chestKey(c)));
    const pool = usable.length > 0 ? usable : this.chests;
    if (here === undefined || pool.length === 1) return pool[0] as Vec3;
    let best = pool[0] as Vec3;
    let bestDistance = here.distanceTo(best);
    for (const candidate of pool.slice(1)) {
      const d = here.distanceTo(candidate);
      if (d < bestDistance) {
        best = candidate;
        bestDistance = d;
      }
    }
    return best;
  }

  count(itemName: string): number {
    return this.restocker.countItem(itemName);
  }

  /**
   * Give the supplier a way to fly to its chest instead of walking.
   *
   * The walk is the least reliable leg of a pass: it crosses the maze the build has become, and
   * "stopped 88 blocks from the supply chest" recurred five times in one night, once ending a pass
   * as "out of hoppers" beside a full chest. The air above the same trip is empty. The callback is
   * expected to fly to a standing spot beside the chest, LAND there, and leave the bot with its
   * feet on the ground and physics back in charge — walking must be safe the moment it returns.
   */
  useFerry(fly: (chest: Vec3) => Promise<boolean>): void {
    this.flyToChest = fly;
  }

  /**
   * Give the supplier a way to /home beside its chest as a last resort.
   *
   * The shared home IS the chest area, so when the ferry cannot find a clearance route out of the
   * frontier and the walk dies in the maze ("stopped 113 blocks from the supply chest — too far to
   * open it"), the teleport the recovery paths already trust does the same trip in ~30 seconds from
   * anywhere on site. The callback must leave the bot grounded with physics in charge — the same
   * contract as the ferry.
   */
  useRecall(recall: () => Promise<boolean>): void {
    this.recallHome = recall;
  }

  /**
   * Get at least `want` of `itemName` into the inventory.
   *
   * Cheapest source first, and the ordering is the point: unpacking a box the bot is already
   * carrying costs a few seconds, while a trip to the supply chest costs a walk across the site and
   * back. Only when the carried boxes are spent is the trip worth making.
   */
  async replenish(itemName: string, want: number): Promise<ReplenishResult> {
    const before = this.restocker.countItem(itemName);
    if (before >= want) {
      return { gained: 0, have: before, exhausted: false };
    }

    // 1. Anything already in the bag.
    let have = await this.restocker.ensureMaterial(itemName, want);
    if (have >= want) {
      return { gained: have - before, have, exhausted: false };
    }

    /**
     * "EXHAUSTED" HAS TO EXPIRE, BECAUSE THE OPERATOR RESTOCKS.
     *
     * This marker was permanent for the life of the Supplier, and its purpose is sound: once a
     * material is genuinely gone, re-walking to the chest for every remaining cell wastes the pass.
     * But an empty chest is a statement about ONE MOMENT, and the operator refills these boxes by
     * hand while the fleet runs. A permanent marker turns a five-minute gap in supply into a bot that
     * skips every cell needing that material for the whole pass — silently, because
     * `out of X — skipping its cells and carrying on` looks like a supply problem rather than a
     * memory problem.
     *
     * It fired 98 times for sea_lantern alone, across passes where the chests had been refilled. The
     * sibling `emptyChests` set already reasons this way ("empty an hour ago is not empty now") but
     * this short-circuit runs first and made that unreachable.
     *
     * So it decays. Long enough that a dry material is not re-checked every cell; short enough that a
     * restock is picked up within the same pass.
     */
    const exhaustedAt = this.exhaustedFor.get(itemName);
    if (exhaustedAt !== undefined) {
      if (Date.now() - exhaustedAt < EXHAUSTED_TTL_MS) {
        return { gained: have - before, have, exhausted: true };
      }
      this.exhaustedFor.delete(itemName);
      this.log.info(`re-checking ${itemName} — it was empty ${Math.round((Date.now() - exhaustedAt) / 60_000)} min ago, which is not the same as empty now`);
    }

    // 2. The supply chest.
    const drawn = await this.drawFromSupply(itemName, want - have);

    /**
     * Only an empty chest is remembered as exhausted. A trip that failed to open the container, or
     * whose clicks did not land, says nothing about what is inside — writing it off would strand the
     * fleet next to 54,000 chests it had decided were not there.
     */
    if (drawn.kind === 'nothing-available') {
      /**
       * AN EMPTY NEAREST CHEST IS NOT AN EMPTY SUPPLY. Try the others before writing the item off.
       *
       * `approach()` picks whichever chest is closest, which is right for distance and wrong for
       * stock: a bot standing beside an empty box concluded the material did not exist anywhere and
       * skipped every cell needing it for the rest of the pass. Live on 2026-08-13, bot_6 and
       * bot_7 did exactly that with sea lanterns — 45 give-ups between them, hit rates of 6%
       * and 8%, and from in-world it looked like two bots failing to path when they were simply
       * walking a list they had already decided they could not build.
       *
       * So exhaust the SUPPLY, not the first box. Only when every chest stocking this item has been
       * asked and come back empty is the item genuinely unavailable.
       */
      const others = this.chests.filter((c) => !this.emptyChests.has(chestKey(c)));
      this.emptyChests.add(chestKey(this.lastChestUsed ?? (this.chests[0] as Vec3)));
      const remaining = others.filter((c) => !this.emptyChests.has(chestKey(c)));
      if (remaining.length > 0) {
        this.log.info(
          `this chest holds no ${itemName} — ${remaining.length} other chest(s) stock it, trying the next`,
        );
        const retry = await this.drawFromSupply(itemName, want - this.restocker.countItem(itemName));
        if (retry.kind !== 'nothing-available') {
          const now = this.restocker.countItem(itemName);
          return { gained: now - before, have: now, exhausted: false };
        }
        this.emptyChests.add(chestKey(this.lastChestUsed ?? (this.chests[0] as Vec3)));
      }
      if (this.emptyChests.size < this.chests.length) {
        const now = this.restocker.countItem(itemName);
        return { gained: now - before, have: now, exhausted: false };
      }
      this.exhaustedFor.set(itemName, Date.now());
      this.log.warn(
        `all ${this.chests.length} chest(s) hold nothing that yields ${itemName} — not walking back for it again`,
      );
      const now = this.restocker.countItem(itemName);
      return { gained: now - before, have: now, exhausted: true };
    }
    if (drawn.kind === 'failed') {
      this.log.warn(`the restock trip failed (${drawn.reason}) — the supply chest is not written off`);
      const now = this.restocker.countItem(itemName);
      return { gained: now - before, have: now, exhausted: false };
    }

    // 3. Open whatever boxes came back with us.
    have = await this.restocker.ensureMaterial(itemName, want);

    // 4. Put the spent boxes back in the chest while we are still standing beside it.
    await this.returnBoxes();

    return { gained: have - before, have, exhausted: false };
  }

  /**
   * Return this session's spent boxes to the chest — the operator's request, and the fix for a
   * failure that ended a loop: boxes left standing "for collection" accumulated beside the gear
   * chest until there was nowhere left to set a new one down, and a bot with thousands of chests
   * an arm's length away reported the supply exhausted.
   *
   * Which boxes go back is decided precisely, never by colour alone: every NBT-verified EMPTY box
   * goes (an empty box is never material), and non-empty boxes go only up to the count just
   * reclaimed of that exact item — a half-used elytra box belongs in the gear chest, but the bag
   * can also hold UNOPENED kit boxes drawn as material, and rounding "the boxes I collected" up to
   * "any box of that colour" would deposit the bot's own supplies.
   */
  private async returnBoxes(): Promise<void> {
    // Only worth doing while we are actually at the chest — never a trip of its own.
    if (this.distanceToChest() > STAND_WITHIN + 3) return;

    const allowance = await this.restocker.reclaimStandingBoxes(this.chestPosition, 8);

    const isEmpty = (item: Item): boolean =>
      !item.nbt || shulkerContents(simplify(item.nbt)).size === 0;
    const shouldReturn = (item: Item): boolean => {
      if (!SHULKER_NAMES.has(item.name)) return false;
      if (isEmpty(item)) return true;
      return (allowance.get(item.name) ?? 0) > 0;
    };

    if (!this.bot.inventory.items().some(shouldReturn)) return;

    // Collecting the boxes may have walked us a few blocks out — get back within opening reach.
    if (!(await this.approach())) return;

    const block = this.bot.blockAt(this.chestPosition);
    if (!block || !SUPPLY_BLOCKS.has(block.name)) return;

    const wasSneaking = this.bot.getControlState('sneak');
    if (wasSneaking) {
      this.bot.setControlState('sneak', false);
      await this.bot.waitForTicks(2);
    }

    const countBoxes = (): number =>
      this.bot.inventory.items().filter(shouldReturn).reduce((sum, item) => sum + item.count, 0);
    const before = countBoxes();

    try {
      const window = await withTimeout(this.bot.openContainer(block), 15_000, 'opening the chest to return boxes');
      try {
        /**
         * Shift-click the exact player slots, not deposit-by-type: the bag can hold a full kit box
         * of the SAME COLOUR as an empty one, and deposit(type, …) grabs whichever it likes.
         * Identifying the stack by its window slot is the only way to say precisely which box goes.
         */
        for (let slot = window.inventoryStart; slot < window.inventoryEnd; slot += 1) {
          const item = window.slots[slot];
          if (!item || !shouldReturn(item as Item)) continue;
          const nonEmpty = !isEmpty(item as Item);
          try {
            await withTimeout(this.bot.clickWindow(slot, 0, 1), 10_000, `returning the box in slot ${slot}`);
            await sleep(250);
          } catch (error) {
            this.log.fail('a box return click did not settle', error);
            break;
          }
          // Non-empty boxes never stack, so one click spends one unit of the allowance.
          if (nonEmpty) allowance.set(item.name, (allowance.get(item.name) ?? 1) - 1);
        }
      } finally {
        window.close();
        await sleep(1_000);
      }
    } catch (error) {
      this.log.fail('could not open the chest to return boxes', error);
      if (wasSneaking) this.bot.setControlState('sneak', true);
      return;
    }
    if (wasSneaking) this.bot.setControlState('sneak', true);

    // Via: counts only mean something after the window is shut.
    const returned = before - countBoxes();
    if (returned > 0) {
      this.log.info(`returned ${returned} spent box(es) to the chest`);
    } else if (before > 0) {
      this.log.warn('the chest took no boxes back — likely full; they stay in the bag for next trip');
    }
  }

  /** Report what the supply chest holds, without taking anything. */
  /**
   * Give a material BACK once the build has no more use for it.
   *
   * The floor is the only phase that wants quartz; the twenty-one layers above it are chest and
   * hopper towers. A bot that finishes the floor still holding twelve stacks carries them through
   * every later trip, wasting most of its bag and topping the stacks up again on each restock, for
   * blocks the active layers will never ask for (operator, 2026-08-11).
   *
   * NEVER BLOCKS. If the chest is full, whatever would not fit stays in the bag and the bot moves on
   * to the next job — a tidy inventory is worth less than a working bot.
   *
   * Returns how many items actually went back.
   */
  async returnMaterial(itemName: string): Promise<number> {
    const carried = this.count(itemName);
    if (carried === 0) return 0;
    if (!(await this.approach())) {
      this.log.info(`could not reach the chest to hand back ${carried} ${itemName} — carrying it for now`);
      return 0;
    }
    const block = this.bot.blockAt(this.chestPosition);
    if (!block || !SUPPLY_BLOCKS.has(block.name)) return 0;

    let window;
    try {
      window = await withTimeout(this.bot.openContainer(block), 15_000, 'opening the chest to hand material back');
    } catch (error) {
      this.log.info(`the chest would not open to take ${itemName} back — carrying it for now`);
      return 0;
    }
    let returned = 0;
    try {
      for (const item of this.bot.inventory.items().filter((i) => i.name === itemName)) {
        try {
          await withTimeout(window.deposit(item.type, null, item.count), 8_000, 'handing material back');
          returned += item.count;
        } catch {
          // A full chest is not a failure worth stopping for — keep the rest and get on with it.
          this.log.info(`the chest had no room for the rest of the ${itemName} — keeping ${this.count(itemName)} and moving on`);
          break;
        }
      }
    } finally {
      window.close();
      await this.bot.waitForTicks(10);
    }
    if (returned > 0) this.log.info(`handed back ${returned} ${itemName} — the bag is free for the next phase`);
    return returned;
  }

  async inventoryReport(): Promise<Map<string, number> | null> {
    if (!(await this.approach())) return null;
    const block = this.bot.blockAt(this.chestPosition);
    if (!block || !SUPPLY_BLOCKS.has(block.name)) return null;
    try {
      const window = await withTimeout(this.bot.openContainer(block), 15_000, 'opening the supply chest');
      try {
        return availableFrom(this.readSlots(window.containerItems()));
      } finally {
        window.close();
        await sleep(500);
      }
    } catch (error) {
      this.log.fail('could not read the supply chest', error);
      return null;
    }
  }

  /* ---------------------------------------------------------------------------------------------
   * The trip
   * ------------------------------------------------------------------------------------------- */

  private async drawFromSupply(itemName: string, need: number): Promise<DrawResult> {
    if (!(await this.approach())) {
      return { kind: 'failed', reason: 'could not get to the chest' };
    }

    /**
     * "NOT LOADED" IS NOT "NOT A CHEST".
     *
     * `blockAt` returns null for a chunk that has not arrived, and this check read that as the
     * operator having mis-configured the build file — "the configured supply position holds nothing
     * readable, not a chest" against a chest the operator was looking at, in person, at the time.
     * The bot had just arrived and asked before the world caught up. Wait for the read to resolve,
     * and only call it wrong once the chunk is actually there.
     */
    let block = this.bot.blockAt(this.chestPosition);
    for (let wait = 1; wait <= 10 && block === null; wait += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      block = this.bot.blockAt(this.chestPosition);
    }
    if (!block) {
      this.log.warn('the supply chest chunk has not arrived — leaving the chest for the next trip');
      return { kind: 'failed', reason: 'the supply chunk is not loaded' };
    }
    if (!SUPPLY_BLOCKS.has(block.name)) {
      this.log.error(
        `the configured supply position holds ${block.name}, not a chest — ` +
          'check "supplyChest" in the build file',
      );
      return { kind: 'failed', reason: 'the supply position is not a container' };
    }

    /**
     * RETURNS BEFORE WITHDRAWALS, deliberately. Depositing the spent boxes first frees the very
     * slots the withdrawal budget is counted from — a bot that arrives with a bag of empties
     * would otherwise plan a zero-box trip while standing at a full chest. It is also the
     * operator's standing rule: pulled kit shulkers go back in the chest, not on the floor.
     */
    await this.returnBoxes();
    if (!(await this.approach())) {
      return { kind: 'failed', reason: 'could not get back to the chest after returning boxes' };
    }

    // Sneak is latched during a build, and a sneaking right-click PLACES instead of opening.
    const wasSneaking = this.bot.getControlState('sneak');
    if (wasSneaking) {
      this.bot.setControlState('sneak', false);
      await this.bot.waitForTicks(2);
    }

    let window;
    try {
      window = await withTimeout(this.bot.openContainer(block), 15_000, 'opening the supply chest');
    } catch (error) {
      this.log.fail('could not open the supply chest', error);
      return { kind: 'failed', reason: 'the chest would not open' };
    }

    /**
     * Snapshot BEFORE anything moves, then click everything, then close, and only then compare.
     *
     * Behind ViaVersion the player inventory does not reflect a container move until the window is
     * closed. Confirming each click while the window is still open reads a false zero on the very
     * first one — which is exactly how the first armed run decided that a chest holding 54,883 chests
     * had none, gave up, and wrote the chest off for the rest of the session. The Restocker already
     * carried this warning in a comment; it is now enforced by the shape of the code instead.
     */
    const wanted = new Map<string, number>();
    const beforeCounts = new Map<string, number>();
    try {
      const slots = this.readSlots(window.containerItems());
      let plan = planWithdrawals(slots, itemName, need, this.freeSlots());

      if (plan.take.length === 0) {
        /**
         * AN EMPTY PLAN HAS TWO OPPOSITE CAUSES and only one of them is about the chest. A bot
         * with a full bag gets a zero withdrawal budget, and reporting that as "nothing available"
         * wrote off a gear chest where EVERY box held an elytra — the exhausted marker then kept
         * the whole session from ever looking again. Full bag = failed trip, retryable; only a
         * genuinely yield-less read may condemn the chest.
         */
        if (plan.limitedBySpace) {
          /**
           * MAKE ROOM INSTEAD OF GIVING UP. A full bag is a problem the bot can solve itself, and
           * the chest it needs is already open — so put the junk back and re-plan once.
           *
           * Not doing this cost a day at Egypt on 2026-08-11. Bots arrived from the previous site
           * still carrying its material, could not take an elytra out, and therefore could not fly;
           * unable to fly they could not reach the chests at all, which then looked like a pathing
           * bug, then a coordinate bug, then a one-block ledge. One stale inventory, four wrong
           * diagnoses. The caller meanwhile retried this failure about once a second forever.
           *
           * Only surplus goes back: never the tools, food, armour or elytra that keep the bot alive
           * and working, and never the item we came here to fetch.
           */
          const junk = this.acceptsSurplus
            ? this.bot.inventory.items().filter((i) => this.isSurplus(i.name, itemName))
            : [];
          if (!this.acceptsSurplus) {
            /**
             * A KIT CHEST MAY NOT TAKE SURPLUS, AND MUST NOT SPIN EITHER.
             *
             * Refusing alone just moved the bug: bot_5 spent hours opening and closing the kit
             * chest once a second because the bag was full, the chest would not take the overflow,
             * and nothing else happened (operator, 2026-08-11: "bot_5 is just opening and
             * closing the kit chest"). Dropping the surplus is the escape — the material is
             * replaceable, the bot's next four hours are not, and a stalled bot builds nothing.
             */
            const surplus = this.bot.inventory.items().filter((i) => this.isSurplus(i.name, itemName));
            if (surplus.length === 0) {
              return { kind: 'failed', reason: 'bag full of gear the bot needs — nothing safe to shed' };
            }
            this.log.warn(
              `bag full at the kit chest — dropping ${surplus.length} stack(s) of build material rather than ` +
                'filling the kits with it or standing here retrying',
            );
            for (const item of surplus) {
              try {
                await withTimeout(this.bot.toss(item.type, null, item.count), 8_000, 'shedding surplus');
              } catch (error) {
                this.log.debug(`could not drop ${item.name}: ${(error as Error).message}`);
              }
            }
            await this.bot.waitForTicks(10);
            const afterShed = planWithdrawals(this.readSlots(window.containerItems()), itemName, need, this.freeSlots());
            if (afterShed.take.length === 0) {
              return { kind: 'failed', reason: 'no inventory room to carry anything out' };
            }
            plan = afterShed;
            this.log.info(`room made — taking ${itemName}`);
          }
          if (junk.length > 0) {
            /**
             * NAME THE SURPLUS. "depositing 22 surplus stack(s)" is a fact with no cause attached,
             * and it cost an hour of guessing what a bot was actually holding while it failed the
             * same restock over and over. The tally is cheap and turns the next occurrence into a
             * diagnosis.
             */
            const tally = new Map<string, number>();
            for (const item of junk) tally.set(item.name, (tally.get(item.name) ?? 0) + item.count);
            const what = [...tally].map(([name, count]) => `${count} ${name}`).join(', ');
            this.log.warn(`bag full — depositing ${junk.length} surplus stack(s) to make room for ${itemName}: ${what}`);

            for (const item of junk) {
              try {
                await withTimeout(window.deposit(item.type, null, item.count), 8_000, 'depositing surplus');
              } catch (error) {
                this.log.debug(`could not deposit ${item.name}: ${(error as Error).message}`);
              }
            }
            plan = planWithdrawals(this.readSlots(window.containerItems()), itemName, need, this.freeSlots());
          }
          if (plan.take.length === 0) {
            /**
             * A CHEST THAT WILL NOT TAKE THE SURPLUS MUST NOT END THE PASS.
             *
             * A material chest full of shulkers has no free slot, so the deposit above silently does
             * nothing, the bag stays full, and every restock from here on fails: bot_4 spent a
             * pass reporting "out of sea_lantern" while standing at a chest full of them, because it
             * could not put down what it was already carrying. Dropping is the same escape this file
             * already takes at the kit chest, and for the same reason — the material is replaceable,
             * the bot's next four hours are not.
             */
            const stuck = this.bot.inventory.items().filter((i) => this.isSurplus(i.name, itemName));
            if (stuck.length === 0) {
              return { kind: 'failed', reason: 'bag full of gear the bot needs — nothing safe to shed' };
            }
            /**
             * DROPPING IS OFF BY DEFAULT, AND IT SHOULD HAVE BEEN FROM THE START.
             *
             * Reasoning that "the material is replaceable, the bot's next four hours are not" is
             * sound in the abstract and wrong here: this fired three times within the hour and put
             * sixty-two stacks of quartz, sea lanterns and chests on the floor of a site the operator
             * has been hand-cleaning all campaign — the same litter that made a housekeeper bot seem
             * necessary in the first place. A stalled restock is visible in the log and costs a pass;
             * scattered material costs someone an evening picking it up.
             *
             * The real cause is upstream anyway: the bag is full of leftovers from an EARLIER pass's
             * material, and the chest it is standing at is full of shulkers so it cannot give them
             * back. Fix that, do not paper over it by throwing the bag on the ground.
             */
            if (process.env['SUPPLY_DROP_SURPLUS'] !== '1') {
              const tally = new Map<string, number>();
              for (const item of stuck) tally.set(item.name, (tally.get(item.name) ?? 0) + item.count);
              this.log.warn(
                `bag full and the chest has no free slot to take the surplus back — carrying ` +
                  `${[...tally].map(([n, c]) => `${c} ${n}`).join(', ')}. Empty this bot, or set ` +
                  'SUPPLY_DROP_SURPLUS=1 to let it drop the load instead',
              );
              return { kind: 'failed', reason: 'no inventory room, and the chest is full too' };
            }
            this.log.warn(
              `the chest would not take the surplus (it has no free slot) — dropping ${stuck.length} ` +
                'stack(s) because SUPPLY_DROP_SURPLUS=1',
            );
            for (const item of stuck) {
              try {
                await withTimeout(this.bot.toss(item.type, null, item.count), 8_000, 'dropping surplus');
              } catch (error) {
                this.log.debug(`could not drop ${item.name}: ${(error as Error).message}`);
              }
            }
            await this.bot.waitForTicks(10);
            plan = planWithdrawals(this.readSlots(window.containerItems()), itemName, need, this.freeSlots());
            if (plan.take.length === 0) {
              return { kind: 'failed', reason: 'no inventory room to carry anything out' };
            }
            this.log.info(`room made — taking ${itemName}`);
          }
          this.log.info(`room made — taking ${itemName} after all`);
        }
        /**
         * THE RECOVERY WORKED AND THE ANSWER WAS THROWN AWAY.
         *
         * Everything above exists to turn "my bag is full" into "I made room and can take it now" —
         * it sheds surplus, deposits junk, re-plans, and even logs "room made — taking X after all".
         * And then this returned `nothing-available` unconditionally, which is the code for THE CHEST
         * IS EMPTY. The withdrawal loop below was unreachable on every one of those paths.
         *
         * The cost is not one wasted trip. `nothing-available` is what makes the caller mark the
         * material exhausted (replenish, above), and `exhaustedFor` is never cleared for the life of
         * the process — so a bot that once arrived at a stocked chest with a full bag stops asking
         * for that material entirely and spends the rest of its pass walking the work list placing
         * nothing. That is exactly the "bots standing around doing nothing" the operator has been
         * watching, and the file's own comment at the top of this branch records an earlier version
         * of the same bug condemning a gear chest where every box held an elytra.
         *
         * Single-chest suppliers make it worse: the multi-chest retry only fires when there is
         * another chest to try, so the hopper and chest passes condemn a material on the FIRST
         * full-bag read.
         *
         * So only report the chest empty if there is genuinely nothing to take. Otherwise fall
         * through and take it — which is what every log line above already claims is happening.
         */
        if (plan.take.length === 0) {
          return { kind: 'nothing-available' };
        }
      }
      if (plan.limitedBySpace) {
        this.log.info('inventory space capped this trip — the bot will come back for the rest');
      }
      this.log.info(
        `taking ${plan.take.length} stack(s) for ~${plan.take.reduce((sum, t) => sum + t.yields, 0)} ${itemName}` +
          (plan.shortfall > 0 ? ` (${plan.shortfall} short of the target)` : ''),
      );

      // Baselines for every name involved, captured before a single click.
      for (const withdrawal of plan.take) {
        if (!beforeCounts.has(withdrawal.name)) {
          beforeCounts.set(withdrawal.name, this.restocker.countItem(withdrawal.name));
        }
      }

      for (const withdrawal of plan.take) {
        const present = window.slots[withdrawal.slot];
        if (!present || present.name !== withdrawal.name) {
          this.log.debug(`slot ${withdrawal.slot} no longer holds a ${withdrawal.name}`);
          continue;
        }
        try {
          // button 0, mode 1 = shift-click: move the whole stack into the player inventory.
          await withTimeout(this.bot.clickWindow(withdrawal.slot, 0, 1), 10_000, `shift-clicking slot ${withdrawal.slot}`);
          wanted.set(withdrawal.name, (wanted.get(withdrawal.name) ?? 0) + 1);
        } catch (error) {
          this.log.fail('a container click did not settle', error);
        }
        // Let the server apply each move in order rather than racing several through Via at once.
        await sleep(250);
      }
    } finally {
      window.close();
      await sleep(1_000);
      if (wasSneaking) this.bot.setControlState('sneak', true);
    }

    if (wanted.size === 0) {
      return { kind: 'failed', reason: 'no click was accepted' };
    }

    // Now the window is shut, the counts mean something.
    const gained = new Map<string, number>();
    for (const [name, expected] of wanted) {
      const baseline = beforeCounts.get(name) ?? 0;
      const delta = (await this.settleUntilAbove(name, baseline)) - baseline;
      gained.set(name, delta);
      if (delta < expected) {
        this.log.warn(`asked for ${expected} ${name} and ${delta} arrived — the rest stayed in the chest`);
      }
    }
    if ([...gained.values()].every((count) => count <= 0)) {
      return { kind: 'failed', reason: 'the clicks were accepted but nothing arrived in the inventory' };
    }
    return { kind: 'took', gained };
  }

  private readSlots(items: readonly Item[]): SupplySlot[] {
    return items.map((item) => ({
      slot: item.slot,
      name: item.name,
      count: item.count,
      contains: item.nbt ? shulkerContents(simplify(item.nbt)) : new Map<string, number>(),
    }));
  }

  /**
   * Walk to the supply chest and confirm we are actually beside it.
   *
   * Confirmation is the measured distance, not the pathfinder's promise: `goto` resolving means it
   * ran out of path, which happens both when it arrives and when it gets as close as it can. Opening
   * a container from out of reach fails in a way that reads exactly like an empty chest.
   */
  /**
   * PICK THE CHEST ONCE PER TRIP. With more than one chest stocking the same item, "nearest" changes
   * as the bot walks — and a target that moves while you travel to it is a bot that oscillates
   * between two chests and reaches neither. Pin the choice for the trip and release it after, so the
   * next trip re-picks from wherever the bot has ended up.
   */
  private async approach(): Promise<boolean> {
    this.pinnedChest = this.chestPosition;
    // Remembered past the trip: an empty-chest result has to name the box it was about.
    this.lastChestUsed = this.pinnedChest;
    try {
      return await this.approachPinned();
    } finally {
      this.pinnedChest = null;
    }
  }

  private async approachPinned(): Promise<boolean> {
    const target = this.chestPosition;
    const away = this.distanceToChest();
    if (away <= STAND_WITHIN + 1) {
      return true;
    }

    if (away > OFF_SITE_DISTANCE) {
      this.log.error(
        `the supply chest is ${dist(away)} away — the bot is not at the site; giving up this trip`,
      );
      return false;
    }

    /**
     * A LONG TRIP TO THE CHEST IS A TELEPORT, NOT A WALK.
     *
     * `/home` lands the bot beside the supply chest — that is what the home point is FOR — and it
     * costs about sixteen seconds. Walking the same trip means crossing a site that is now 242 towers
     * and a half-built walkway maze, under deliberately strict movement rules, against a 210s budget
     * it usually loses. This recall already existed but only as a fallback AFTER the walk failed, so
     * every far bot paid the full 210 seconds first and often the stall watchdog on top.
     *
     * Measured on 2026-08-13, five bots, one ladder: every bot that recalled on arrival landed 4
     * blocks from the chest and built; every bot that spawned "already in the build area" started
     * 130+ blocks out and placed NOTHING for its whole pass. Same code, same site — the only
     * difference was the distance it had to cover on foot.
     *
     * Still cooldown-guarded, so a bot that recalls here simply walks its later restocks as before.
     */
    if (
      away > RECALL_RATHER_THAN_WALK &&
      this.recallHome !== null &&
      Date.now() - this.lastRecallAt > RECALL_COOLDOWN_MS
    ) {
      this.lastRecallAt = Date.now();
      this.log.info(`the supply chest is ${dist(away)} away across the build — recalling home rather than walking it`);
      try {
        await this.recallHome();
      } catch (error) {
        this.log.fail('the recall to the chest failed — falling back to walking', error);
      }
      if (this.distanceToChest() <= STAND_WITHIN + 1) return true;
      /**
       * A FAILED RECALL MEANS THE SERVER COOLDOWN, AND THAT IS MINUTES, NOT SECONDS.
       *
       * Our own guard is 60s, but `/home` on an unranked account is refused for roughly ten minutes.
       * Without this, a bot working the far end of the build asks again on every restock, waits the
       * full 45 second window each time for a teleport that physically cannot fire, and only then
       * falls through to the walk it should have started with. As the stash grows away from the
       * chests — which it does, south and west from the anchor — that becomes the dominant cost.
       *
       * So when a recall fails, stop asking. Walk this trip and the next several; the teleport is
       * only worth having when it can actually happen.
       */
      this.lastRecallAt = Date.now() + RECALL_FAILED_BACKOFF_MS - RECALL_COOLDOWN_MS;
      this.log.info('the teleport did not fire — walking the rest of this trip and not asking again for a while');
    }

    // Fly when the driver gave us wings and the trip is long enough to be worth them.
    if (this.flyToChest !== null && away > FERRY_BEYOND) {
      this.log.info(`flying to the supply chest (${dist(away)} away)`);
      try {
        await this.flyToChest(target);
      } catch (error) {
        this.log.fail('the ferry to the chest failed', error);
      }
      const shortfall = this.distanceToChest();
      if (shortfall <= STAND_WITHIN + 1.5) return true;
      this.log.info(`the ferry stopped ${dist(shortfall)} short — walking the rest`);
    }

    this.log.info(`walking to the supply chest (${dist(this.distanceToChest())} away)`);
    try {
      /**
       * THE WALK THAT CAUSED THE FALLS. This is the first thing every pass does, it crosses the
       * whole site, and until 2026-08-12 it ran on pathfinder's defaults — sprinting parkour jumps
       * between towers, over open ocean. See applyTravelRules.
       */
      const movements = new Movements(this.bot);
      applyTravelRules(movements);
      this.bot.pathfinder.setMovements(movements);
      /**
       * THE SITE IS A MAZE NOW, AND A* NEEDS TO BE TOLD IT MAY THINK ABOUT IT.
       *
       * `thinkTimeout` defaults to five seconds, which was ample across an open quartz floor and is
       * nowhere near enough once the same trip has to wind between 242 towers and up a staircase to
       * a walkway. From 19:55 on 2026-08-12 every restock reported "could not path to the supply
       * chest: did not settle within 90000ms" — the ninety-second WALK timeout was blamed, but the
       * route was never found in the first place, because the search gave up after five.
       *
       * A bot that cannot reach its chest cannot restock, so it places nothing and dies to the stall
       * watchdog ten minutes later: this one setting is what an evening of zero progress came down to.
       */
      this.bot.pathfinder.thinkTimeout = Number(process.env['SUPPLY_THINK_MS'] ?? 30_000);
      await withTimeout(
        this.bot.pathfinder.goto(new GoalNear(target.x, target.y, target.z, STAND_WITHIN)),
        WALK_TIMEOUT_MS,
        'walking to the supply chest',
      );
    } catch (error) {
      // Stop a walk the timeout abandoned, or whatever runs next fights a live pathfinder goal.
      this.bot.pathfinder.setGoal(null);
      this.log.fail('could not path to the supply chest', error);
    }

    let reached = this.distanceToChest();
    if (
      reached > STAND_WITHIN + 1.5 &&
      this.recallHome !== null &&
      Date.now() - this.lastRecallAt > RECALL_COOLDOWN_MS
    ) {
      this.lastRecallAt = Date.now();
      this.log.warn(`still ${dist(reached)} away after flying and walking — recalling home for this trip`);
      try {
        if (await this.recallHome()) {
          // Home is beside the chest, not on it — close the last stretch on foot.
          if (this.distanceToChest() > STAND_WITHIN + 1) {
            const movements = new Movements(this.bot);
            applyTravelRules(movements);
            this.bot.pathfinder.setMovements(movements);
            await withTimeout(
              this.bot.pathfinder.goto(new GoalNear(target.x, target.y, target.z, STAND_WITHIN)),
              30_000,
              'walking from home to the supply chest',
            );
          }
        }
      } catch (error) {
        this.bot.pathfinder.setGoal(null);
        this.log.fail('the recall to the chest failed', error);
      }
      reached = this.distanceToChest();
    }

    if (reached > STAND_WITHIN + 1.5) {
      this.log.error(`stopped ${dist(reached)} from the supply chest — too far to open it`);
      return false;
    }
    return true;
  }

  private distanceToChest(): number {
    return this.bot.entity.position.distanceTo(this.chestPosition.offset(0.5, 0.5, 0.5));
  }

  private freeSlots(): number {
    return Math.max(0, 36 - this.bot.inventory.items().length);
  }

  /** Poll until the count rises above `baseline`, or the settle window elapses. */
  private async settleUntilAbove(itemName: string, baseline: number): Promise<number> {
    for (let tick = 0; tick < Math.max(20, this.config.inventorySettleTicks); tick += 1) {
      const now = this.restocker.countItem(itemName);
      if (now > baseline) return now;
      await this.bot.waitForTicks(1);
    }
    return this.restocker.countItem(itemName);
  }
}
