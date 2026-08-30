import type { Bot } from 'mineflayer';
import pathfinderPackage from 'mineflayer-pathfinder';
import type { Block } from 'prismarine-block';
import type { Item } from 'prismarine-item';
import { simplify } from 'prismarine-nbt';
import { Vec3 } from 'vec3';

import type { BuildConfig } from './config.js';
import type { Logger } from './logger.js';
import { shulkerContents, type Contents } from './plan/supply.js';
import { applyTravelRules } from './world.js';

const { Movements, goals } = pathfinderPackage;
const { GoalBlock, GoalNear } = goals;

export const SHULKER_NAMES = new Set([
  'shulker_box', 'white_shulker_box', 'orange_shulker_box', 'magenta_shulker_box',
  'light_blue_shulker_box', 'yellow_shulker_box', 'lime_shulker_box', 'pink_shulker_box',
  'gray_shulker_box', 'light_gray_shulker_box', 'cyan_shulker_box', 'purple_shulker_box',
  'blue_shulker_box', 'brown_shulker_box', 'green_shulker_box', 'red_shulker_box',
  'black_shulker_box',
]);

const AIR = new Set(['air', 'cave_air', 'void_air']);

/**
 * Material supply for the build.
 *
 * A tower of any real size does not fit in a 36-slot inventory — a 3x3x40 slab is 360 chests, which
 * is ten stacks over capacity before you count hoppers — so the builder restocks mid-run by placing
 * a carried shulker, emptying it, and picking it back up. That is the same approach as Musheor's
 * Refill module, minus the Meteor/Baritone dependencies.
 *
 * THE 6b6t GOTCHA: on 6b6t (modern MC behind ViaVersion, us speaking 1.20.1) the player inventory
 * only reflects a container move AFTER the window closes, and the lag is variable. So every
 * withdraw is confirmed by a count delta measured outside the try/finally, polled until it lands.
 * Confirming inside the window, or trusting the promise resolution, reports a false zero.
 */
export class Restocker {
  /** Set when a box would not open or would not come back. Stops the restock rather than risking more. */
  private lastUnpackFailed = false;

  /**
   * Where THIS SESSION left boxes standing. The list exists so the supplier can return them to the
   * chest they came from (operator's request), and it deliberately never includes anything we did
   * not place ourselves: the area beside a kit chest is exactly where the operator's own boxes
   * stand, and a sweep that "tidies" those is theft, not tidiness.
   */
  private standingBoxes: Vec3[] = [];
  /**
   * Spots where a shulker place was accepted by the spot search but REFUSED by the server.
   *
   * Without this the search is deterministic and so is the failure: it returns the same nearest
   * spot every time, the place times out waiting for a block update that never comes, and the
   * twelve-attempt budget is spent hammering one bad cell at five seconds each. Remembering the
   * refusals makes those twelve attempts twelve DIFFERENT cells, which is what the sweep was for.
   */
  private readonly badSpots = new Set<string>();

  constructor(
    private readonly bot: Bot,
    private readonly config: BuildConfig,
    private readonly log: Logger,
    /**
     * Leave every box standing after use instead of breaking it back into the bag.
     *
     * For the GEAR chest this is strictly better: a gear-up is six separate box dances, each with a
     * chance of "broken but never came back" — a kit on the floor with a five-minute timer. A PLACED
     * box cannot despawn; the operator collects it from beside the chest at leisure and reinserts
     * it. The material supplier keeps reclaiming, because a chest-kit box mid-worksite is a long way
     * from anywhere the operator visits.
     */
    private readonly leaveBoxesPlaced = false,
  ) {}

  countItem(name: string): number {
    return this.bot.inventory
      .items()
      .filter((item) => item.name === name)
      .reduce((sum, item) => sum + item.count, 0);
  }

  private freeSlots(): number {
    // 36 main inventory slots (9..44 in the player window).
    const used = this.bot.inventory.items().length;
    return Math.max(0, 36 - used);
  }

