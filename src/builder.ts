import type { Bot } from 'mineflayer';
import type { Block } from 'prismarine-block';
import pathfinderPackage from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';

import type { BuildConfig, StashSite } from './config.js';
import { Logger, dist, local, progress } from './logger.js';
import {
  PITCH_DOWN,
  type PlacementSpec,
  generatePlacements,
  itemNameFor,
  materialBill,
} from './geometry.js';
import { Restocker } from './inventory.js';
import { Placer } from './placement.js';
import { applyTravelRules, waitForColumn } from './world.js';

const { Movements, goals } = pathfinderPackage;
const { GoalBlock } = goals;

export interface BuildReport {
  readonly planned: number;
  readonly placed: number;
  readonly alreadyPresent: number;
  readonly unplaced: number;
  readonly layersReached: number;
  readonly stoppedBecause: string;
}

/** How much of a material to top up to when the bot runs dry mid-build. */
const RESTOCK_TARGET = 64 * 4;

/**
 * The column the bot pillars up in. Defaults to the middle of the tower's west face, which is the
 * best single standing spot for a rectangular footprint — centring on the side keeps the two far
 * corners equidistant instead of stranding one of them.
 */
export function scaffoldColumnFor(site: StashSite): Vec3 {
  return site.scaffoldColumn ?? site.tower.origin.offset(-1, 0, Math.floor((site.tower.depth - 1) / 2));
}

/** Horizontal reach available for the footprint, after reserving budget for the vertical component. */
function horizontalBudget(config: BuildConfig): number {
  // The bot works a band roughly level with its eyes, but a corner cell can still sit ~1 block off
  // vertically. Reserving that keeps the builder from accepting a footprint it will silently leave
  // holes in, which is a much worse failure than refusing up front.
  return config.placementReach - 1.2;
}

/** Worst-corner distance from the pillaring column for a given footprint. */
function worstCornerDistance(site: StashSite, column: Vec3): number {
  const { tower } = site;
  const corners = [
    tower.origin.offset(0, 0, 0),
    tower.origin.offset(tower.width - 1, 0, 0),
    tower.origin.offset(0, 0, tower.depth - 1),
    tower.origin.offset(tower.width - 1, 0, tower.depth - 1),
  ];
  return Math.max(...corners.map((c) => Math.hypot(c.x - column.x, c.z - column.z)));
}

/** Largest square footprint reachable from one adjacent, side-centred column at this reach. */
export function maxSquareFootprint(config: BuildConfig): number {
  const budget = horizontalBudget(config);
  for (let n = 1; n <= 8; n += 1) {
    // Column one block west, centred on the west face.
    const columnZ = Math.floor((n - 1) / 2);
    const worst = Math.max(Math.hypot(n, columnZ), Math.hypot(n, n - 1 - columnZ));
    if (worst > budget) {
      return n - 1;
    }
  }
  return 8;
}

/**
 * Check the footprint is actually buildable from a single pillaring column before we fly anywhere.
 * Every cell has to stay inside the server's interaction reach from that column, and the limit is
 * tighter than it looks: at the default 4.0 reach only a 2x2 fits. Bigger stashes are built as
 * several adjacent towers, which is also what hand-built stashes actually look like.
 *
 * Pure function of the config — no bot required, so `npm run plan` can call it offline.
 */
export function validateGeometry(
  config: BuildConfig,
  site: StashSite,
): { ok: boolean; message: string } {
  const { tower } = site;
  const column = scaffoldColumnFor(site);

  for (let ox = 0; ox < tower.width; ox += 1) {
    for (let oz = 0; oz < tower.depth; oz += 1) {
      const cell = tower.origin.offset(ox, 0, oz);
      if (cell.x === column.x && cell.z === column.z) {
        return { ok: false, message: 'the scaffold column is inside the tower footprint — move it outside' };
      }
    }
  }

  const worst = worstCornerDistance(site, column);
  const budget = horizontalBudget(config);
  if (worst > budget) {
    const max = maxSquareFootprint(config);
    return {
      ok: false,
      message:
        `the far corner of this ${tower.width}x${tower.depth} footprint sits ${worst.toFixed(2)} blocks ` +
        `from the scaffold column, but only ${budget.toFixed(2)} is reachable at PLACEMENT_REACH=` +
        `${config.placementReach}. Largest workable square here is ${max}x${max} — either shrink the ` +
        `footprint and build adjacent towers, or raise PLACEMENT_REACH if the server allows more.`,
    };
  }
  return {
    ok: true,
    message: `worst corner is ${worst.toFixed(2)} blocks from the column (budget ${budget.toFixed(2)})`,
  };
}

