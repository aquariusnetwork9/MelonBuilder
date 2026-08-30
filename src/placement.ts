import type { Bot } from 'mineflayer';
import type { Block } from 'prismarine-block';
import { Vec3 } from 'vec3';

import type { BuildConfig } from './config.js';
import { Logger, local } from './logger.js';
import {
  DIRECTION_VECTORS,
  OPPOSITE,
  type Facing,
  type PlacementSpec,
  isHorizontal,
  itemNameFor,
  vectorFor,
  yawForChestFacing,
} from './geometry.js';

/** Blocks a placement may legally replace. Anything else means the position is already occupied. */
export const REPLACEABLE = new Set(['air', 'cave_air', 'void_air', 'water', 'lava', 'short_grass', 'grass', 'tall_grass', 'snow', 'fire']);

/**
 * Blocks that open a GUI on right-click.
 *
 * CORRECTION (from a live Musheor capture, 2026-08-09): I previously asserted that sneak is
 * MANDATORY here because every reference block above layer 0 is a container. That is wrong, and the
 * capture shows why. Musheor does not sneak while placing at all -- the only PRESS_SHIFT_KEY in the
 * whole capture is used to *descend*, not to place -- and it still builds the tower.
 *
 * The reason is that Musheor does not address the placement at a neighbouring block. It addresses
 * `block_place` AT THE TARGET POSITION with a synthetic `direction` (Printer's `AirPlaceSwap`), so
 * it never deliberately right-clicks the container underneath and never needs shift.
 *
 * Sneak is therefore a mitigation, not a requirement. The capture also shows the cost of skipping
 * it: seven `ClientboundOpenScreenPacket`s (container.hopper) fired inside ~50ms when Musheor
 * re-sent placements at positions that had already been filled -- clicking a real hopper opens it.
 * Keeping sneak latched costs nothing and suppresses that failure mode entirely, so the builder
 * still holds it; it is just no longer load-bearing.
 */
const INTERACTIVE = new Set([
  'chest', 'trapped_chest', 'ender_chest', 'barrel', 'hopper', 'dropper', 'dispenser',
  'furnace', 'blast_furnace', 'smoker', 'crafting_table', 'anvil', 'enchanting_table',
  'brewing_stand', 'beacon', 'lectern', 'loom', 'cartography_table', 'grindstone',
  'smithing_table', 'stonecutter', 'bell', 'note_block', 'jukebox', 'shulker_box',
]);

export interface Solution {
  readonly reference: Block;
  readonly faceVector: Vec3;
  /** Yaw the bot must hold when the packet is sent, or null if orientation ignores yaw. */
  readonly requiredYaw: number | null;
  readonly half: 'top' | 'bottom' | undefined;
}

export type PlaceOutcome =
  | { readonly kind: 'placed' }
  | { readonly kind: 'already-correct' }
  | { readonly kind: 'blocked'; readonly reason: string }
  | { readonly kind: 'out-of-reach'; readonly distance: number }
  | { readonly kind: 'no-material' }
  | { readonly kind: 'failed'; readonly reason: string };

function key(pos: Vec3): string {
  return `${pos.x},${pos.y},${pos.z}`;
}