  /** Carried shulker boxes, each with whatever its own NBT says is inside it. */
  private carriedShulkers(): { item: Item; contains: Contents }[] {
    const out: { item: Item; contains: Contents }[] = [];
    for (const item of this.bot.inventory.items()) {
      if (!SHULKER_NAMES.has(item.name)) continue;
      out.push({ item, contains: item.nbt ? shulkerContents(simplify(item.nbt)) : new Map() });
    }
    return out;
  }

  /**
   * Try to get at least `want` of `itemName` into the inventory, unpacking carried shulkers.
   *
   * BOXES ARE CHOSEN BY CONTENTS, NOT BY NAME. The previous version kept a set of shulker NAMES it
   * had found empty, which works only when the kits happen to be different colours. The MelonBank
   * kits are not: a bag holding one box of chests and three of hoppers has four `white_shulker_box`
   * entries, so finding hoppers in the first one marked the name barren and the box of chests was
   * never opened. The bot then reported "no chests available" while carrying 1,728 of them.
   *
   * A shulker box item stores its contents in its own NBT, so the right box is picked before
   * anything is placed. Opening blind is kept only as a fallback for when no box has readable NBT at
   * all — which is a proxy problem, not an empty bag — and it is capped, because blind unpacking is
   * a placement, an open, a break and a pick-up per guess.
   */
  async ensureMaterial(itemName: string, want: number): Promise<number> {
    let have = this.countItem(itemName);
    if (have >= want) {
      return have;
    }

    /**
     * NEVER UNPACK A BOX WHILE AIRBORNE. The box-place lands somewhere below, the withdrawal works
     * at reach, and then the collect step needs to WALK beside the box — which a bot hovering over
     * chest shafts cannot do, so the box is left standing on the frontier with its remaining
     * contents, past the reclaim sweep's reach. This is not a lost restock, only a deferred one:
     * `replenish` runs this again after the supply-chest trip, standing on real ground beside the
     * chest, and the unpack that was risky here is routine there.
     */
    if (!this.bot.entity.onGround && this.carriedShulkers().length > 0) {
      this.log.info('airborne — not unpacking a shulker over the shafts; it can happen grounded at the chest');
      return have;
    }

    const readable = this.carriedShulkers().some((entry) => entry.contains.size > 0);
    let blindBudget = readable ? 0 : 2;

    for (let attempt = 0; attempt < 12 && have < want; attempt += 1) {
      if (this.freeSlots() < 2) {
        this.log.warn('inventory too full to unpack another shulker');
        break;
      }

      const carried = this.carriedShulkers();
      const known = carried
        .filter((entry) => (entry.contains.get(itemName) ?? 0) > 0)
        .sort((a, b) => (b.contains.get(itemName) ?? 0) - (a.contains.get(itemName) ?? 0));

      let chosen: { item: Item; contains: Contents } | undefined = known[0];
      if (!chosen) {
        if (blindBudget <= 0) break;
        chosen = carried.find((entry) => entry.contains.size === 0);
        if (!chosen) break;
        blindBudget -= 1;
        this.log.debug(`no shulker NBT is readable — opening a ${chosen.item.name} to look inside`);
      }

      await this.unpackShulker(chosen.item, itemName, want - have);
      have = this.countItem(itemName);
      if (this.lastUnpackFailed) {
        this.log.error('a shulker would not open or would not come back — stopping before another is risked');
        break;
      }
    }

    if (have < want) {
      this.log.warn(`only ${have} ${itemName} available, wanted ${want}`);
    }
    return have;
  }