export class Builder {
  private readonly placer: Placer;
  private readonly restocker: Restocker;
  private placed = 0;
  private alreadyPresent = 0;

  constructor(
    private readonly bot: Bot,
    private readonly config: BuildConfig,
    private readonly site: StashSite,
    private readonly log: Logger,
  ) {
    this.placer = new Placer(bot, config, log);
    this.restocker = new Restocker(bot, config, log);
  }

  private scaffoldColumn(): Vec3 {
    return scaffoldColumnFor(this.site);
  }

  /** Material bill, so the operator can load the bot before it leaves. */
  bill(): Map<string, number> {
    return materialBill(generatePlacements(this.site.tower));
  }

  async run(): Promise<BuildReport> {
    const placements = generatePlacements(this.site.tower);
    const remaining = new Map<string, PlacementSpec>();
    for (const spec of placements) {
      remaining.set(`${spec.pos.x},${spec.pos.y},${spec.pos.z}`, spec);
    }

    this.log.info(`plan: ${placements.length} blocks across ${this.site.tower.height} layers`);
    for (const [item, count] of this.bill()) {
      this.log.info(`  needs ${count}x ${item}`);
    }

    await this.moveToScaffoldColumn();
    await this.ensureFoundation();

    // Latch sneak for the whole build. From layer 1 up, every reference block is a container, and a
    // non-sneaking right-click on a container opens it instead of placing against it. mineflayer does
    // not do this for us — its own generic_place carries a "TODO: tell the server that we are
    // sneaking" — so it has to be held here.
    this.bot.setControlState('sneak', true);

    let stalledPasses = 0;
    let stoppedBecause = 'completed';

    try {
      while (remaining.size > 0) {
        const placedThisPass = await this.placementPass(remaining);

        if (placedThisPass > 0) {
          stalledPasses = 0;
          continue;
        }

        // Nothing landed this pass. Either we are out of materials, or out of reach.
        const restocked = await this.restockIfNeeded(remaining);
        if (restocked) {
          stalledPasses = 0;
          continue;
        }

        const climbed = await this.pillarUp();
        if (climbed) {
          stalledPasses = 0;
          continue;
        }

        stalledPasses += 1;
        if (stalledPasses >= 3) {
          stoppedBecause = 'stalled: could not place, restock, or climb';
          this.log.warn(stoppedBecause);
          break;
        }
        await this.bot.waitForTicks(20);
      }
    } finally {
      this.bot.setControlState('sneak', false);
      this.bot.clearControlStates();
    }

    const layersReached = this.layersCompleted(remaining);
    return {
      planned: placements.length,
      placed: this.placed,
      alreadyPresent: this.alreadyPresent,
      unplaced: remaining.size,
      layersReached,
      stoppedBecause,
    };
  }