function propertyOf(block: Block, name: string): string | null {
  try {
    const props = block.getProperties() as Record<string, unknown>;
    const value = props[name];
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

function facingOf(block: Block): string | null {
  return propertyOf(block, 'facing');
}

export class Placer {
  /** posKey -> attempt count. Ported from Printer's per-position retry bookkeeping. */
  private readonly attempts = new Map<string, number>();
  /** posKey -> epoch ms before which we will not retry. Printer's `placementTimeout` bench. */
  private readonly benchedUntil = new Map<string, number>();
  private lastYaw: number | null = null;

  constructor(
    private readonly bot: Bot,
    private readonly config: BuildConfig,
    private readonly log: Logger,
  ) {}

  /** True if this position is benched or has burned through its attempt budget. */
  isBenched(pos: Vec3): boolean {
    const k = key(pos);
    if ((this.attempts.get(k) ?? 0) >= this.config.maxPlaceAttempts) {
      return true;
    }
    const until = this.benchedUntil.get(k);
    return until !== undefined && Date.now() < until;
  }

  isExhausted(pos: Vec3): boolean {
    return (this.attempts.get(key(pos)) ?? 0) >= this.config.maxPlaceAttempts;
  }

  /**
   * Pick the reference block and clicked face for a spec.
   *
   * Hoppers: the face is forced. `faceVector` runs from the reference block to the target, and vanilla
   * sets `facing = opposite(clickedFace)`, so the hopper always ends up pointing back at whatever we
   * clicked. To make it feed into a container, click that container's face that points at the target.
   *
   * Chests: THIS PATH PLACES SINGLES ONLY. Doubles are built by `ChestPlacer`, which needs a
   * two-step force-pair sequence this solver has no way to express. The block below is preferred, and
   * the reason has changed: a vertical clicked face cannot trigger vanilla's force-pair branch at
   * all, so it is the one reference that is safe next to other chests. Horizontal faces are refused
   * against a chest for the same reason — clicking a single chest's side while sneaking is exactly
   * how an unplanned double forms, which then blocks whatever was meant to pair with it.
   */
  solve(spec: PlacementSpec): Solution | null {
    if (spec.block === 'hopper') {
      const facing = spec.facing ?? 'down';
      // reference = target + facing; faceVector = opposite(facing) = reference -> target.
      const referencePos = spec.pos.plus(vectorFor(facing));
      const reference = this.bot.blockAt(referencePos);
      if (!reference || !this.isClickable(reference)) {
        return null;
      }
      return {
        reference,
        faceVector: vectorFor(OPPOSITE[facing]),
        requiredYaw: null, // hopper orientation ignores yaw entirely
        half: undefined,
      };
    }

    // Chest: vertical faces first (they cannot force-pair), then non-chest neighbours.
    const candidates: Facing[] = ['down', 'up', 'north', 'south', 'west', 'east'];
    for (const from of candidates) {
      const referencePos = spec.pos.plus(vectorFor(from));
      const reference = this.bot.blockAt(referencePos);
      if (!reference || !this.isClickable(reference)) {
        continue;
      }
      const clickedFace = OPPOSITE[from];
      if (isHorizontal(clickedFace) && reference.name === 'chest') {
        continue;
      }
      const faceVector = vectorFor(clickedFace);
      const requiredYaw =
        spec.facing && isHorizontal(spec.facing) ? yawForChestFacing(spec.facing) : null;
      return {
        reference,
        faceVector,
        requiredYaw,
        // Only meaningful for horizontal faces; mineflayer ignores `half` when the face is vertical.
        half: isHorizontal(clickedFace) ? 'bottom' : undefined,
      };
    }
    return null;
  }

  /**
   * Attempt one placement. Assumes the caller already latched sneak on (see INTERACTIVE above) and
   * that the bot is in range. Every failure path benches the position rather than spinning on it.
   */
  async place(spec: PlacementSpec): Promise<PlaceOutcome> {
    const label = local(spec.offsetX, spec.layer, spec.offsetZ);

    const existing = this.bot.blockAt(spec.pos);
    if (existing && !REPLACEABLE.has(existing.name)) {
      if (existing.name === spec.block) {
        const want = spec.facing;
        const got = facingOf(existing);
        if (!want || !got || got === want) {
          return { kind: 'already-correct' };
        }
        return { kind: 'blocked', reason: `${label} holds a ${existing.name} facing ${got}, wanted ${want}` };
      }
      return { kind: 'blocked', reason: `${label} is occupied by ${existing.name}` };
    }

    const solution = this.solve(spec);
    if (!solution) {
      this.bench(spec.pos);
      return { kind: 'blocked', reason: `${label} has no clickable reference block yet` };
    }

    const distance = this.eyeDistanceTo(solution);
    if (distance > this.config.placementReach) {
      return { kind: 'out-of-reach', distance };
    }

    // Safety net for the sneak invariant. From layer 1 up the reference block is a container, and
    // right-clicking a container without sneaking opens it instead of placing against it. Builder
    // latches sneak for the whole run; this catches a refactor that breaks that, which would
    // otherwise present as the bot politely opening several thousand chests in a row.
    if (this.requiresSneak(solution) && !this.bot.getControlState('sneak')) {
      this.log.warn(
        `${label}: reference block is a ${solution.reference.name} but sneak is off — ` +
          're-latching, otherwise this opens the container instead of placing',
      );
      this.bot.setControlState('sneak', true);
      await this.bot.waitForTicks(2);
    }

    const itemName = itemNameFor(spec.block);
    const item = this.bot.inventory.items().find((candidate) => candidate.name === itemName);
    if (!item) {
      return { kind: 'no-material' };
    }

    try {
      if (this.bot.heldItem?.name !== itemName) {
        await this.bot.equip(item, 'hand');
      }

      // Chest facing is resolved server-side from the rotation the server currently believes we hold,
      // so the look has to land BEFORE the place packet. Printer solves this with an explicit
      // `rotation-delay` (default 2 ticks) and so do we; racing it yields chests facing the wrong way.
      if (solution.requiredYaw !== null) {
        if (this.lastYaw === null || Math.abs(this.lastYaw - solution.requiredYaw) > 1e-3) {
          await this.bot.look(solution.requiredYaw, 0, true);
          this.lastYaw = solution.requiredYaw;
          await this.bot.waitForTicks(this.config.rotationSettleTicks);
        }
      }

      await this.bot._placeBlockWithOptions(solution.reference, solution.faceVector, {
        // Keep our own yaw. mineflayer's default lookAt would aim at the clicked face and silently
        // clobber the rotation the chest orientation depends on.
        forceLook: 'ignore',
        swingArm: 'right',
        ...(solution.half ? { half: solution.half } : {}),
      });
    } catch (error) {
      this.recordFailure(spec.pos);
      const detail = error instanceof Error ? error.message : String(error);
      return { kind: 'failed', reason: `${label}: ${detail}` };
    }

    const verdict = await this.verify(spec, label);
    if (verdict.kind === 'placed') {
      this.attempts.delete(key(spec.pos));
      this.benchedUntil.delete(key(spec.pos));
    } else {
      this.recordFailure(spec.pos);
    }
    return verdict;
  }

  /**
   * Confirm the block landed and, for hoppers, that it landed facing the right way. A hopper facing
   * the wrong direction is worse than a missing one -- it silently drains the stash sideways -- so a
   * mis-oriented hopper is broken and re-placed rather than accepted.
   */
  private async verify(spec: PlacementSpec, label: string): Promise<PlaceOutcome> {
    await this.bot.waitForTicks(2);
    const placed = this.bot.blockAt(spec.pos);
    if (!placed || placed.name !== spec.block) {
      return { kind: 'failed', reason: `${label}: expected ${spec.block}, found ${placed?.name ?? 'nothing'}` };
    }

    /**
     * A chest from THIS path is meant to be a single -- doubles go through `ChestPlacer`. If one
     * comes back left or right it force-paired with a neighbour we did not choose, which is a defect
     * in two cells rather than one, and it is the exact failure a name-only check reports as success.
     */
    if (spec.block === 'chest') {
      const type = propertyOf(placed, 'type') ?? 'single';
      if (type !== 'single') {
        this.log.warn(
          `${label}: this chest came out as the ${type} half of a double -- it force-paired with a ` +
            'neighbour. Doubles must be built through ChestPlacer, which chooses both halves.',
        );
        return { kind: 'failed', reason: `${label}: unplanned double (type ${type})` };
      }
    }

    const want = spec.facing;
    const got = facingOf(placed);
    if (!want || !got || got === want) {
      return { kind: 'placed' };
    }

    if (spec.block === 'hopper') {
      this.log.warn(`${label}: hopper faces ${got}, wanted ${want} — breaking to retry`);
      try {
        await this.bot.dig(placed, true);
        await this.bot.waitForTicks(4);
      } catch (error) {
        this.log.fail(`${label}: could not break mis-oriented hopper`, error);
      }
      return { kind: 'failed', reason: `${label}: hopper faced ${got}` };
    }

    // A chest facing the wrong way is cosmetic and does not affect storage, so it is reported and kept.
    this.log.warn(`${label}: chest faces ${got}, wanted ${want} — keeping it (storage is unaffected)`);
    return { kind: 'placed' };
  }

  private isClickable(block: Block): boolean {
    if (REPLACEABLE.has(block.name)) {
      return false;
    }
    // boundingBox 'block' filters out things like torches and rails that cannot be built against.
    return block.boundingBox === 'block';
  }

  /** True if the reference block would open a GUI, meaning sneak is mandatory for this placement. */
  private requiresSneak(solution: Solution): boolean {
    return INTERACTIVE.has(solution.reference.name) || solution.reference.name.endsWith('_shulker_box');
  }

  private eyeDistanceTo(solution: Solution): number {
    const position = this.bot.entity.position;
    const eye = new Vec3(position.x, position.y + (this.bot.entity.height ?? 1.8) * 0.9, position.z);
    const fv = solution.faceVector;
    const hit = solution.reference.position.offset(
      0.5 + fv.x * 0.5,
      0.5 + fv.y * 0.5,
      0.5 + fv.z * 0.5,
    );
    return eye.distanceTo(hit);
  }

  private recordFailure(pos: Vec3): void {
    const k = key(pos);
    this.attempts.set(k, (this.attempts.get(k) ?? 0) + 1);
    this.bench(pos);
  }

  private bench(pos: Vec3): void {
    this.benchedUntil.set(key(pos), Date.now() + this.config.placeRetryTicks * 50);
  }

  /** Positions that burned through their attempt budget — surfaced in the final report. */
  exhaustedCount(): number {
    let count = 0;
    for (const attempts of this.attempts.values()) {
      if (attempts >= this.config.maxPlaceAttempts) {
        count += 1;
      }
    }
    return count;
  }

  /** Clear the cached yaw so the next oriented placement re-sends its look. */
  invalidateRotation(): void {
    this.lastYaw = null;
  }
}