  /**
   * Place a shulker, pull `itemName` out of it, break it, pick it back up.
   * Returns how many items were gained (confirmed by inventory delta, not by the promise).
   */
  private async unpackShulker(shulkerItem: Item, itemName: string, want: number): Promise<number> {
    const spot = this.findPlacementSpot();
    if (!spot) {
      this.log.warn('no free spot beside the bot to set down a shulker');
      return 0;
    }

    const shulkerName = shulkerItem.name;
    const before = this.countItem(itemName);
    const boxesBefore = this.countItem(shulkerName);
    // The build latches sneak; restore whatever we found rather than forcing it off afterwards.
    const wasSneaking = this.bot.getControlState('sneak');

    try {
      await this.bot.equip(shulkerItem, 'hand');
      // Sneak so that clicking the support block places rather than opening it, in case the support
      // is itself a container (very likely — the bot is standing on the stash it is building).
      this.bot.setControlState('sneak', true);
      await this.bot._placeBlockWithOptions(spot.reference, new Vec3(0, 1, 0), {
        forceLook: true,
        swingArm: 'right',
      });
      await this.bot.waitForTicks(6);
    } catch (error) {
      this.badSpots.add(`${spot.position.x},${spot.position.y},${spot.position.z}`);
      this.log.fail('could not place shulker for restock', error);
      return 0;
    }

    const placed = this.bot.blockAt(spot.position);
    if (!placed || !SHULKER_NAMES.has(placed.name)) {
      this.badSpots.add(`${spot.position.x},${spot.position.y},${spot.position.z}`);
      this.log.warn('shulker placement did not land');
      return 0;
    }

    let opened = false;
    try {
      /**
       * STOP SNEAKING TO OPEN IT.
       *
       * Sneak was latched a moment ago so that clicking the support block placed rather than opened
       * it — and it has to come off again for exactly the same reason in reverse: a sneaking
       * right-click on a container places whatever is in hand instead of opening the container. Left
       * on, `openContainer` waits twenty seconds for a windowOpen that is never coming, and the bot
       * then breaks a box holding 1,728 chests to try again with the next one.
       */
      this.bot.setControlState('sneak', false);
      await this.bot.waitForTicks(2);

      const window = await this.bot.openContainer(placed);
      opened = true;
      try {
        /**
         * TWO TRIES, RE-FOUND EACH TIME. Behind Via the window contents can shift between finding
         * the item and withdrawing it, and mineflayer then throws "Can't find <item> in slots" at a
         * box that plainly holds it. The snapshot was stale, not the box empty — so look again and
         * ask again before writing the dance off.
         */
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          const match = window.containerItems().find((item) => item.name === itemName);
          if (!match) break;
          /**
           * Bounded, not "everything". A box of chests is 1,728 items — 27 slots — and emptying it
           * into a bag that has eight free leaves the transfer half-done in a way that is awkward to
           * reason about afterwards. Take what this restock actually asked for, and leave the rest
           * where it is safe: inside the box.
           */
          const room = Math.max(0, this.freeSlots() - 1) * 64;
          const count = Math.max(1, Math.min(want, room));
          try {
            await window.withdraw(match.type, match.metadata ?? null, count);
            break;
          } catch (error) {
            if (attempt === 2) throw error;
            await this.bot.waitForTicks(10);
          }
        }
      } finally {
        window.close();
      }
    } catch (error) {
      this.log.fail('could not read the shulker', error);
    }

    // 6b6t/Via: the move only lands in bot.inventory after the window closes. Poll for the delta.
    const after = await this.settleUntilChanged(itemName, before);
    const gained = Math.max(0, after - before);

    /**
     * A SPENT BOX STAYS WHERE IT IS. Operator's instruction, and it is the better trade.
     *
     * Reclaiming means breaking the box and standing on the drop to collect it, and that step has
     * failed before — a box that does not come back is a whole kit on the floor of an anarchy server
     * with a five-minute timer. An empty box is worth almost nothing, so breaking it risks a real
     * loss to recover a trivial one, and it costs an inventory slot the bot would rather spend on
     * material. Left standing, it is a marker the operator collects at leisure.
     *
     * A box with contents left in it is still reclaimed: that one IS worth carrying, and leaving it
     * placed would strand whatever is inside.
     */
    const stillHasContents = this.shulkerStillHolds(placed);
    const shouldReclaim = stillHasContents && !this.leaveBoxesPlaced;
    const reclaimed = shouldReclaim
      ? await this.reclaimShulker(placed, shulkerName, boxesBefore, wasSneaking)
      : true;
    if (!shouldReclaim) {
      this.log.info(
        this.leaveBoxesPlaced
          ? `${shulkerName} left standing by the chest for collection — never broken, cannot despawn`
          : `${shulkerName} is empty — leaving it placed for collection rather than breaking it`,
      );
      // Remembered so the next trip to the chest can put it back where it came from.
      this.standingBoxes.push(spot.position.clone());
      if (this.standingBoxes.length > 64) this.standingBoxes.shift();
      if (wasSneaking) this.bot.setControlState('sneak', true);
    }