  /** One sweep over everything currently reachable. Returns how many blocks landed. */
  private async placementPass(remaining: Map<string, PlacementSpec>): Promise<number> {
    const eye = this.bot.entity.position;
    const ordered = [...remaining.values()]
      .filter((spec) => !this.placer.isBenched(spec.pos))
      .sort((a, b) => {
        if (a.layer !== b.layer) {
          return a.layer - b.layer; // bottom-up: the layer below is what we click against
        }
        return a.pos.distanceTo(eye) - b.pos.distanceTo(eye);
      });

    let landed = 0;
    for (const spec of ordered) {
      const outcome = await this.placer.place(spec);
      const label = local(spec.offsetX, spec.layer, spec.offsetZ);

      switch (outcome.kind) {
        case 'placed':
          remaining.delete(`${spec.pos.x},${spec.pos.y},${spec.pos.z}`);
          this.placed += 1;
          landed += 1;
          if (this.placed % 25 === 0) {
            this.log.info(progress(this.placed + this.alreadyPresent, remaining.size + this.placed + this.alreadyPresent, this.placed));
          }
          break;

        case 'already-correct':
          remaining.delete(`${spec.pos.x},${spec.pos.y},${spec.pos.z}`);
          this.alreadyPresent += 1;
          break;

        case 'out-of-reach':
          // Expected constantly — the band above us is simply not reachable yet.
          break;

        case 'no-material':
          this.log.debug(`${label}: out of ${itemNameFor(spec.block)}`);
          break;

        case 'blocked':
        case 'failed':
          this.log.debug(outcome.reason);
          break;
      }

      if (this.placer.isExhausted(spec.pos)) {
        this.log.warn(`${label}: giving up after ${this.config.maxPlaceAttempts} attempts`);
        remaining.delete(`${spec.pos.x},${spec.pos.y},${spec.pos.z}`);
      }
    }
    return landed;
  }

  /** Top up any material the remaining work needs and we no longer hold. Returns true if we gained any. */
  private async restockIfNeeded(remaining: Map<string, PlacementSpec>): Promise<boolean> {
    const needed = new Set<string>();
    for (const spec of remaining.values()) {
      needed.add(itemNameFor(spec.block));
    }
    needed.add(this.site.scaffoldItem);

    let gained = false;
    for (const itemName of needed) {
      if (this.restocker.countItem(itemName) > 0) {
        continue;
      }
      const before = this.restocker.countItem(itemName);
      const after = await this.restocker.ensureMaterial(itemName, RESTOCK_TARGET);
      if (after > before) {
        gained = true;
      }
    }

    if (gained) {
      // Restocking moved the bot's head and hand; the cached placement rotation is no longer valid.
      this.placer.invalidateRotation();
    }
    return gained;
  }

  /** Walk to the pillaring column and stand on it. */
  private async moveToScaffoldColumn(): Promise<void> {
    const column = this.scaffoldColumn();
    this.log.info(`moving to the scaffold column (${dist(this.bot.entity.position.distanceTo(column))} away)`);

    // Gate on the destination column being loaded. pathfinder's A* fails hard when asked to path
    // into an unloaded chunk, and straight after an elytra landing the site frequently is not
    // loaded yet — the bot arrives faster than the server streams the terrain.
    try {
      await waitForColumn(this.bot, column, 30_000);
    } catch {
      this.log.warn('scaffold column never loaded — building from where we stand');
      return;
    }

    const movements = new Movements(this.bot);
    applyTravelRules(movements);
    this.bot.pathfinder.setMovements(movements);
    try {
      // A deadline, not just a think budget: `goto` resolves on ARRIVAL, so a bot that never arrives
      // hangs here forever with nothing logged. See the note in chests.ts — the same omission there
      // cost whole passes in silence and read as a pathfinding bug for weeks.
      await Promise.race([
        this.bot.pathfinder.goto(new GoalBlock(column.x, column.y, column.z)),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('the walk onto the scaffold column timed out')), 30_000),
        ),
      ]);
    } catch (error) {
      this.bot.pathfinder.setGoal(null);
      this.log.fail('could not path onto the scaffold column — building from where we stand', error);
    }
    this.placer.invalidateRotation();
  }

  /**
   * The first layer needs something solid beneath it to click against. If the tower origin is over
   * air, lay a scaffold floor under the footprint first.
   */
  private async ensureFoundation(): Promise<void> {
    const { tower } = this.site;
    for (let ox = 0; ox < tower.width; ox += 1) {
      for (let oz = 0; oz < tower.depth; oz += 1) {
        const below = tower.origin.offset(ox, -1, oz);
        const block = this.bot.blockAt(below);
        if (block && block.boundingBox === 'block') {
          continue;
        }
        const support = this.highestSupportBelow(below);
        if (!support) {
          this.log.warn(`no support under ${local(ox, -1, oz)} and nothing to build from — first layer may fail`);
          continue;
        }
        const item = this.bot.inventory.items().find((i) => i.name === this.site.scaffoldItem);
        if (!item) {
          this.log.warn('no scaffold material to lay a foundation');
          return;
        }
        try {
          await this.bot.equip(item, 'hand');
          this.bot.setControlState('sneak', true);
          await this.bot._placeBlockWithOptions(support, new Vec3(0, 1, 0), {
            forceLook: true,
            swingArm: 'right',
          });
          await this.bot.waitForTicks(4);
        } catch (error) {
          this.log.fail('could not lay foundation block', error);
        } finally {
          this.bot.setControlState('sneak', false);
          this.placer.invalidateRotation();
        }
      }
    }
  }

  /**
   * Pillar up one block: jump, and place a scaffold block underneath at the apex.
   *
   * This — not elytra — is how the bot gains height during a build. You cannot hover on an elytra,
   * and a placement needs the bot to hold station for a rotation settle plus a place packet.
   */
  private async pillarUp(): Promise<boolean> {
    const ceiling = this.site.tower.origin.y + this.site.tower.height + 2;
    if (this.bot.entity.position.y >= ceiling) {
      return false;
    }

    let item = this.bot.inventory.items().find((i) => i.name === this.site.scaffoldItem);
    if (!item) {
      await this.restocker.ensureMaterial(this.site.scaffoldItem, 64);
      item = this.bot.inventory.items().find((i) => i.name === this.site.scaffoldItem);
      if (!item) {
        this.log.warn(`out of ${this.site.scaffoldItem} — cannot climb any higher`);
        return false;
      }
    }

    try {
      await this.bot.equip(item, 'hand');
    } catch (error) {
      this.log.fail('could not equip scaffold material', error);
      return false;
    }

    // Stop any drift so the block lands under the bot rather than beside it.
    this.bot.setControlState('forward', false);
    this.bot.setControlState('back', false);
    this.bot.setControlState('left', false);
    this.bot.setControlState('right', false);
    await this.bot.look(this.bot.entity.yaw, PITCH_DOWN, true);
    this.placer.invalidateRotation();
    await this.bot.waitForTicks(2);

    const startY = this.bot.entity.position.y;
    this.bot.setControlState('jump', true);

    let placedUnderfoot = false;
    for (let tick = 0; tick < 20; tick += 1) {
      await this.bot.waitForTicks(1);
      if (this.bot.entity.position.y - startY < 1.05) {
        continue;
      }
      const support = this.highestSupportBelow(this.bot.entity.position.floored());
      if (!support) {
        break;
      }
      try {
        await this.bot._placeBlockWithOptions(support, new Vec3(0, 1, 0), {
          forceLook: 'ignore',
          swingArm: 'right',
        });
        placedUnderfoot = true;
      } catch {
        // Missed the apex window; the next pass will try again.
      }
      break;
    }

    this.bot.setControlState('jump', false);
    await this.bot.waitForTicks(8);

    const climbed = this.bot.entity.position.y >= startY + 0.9;
    if (climbed) {
      this.log.debug(`climbed to layer ${Math.floor(this.bot.entity.position.y - this.site.tower.origin.y)}`);
    } else if (placedUnderfoot) {
      this.log.debug('placed a scaffold block but did not gain height');
    }
    return climbed;
  }

  /** Nearest solid block below `from` (defaults to the bot), searching down a few blocks. */
  private highestSupportBelow(from?: Vec3): Block | null {
    const origin = (from ?? this.bot.entity.position).floored();
    for (let dy = 1; dy <= 4; dy += 1) {
      const block = this.bot.blockAt(origin.offset(0, -dy, 0));
      if (block && block.boundingBox === 'block') {
        return block;
      }
    }
    return null;
  }

  /** Layers finished from the bottom up — stops at the first layer with anything outstanding. */
  private layersCompleted(remaining: Map<string, PlacementSpec>): number {
    const unfinished = new Set<number>();
    for (const spec of remaining.values()) {
      unfinished.add(spec.layer);
    }
    let complete = 0;
    for (let layer = 0; layer < this.site.tower.height; layer += 1) {
      if (unfinished.has(layer)) {
        break;
      }
      complete += 1;
    }
    return complete;
  }
}