    if (gained > 0) {
      this.log.info(`restocked ${gained} ${itemName} from a ${shulkerName}`);
    }
    /**
     * A box that would not open, or that did not come back, stops the restock immediately.
     *
     * The previous behaviour was to try the next box, and the next, up to twelve times — so one
     * repeatable fault became twelve placements, twelve breaks, and twelve chances to leave a full
     * kit lying on the ground. Whatever is wrong is not going to be different for the thirteenth box.
     */
    this.lastUnpackFailed = !opened || !reclaimed;
    return gained;
  }

  /**
   * Break the shulker and confirm it came back.
   *
   * A box that is broken and not collected is not a dropped item, it is a whole kit — up to 1,728
   * chests lying on the floor of an anarchy server with a five-minute despawn timer. Waiting a fixed
   * twenty ticks and hoping was the previous behaviour; this waits for the box to reappear in the
   * inventory and says so loudly if it never does, because that is a loss worth interrupting a build
   * for rather than discovering in a material report an hour later.
   */
  /**
   * Is there anything left in the placed box?
   *
   * Read from the block entity the server sent us rather than by opening the box again — a second
   * open is another 20-second timeout risk for a question the world has already answered. Unknown
   * counts as "still holds something", so an unreadable box is reclaimed rather than abandoned: the
   * failure that costs a kit is leaving a full box behind, not carrying an empty one.
   */
  private shulkerStillHolds(block: Block): boolean {
    try {
      // Not in mineflayer's public types on this version, but present at runtime.
      const reader = (this.bot as unknown as { blockEntityAt?: (p: unknown) => unknown }).blockEntityAt;
      const entity = (typeof reader === 'function' ? reader.call(this.bot, block.position) : null) as
        | { Items?: unknown[]; nbt?: { value?: { Items?: { value?: { value?: unknown[] } } } } }
        | null
        | undefined;
      if (!entity) return true;
      if (Array.isArray(entity.Items)) return entity.Items.length > 0;
      const items = entity.nbt?.value?.Items?.value?.value;
      if (Array.isArray(items)) return items.length > 0;
      return true;
    } catch {
      return true;
    }
  }

  private async reclaimShulker(
    block: Block,
    shulkerName: string,
    boxesBefore: number,
    restoreSneak: boolean,
  ): Promise<boolean> {
    try {
      /**
       * STAND BESIDE IT BEFORE BREAKING IT. Items are only collected within about a block of the
       * player, and the drop lands where the box stood — which placement reach puts up to four
       * blocks away now that the spot search is wider than arm's length. A box broken from there
       * never comes back on its own; walking two blocks first turns the worst outcome (a kit on
       * the floor with a five-minute timer) into a non-event. If the walk cannot get there, the
       * box is left STANDING, which is safe — broken-and-stranded is the only losing state.
       */
      const center = block.position.offset(0.5, 0, 0.5);
      if (this.bot.entity.position.distanceTo(center) > 1.8) {
        const movements = new Movements(this.bot);
        applyTravelRules(movements);
        this.bot.pathfinder.setMovements(movements);
        const walk = this.bot.pathfinder.goto(
          new GoalNear(block.position.x, block.position.y, block.position.z, 1),
        );
        const timeout = new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 10_000));
        const outcome = await Promise.race([walk.then(() => 'walked' as const), timeout]);
        if (outcome === 'timeout') this.bot.pathfinder.setGoal(null);
        walk.catch(() => undefined);
        if (this.bot.entity.position.distanceTo(center) > 2.5) {
          this.log.warn('could not get beside the box to collect it — leaving it standing');
          this.standingBoxes.push(block.position.clone());
          if (this.standingBoxes.length > 64) this.standingBoxes.shift();
          return false;
        }
      }

      await this.bot.dig(block, true);
      /**
       * Stand on the drop. An item is only collected within about a block of the player, and the box
       * lands where it was standing rather than at the bot's feet — close enough most of the time,
       * which is the worst kind of close enough for something worth 1,728 chests.
       */
      for (let tick = 0; tick < 30; tick += 1) {
        await this.bot.waitForTicks(2);
        if (this.countItem(shulkerName) >= boxesBefore) return true;
      }
      /**
       * STILL NOT BACK — CHASE THE DROP ITSELF, not the cell it ought to be in. A drop bounces off
       * the litter field into the next cell, or lands on a neighbouring box at head height, and
       * "standing beside where the box was" misses both. The item entity's live position is the
       * ground truth, so walk to THAT, up to three hops if it keeps rolling. Two gear kits went
       * onto five-minute despawn timers in one fleet sweep before this chased anything.
       */
      for (let chase = 0; chase < 3; chase += 1) {
        if (this.countItem(shulkerName) >= boxesBefore) return true;
        const centre = block.position.offset(0.5, 0.5, 0.5);
        const drop = Object.values(this.bot.entities).find(
          (e) =>
            (e.name === 'item' || e.displayName === 'Item') &&
            e.position.distanceTo(centre) < 6,
        );
        if (!drop) break;
        try {
          const movements = new Movements(this.bot);
          applyTravelRules(movements);
          this.bot.pathfinder.setMovements(movements);
          this.bot.pathfinder.thinkTimeout = 4_000;
          const goal = drop.position.floored();
          await Promise.race([
            this.bot.pathfinder.goto(new GoalBlock(goal.x, goal.y, goal.z)),
            new Promise((resolve) => setTimeout(resolve, 8_000)),
          ]);
        } catch {
          /* judged by the count, not by the walk */
        }
        this.bot.pathfinder.setGoal(null);
        for (let tick = 0; tick < 30; tick += 1) {
          await this.bot.waitForTicks(2);
          if (this.countItem(shulkerName) >= boxesBefore) return true;
        }
      }
      for (let tick = 0; tick < 20; tick += 1) {
        await this.bot.waitForTicks(2);
        if (this.countItem(shulkerName) >= boxesBefore) return true;
      }
      /**
       * BEFORE CRYING WOLF, look around. Two bots gearing at one chest stand inside each other's
       * pickup radius, and a "lost" box is usually sitting in the OTHER bot's bag — whose own
       * return trip brings it back to the chest. That is a shrug, not a five-minute emergency;
       * sending the operator sprinting to an empty patch of floor erodes the alarms that matter.
       */
      const bystander = Object.values(this.bot.entities).find(
        (e) =>
          e.type === 'player' &&
          e.username !== undefined &&
          e.username !== this.bot.username &&
          e.position.distanceTo(block.position.offset(0.5, 0.5, 0.5)) < 5,
      );
      if (bystander) {
        this.log.warn(
          `a ${shulkerName} was broken and ${bystander.username} was standing over the drop — ` +
            'it is almost certainly in their bag, not on the ground; a return trip brings it back',
        );
        return false;
      }
      this.log.error(
        `a ${shulkerName} was broken but never came back into the inventory — it is on the ground ` +
          'with whatever is still inside it, and it will despawn in five minutes. Go and get it.',
      );
      return false;
    } catch (error) {
      this.log.fail('could not break the shulker after restocking', error);
      return false;
    } finally {
      this.bot.setControlState('sneak', restoreSneak);
    }
  }

  /**
   * Break and pocket the boxes this session left standing within `radius` of `near`.
   *
   * Returns how many of each box item came back into the bag — the caller needs the exact tally,
   * because "deposit the boxes I just collected" must never round up to "deposit any box of that
   * colour I happen to carry". Stops at the first failure — whatever went wrong (a pickup that
   * never landed, a walk that could not arrive) will go wrong for the next box too, and every
   * attempt risks a drop on a five-minute timer. Boxes that cannot be verified (unloaded, or
   * already collected by the operator) are simply forgotten.
   */
  async reclaimStandingBoxes(near: Vec3, radius: number): Promise<Map<string, number>> {
    const collected = new Map<string, number>();
    for (let index = 0; index < this.standingBoxes.length; ) {
      const position = this.standingBoxes[index] as Vec3;
      if (position.distanceTo(near) > radius) {
        index += 1;
        continue;
      }
      this.standingBoxes.splice(index, 1);
      const block = this.bot.blockAt(position);
      if (!block || !SHULKER_NAMES.has(block.name)) continue;
      // One free slot for the box itself, or the pickup silently fails and the box despawns.
      if (this.freeSlots() < 1) {
        this.log.info('the bag is full — leaving the standing boxes for another trip');
        this.standingBoxes.unshift(position);
        break;
      }
      const ok = await this.reclaimShulker(
        block,
        block.name,
        this.countItem(block.name) + 1,
        this.bot.getControlState('sneak'),
      );
      if (!ok) {
        this.log.warn('stopping the box returns after a failed collection');
        break;
      }
      collected.set(block.name, (collected.get(block.name) ?? 0) + 1);
    }
    return collected;
  }

  /** Poll until the count moves off `baseline`, or the settle window elapses. */
  private async settleUntilChanged(itemName: string, baseline: number): Promise<number> {
    for (let i = 0; i < this.config.inventorySettleTicks; i += 1) {
      const now = this.countItem(itemName);
      if (now !== baseline) {
        return now;
      }
      await this.bot.waitForTicks(1);
    }
    return this.countItem(itemName);
  }

  /**
   * An air block beside the bot with something solid under it — AND HEADROOM ABOVE IT.
   *
   * The headroom is not cosmetic. A shulker box opens by sliding its lid upward, and vanilla refuses
   * to open one with a solid block above it: `ShulkerBoxBlockEntity` checks the space and the server
   * simply never sends a window. From the client that is indistinguishable from a hang — twenty
   * seconds of waiting, then a box broken to try again somewhere else. A bot restocking inside the
   * stash it is building is surrounded by ceilings, so this is the normal case here, not an edge one.
   */
  private findPlacementSpot(): { position: Vec3; reference: Block } | null {
    const feet = this.bot.entity.position.floored();
    const eyes = this.bot.entity.position.offset(0, 1.62, 0);

    /**
     * EVERY reachable cell, nearest first — not just the eight hugging the bot.
     *
     * The eight-cell version starved itself to death beside the gear chest: each gear-up leaves its
     * spent boxes standing there ("never broken, cannot despawn"), and after enough passes the bot
     * stood in a ring of its own litter, found all eight cells occupied, reported the supply chest
     * empty while it held thousands of chests, and ended the loop. The litter also builds the way
     * out — the TOP of a standing box is itself a valid spot (air above, lid room above that), so a
     * saturated floor still offers its own roof. The sweep covers both: farther floor cells and the
     * tops of the boxes already standing.
     */
    const candidates: Vec3[] = [];
    for (let dx = -3; dx <= 3; dx += 1) {
      for (let dz = -3; dz <= 3; dz += 1) {
        if (dx === 0 && dz === 0) continue; // the bot's own column — placement would clip the body
        for (const dy of [0, 1, -1, 2]) {
          candidates.push(feet.offset(dx, dy, dz));
        }
      }
    }
    candidates.sort(
      (a, b) => a.distanceTo(this.bot.entity.position) - b.distanceTo(this.bot.entity.position),
    );

    for (const position of candidates) {
      if (this.badSpots.has(`${position.x},${position.y},${position.z}`)) continue;
      // The click lands on the support's top face; measure reach to THAT, from the eyes.
      if (eyes.distanceTo(position.offset(0.5, 0, 0.5)) > 3.8) continue;
      const target = this.bot.blockAt(position);
      const support = this.bot.blockAt(position.offset(0, -1, 0));
      const headroom = this.bot.blockAt(position.offset(0, 1, 0));
      if (!target || !support || !headroom) {
        continue;
      }
      if (AIR.has(target.name) && AIR.has(headroom.name) && support.boundingBox === 'block') {
        return { position, reference: support };
      }
    }
    this.log.warn('nowhere within reach to set a shulker down with room for its lid to open');
    return null;
  }
}
