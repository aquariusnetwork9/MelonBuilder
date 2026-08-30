/**
 * The double-chest executor.
 *
 * `src/plan/chests.ts` decides WHAT to do — it is pure, and every rule in it is proved offline before
 * a chest is placed. This file does it: equips, sneaks, aims, clicks, digs, and reads the world back
 * after every single action.
 *
 * The shape is a loop, not a script:
 *
 *     read both cells -> ask the planner for one step -> perform it -> read both cells -> ...
 *
 * which costs an extra world read per step and buys the thing the operator actually asked for. A
 * scripted "place A, place B, assume it worked" cannot tell the difference between a pair and two
 * chests standing next to each other, and that difference is invisible to every per-block check: both
 * blocks are chests, both face the right way, and `type` is set by the world rather than by us. The
 * survey measured it at 18 of 3,379 built pairs in the existing site. At 18,816 pairs that is roughly
 * a hundred defects you would find after the build, by hand, with a pickaxe.
 *
 * THE SNEAK INVARIANT. Force-pairing only happens when the server believes the player is holding
 * shift, and mineflayer's `setControlState` is edge-triggered: asking for sneak when it already
 * thinks sneak is on sends nothing. After a teleport, respawn or reconnect the server has forgotten
 * and the bot has not, and every chest from that point on comes out single with no error anywhere.
 * So the latch is re-sent explicitly, and a second half that comes back `single` is treated as
 * evidence the latch was lost rather than as bad luck.
 */
import type { Bot } from 'mineflayer';
import type { Block } from 'prismarine-block';
import { Vec3 } from 'vec3';

import { SINGLE_SAFE_FACE, airPlaceFields } from './airplace.js';

/**
 * How long to wait for an air-placed block to appear, in ticks. Generous on purpose: this covers a
 * round trip to an anarchy server through a residential proxy, and the cost of waiting is paid only
 * when the placement genuinely failed.
 */
const AIR_PLACE_CONFIRM_TICKS = 12;

import type { BuildConfig } from './config.js';
import { OPPOSITE, type Facing, vectorFor, yawForChestFacing } from './geometry.js';
import type { Logger } from './logger.js';
import { REPLACEABLE } from './placement.js';
import {
  MAX_PAIR_STEPS,
  type ChestCell,
  type ChestPair,
  type Half,
  type Horizontal,
  type Occupant,
  describeOccupant,
  faceForPartnerPlacement,
  nextStep,
} from './plan/chests.js';

export type PairOutcome =
  | { readonly kind: 'built'; readonly steps: number; readonly placed: number; readonly broken: number }
  | { readonly kind: 'already-correct' }
  /** Nothing was touched — move closer and call again. */
  | { readonly kind: 'out-of-reach'; readonly distance: number }
  | { readonly kind: 'no-material' }
  /**
   * There is no block anywhere beside this pair to build against — almost always the layer below is
   * missing. Distinct from 'gave-up' because it is not a fault and not worth retrying: the fix is to
   * build what goes underneath first, and reporting it as a failure hides a whole missing floor
   * inside a pile of generic errors.
   */
  | { readonly kind: 'no-support' }
  | {
      readonly kind: 'gave-up';
      readonly reason: string;
      readonly steps: number;
      readonly placed: number;
      readonly broken: number;
    };

/**
 * A pair to build, with `first`/`second` carrying WORLD coordinates.
 *
 * The geometry in `plan/chests.ts` is frame-agnostic — it only ever asks for facings, types and
 * which way is which — so the same `ChestPair` type serves for schematic-local planning and for
 * world-coordinate execution. `label` is what gets logged; the coordinates never do.
 */
export interface PairJob {
  readonly plan: ChestPair;
  readonly label: string;
}

const CHEST_ITEM = 'chest';

/** Faces to try when placing a half as a deliberate SINGLE, best first. */
const SINGLE_REFERENCE_ORDER: readonly Facing[] = ['down', 'up', 'north', 'south', 'west', 'east'];

export class ChestPlacer {
  /** Whether we have sent a sneak latch the server should still be honouring. */
  private sneakLatched = false;
  private lastYaw: number | null = null;
  /** Second halves that came back single — the signature of a lost sneak latch. */
  private forcePairMisses = 0;
  /** Air placements the server did not honour. Non-zero means the technique is not working here. */
  private airPlaceRefusals = 0;
  private airPlacements = 0;
  /**
   * On by default, because it only ever runs where the alternative is giving up — a pair with no
   * neighbour to click was previously reported `no-support` and left unbuilt. `CHEST_AIRPLACE=0`
   * turns it off if the server ever stops honouring it.
   */
  private readonly airPlaceEnabled = process.env['CHEST_AIRPLACE'] !== '0';

  constructor(
    private readonly bot: Bot,
    private readonly config: BuildConfig,
    private readonly log: Logger,
  ) {}

  /** Force the sneak latch to be re-sent. Call after anything that moves the bot between worlds. */
  invalidate(): void {
    this.sneakLatched = false;
    this.lastYaw = null;
  }

  /** How many blocks went in with no neighbour to click, and how many the server threw away. */
  airPlaceReport(): { placed: number; refused: number } {
    return { placed: this.airPlacements, refused: this.airPlaceRefusals };
  }

  missedForcePairs(): number {
    return this.forcePairMisses;
  }

  /**
   * Bring one pair to the state the schematic asks for, or report why not.
   *
   * Every iteration re-reads both cells, so a step that silently did nothing is caught immediately
   * and retried rather than counted as progress.
   */
  async build(job: PairJob): Promise<PairOutcome> {
    const { plan, label } = job;
    let placed = 0;
    let broken = 0;

    for (let step = 1; step <= MAX_PAIR_STEPS; step += 1) {
      const seen = this.observePair(plan);
      const action = nextStep(plan, seen);

      switch (action.kind) {
        case 'done':
          return placed === 0 && broken === 0
            ? { kind: 'already-correct' }
            : { kind: 'built', steps: step - 1, placed, broken };

        case 'impossible':
          return { kind: 'gave-up', reason: action.why, steps: step - 1, placed, broken };

        case 'break': {
          const target = this.positionOf(plan, action.which);
          const reach = this.reachToBlock(target);
          if (reach > this.config.placementReach) {
            return { kind: 'out-of-reach', distance: reach };
          }
          this.log.debug(`${label}: ${action.why} — breaking the ${action.which} half`);
          if (!(await this.breakAt(target, label))) {
            return { kind: 'gave-up', reason: `could not break the ${action.which} half`, steps: step, placed, broken };
          }
          broken += 1;
          break;
        }

        case 'place': {
          const outcome = await this.performPlace(plan, action.which, action.against, label);
          if (outcome === 'no-material') {
            return { kind: 'no-material' };
          }
          if (outcome === 'no-support') {
            return { kind: 'no-support' };
          }
          if (outcome === 'out-of-reach') {
            return { kind: 'out-of-reach', distance: this.reachToBlock(this.positionOf(plan, action.which)) };
          }
          if (outcome === 'placed') {
            placed += 1;
          }
          // 'failed' falls through: the next read decides what to do about it.
          break;
        }
      }
    }

    const seen = this.observePair(plan);
    return {
      kind: 'gave-up',
      reason:
        `still not a valid double after ${MAX_PAIR_STEPS} steps ` +
        `(first: ${describeOccupant(seen.first)}; second: ${describeOccupant(seen.second)})`,
      steps: MAX_PAIR_STEPS,
      placed,
      broken,
    };
  }

  /* ---------------------------------------------------------------------------------------------
   * Reading the world
   * ------------------------------------------------------------------------------------------- */

  private positionOf(plan: ChestPair, which: Half): Vec3 {
    const cell: ChestCell = which === 'first' ? plan.first : plan.second;
    return new Vec3(cell.x, cell.y, cell.z);
  }

  private observePair(plan: ChestPair): { first: Occupant; second: Occupant } {
    return {
      first: this.observe(this.positionOf(plan, 'first')),
      second: this.observe(this.positionOf(plan, 'second')),
    };
  }

  private observe(position: Vec3): Occupant {
    const block = this.bot.blockAt(position);
    if (!block) return { kind: 'unknown' };
    if (REPLACEABLE.has(block.name)) return { kind: 'empty' };
    if (block.name !== CHEST_ITEM) return { kind: 'foreign', name: block.name };
    let facing = '';
    let type = 'single';
    try {
      const properties = block.getProperties() as Record<string, unknown>;
      facing = String(properties['facing'] ?? '');
      type = String(properties['type'] ?? 'single');
    } catch {
      // A chest whose state cannot be read is not a chest we can trust; treat it as a mismatch and
      // let the planner break it rather than guessing that it is fine.
      return { kind: 'chest', facing: '', type: '' };
    }
    return { kind: 'chest', facing, type };
  }

  /* ---------------------------------------------------------------------------------------------
   * Acting
   * ------------------------------------------------------------------------------------------- */

  private async performPlace(
    plan: ChestPair,
    which: Half,
    against: 'reference' | 'partner',
    label: string,
  ): Promise<'placed' | 'failed' | 'no-material' | 'out-of-reach' | 'no-support'> {
    if (!this.hasChest()) {
      return 'no-material';
    }

    const target = this.positionOf(plan, which);
    const facing = plan.first.facing;

    /**
     * A block cannot be placed inside a player, and the server does not complain — it just does
     * nothing. Report it as out-of-reach so the caller walks somewhere else, which is the only thing
     * that actually fixes it. Retrying from the same spot is the one thing guaranteed not to.
     */
    if (this.standingIn(target)) {
      /**
       * STEP OFF IT. DO NOT JUST REPORT IT.
       *
       * This was the single biggest killer of the tower run: 243 of the pair failures in one debug
       * pass were "the bot is standing in the half's cell", and every one of them ended the same
       * way. Returning out-of-reach asked the caller to walk somewhere else — but the caller's walk
       * targets the PAIR, so it paths straight back onto the cell it just left, ten times, fifty
       * seconds a pair, until the stall watchdog recycled the whole pass. Every bot was doing this.
       *
       * The comment this replaces had it exactly right — "retrying from the same spot is the one
       * thing guaranteed not to work" — and then returned a code that guaranteed precisely that.
       * Nobody upstream can fix this, because only here do we know which cell is occupied, so move
       * out of it here and carry on with the placement.
       */
      if (await this.stepOffCell(target, label)) {
        this.log.debug(`${label}: stepped out of the ${which} half's cell`);
      } else {
        this.log.debug(`${label}: standing in the ${which} half's cell and could not step clear`);
        return 'out-of-reach';
      }
    }

    let reference: Block | null;
    let faceVector: Vec3;

    if (against === 'partner') {
      const partnerPos = this.positionOf(plan, which === 'first' ? 'second' : 'first');
      reference = this.bot.blockAt(partnerPos);
      if (!reference || reference.name !== CHEST_ITEM) {
        // The planner saw a chest there a moment ago; the world disagrees now. Re-read and re-plan.
        return 'failed';
      }
      faceVector = vectorFor(faceForPartnerPlacement(plan, which));
    } else {
      const solved = this.referenceForSingle(target);
      if (!solved) {
        /**
         * "I cannot see it" is not "it is not there".
         *
         * `blockAt` returns null for a chunk the bot has not been sent, and the reference search
         * skips nulls — so a pair on the far side of the site reported "nothing to build against",
         * which reads as a missing floor. It cost a wrong diagnosis once already: eighty of these
         * were reported as a half-built quartz floor when the floor was complete and simply out of
         * render distance. Unloaded means come back when we are closer, not give up.
         */
        const below = this.bot.blockAt(target.offset(0, -1, 0));
        if (below === null) {
          this.log.debug(`${label}: the chunk under the ${which} half is not loaded — moving closer`);
          return 'out-of-reach';
        }
        /**
         * NOTHING TO CLICK IS NOT NOTHING TO DO.
         *
         * This used to be the end of the road, and it is the single biggest source of unbuilt pairs
         * on the site — 412 of 500 in one pass. There is no neighbour to right-click because the
         * chest banks float, and waiting for one means waiting for work that is itself blocked the
         * same way.
         *
         * So address the placement at the empty cell instead. See airplace.ts for why the server
         * treats that as the same operation, and why a vertical face makes the result a guaranteed
         * SINGLE — which is what this branch wants, since the pair is formed by the SECOND half
         * force-pairing against this one.
         */
        if (this.airPlaceEnabled) {
          const reach = this.reachToBlock(target);
          if (reach > this.config.placementReach) {
            return 'out-of-reach';
          }
          return this.performAirPlace(target, facing, label, which);
        }
        this.log.debug(`${label}: nothing to build the ${which} half against — below it is ${below.name}`);
        return 'no-support';
      }
      reference = solved.block;
      faceVector = solved.faceVector;
    }

    const distance = this.reachToFace(reference, faceVector);
    if (distance > this.config.placementReach) {
      return 'out-of-reach';
    }

    try {
      await this.equipChest();
      await this.ensureSneak();

      /**
       * The rotation only matters for a half placed as a single, but it is set for both: it is free
       * when unchanged (the cache skips the look, and both halves of a pair share a facing), and if a
       * force-pair ever fails to trigger, the fallback single at least comes out facing correctly,
       * which turns a two-step repair into a one-step one.
       */
      await this.faceFor(facing);

      await this.bot._placeBlockWithOptions(reference, faceVector, {
        // mineflayer's default would aim at the clicked face and clobber the rotation the single's
        // facing depends on.
        forceLook: 'ignore',
        swingArm: 'right',
      });
    } catch (error) {
      this.log.debug(`${label}: placing the ${which} half failed: ${error instanceof Error ? error.message : String(error)}`);
      return 'failed';
    }

    await this.bot.waitForTicks(2);

    /**
     * A force-paired half that comes back SINGLE is the fingerprint of a sneak latch the server is
     * not honouring — the placement itself succeeded, so nothing throws and nothing looks wrong. Say
     * so, and re-send the latch before the next attempt, because otherwise every remaining chest in
     * the build comes out single in exactly the same silent way.
     */
    if (against === 'partner') {
      const landed = this.observe(target);
      if (landed.kind === 'chest' && landed.type === 'single') {
        this.forcePairMisses += 1;
        this.log.warn(
          `${label}: the ${which} half force-paired into a SINGLE — the server is not seeing us sneak. ` +
            're-latching sneak and retrying',
        );
        await this.relatchSneak();
      }
    }

    return 'placed';
  }

  /**
   * Place into empty air, with no reference block.
   *
   * Deliberately NOT sneaking. Sneak is what arms the force-pair branch, and this half is meant to
   * come out single — the vertical face already guarantees that, so un-sneaking is belt and braces
   * against a future change to the face. The rotation still matters and is still set: a single's
   * facing comes from the player's yaw either way.
   */
  private async performAirPlace(
    target: Vec3,
    facing: Horizontal,
    label: string,
    which: Half,
  ): Promise<'placed' | 'failed'> {
    try {
      await this.equipChest();
      await this.releaseSneak();
      await this.faceFor(facing);

      this.bot.swingArm('right');
      this.bot._client.write('block_place', airPlaceFields(target, SINGLE_SAFE_FACE));
    } catch (error) {
      this.log.debug(`${label}: air-placing the ${which} half failed: ${error instanceof Error ? error.message : String(error)}`);
      return 'failed';
    }

    /**
     * WAIT FOR THE BLOCK, do not assume a fixed number of ticks.
     *
     * The first live run read back after a flat two ticks and scored 3 honoured against 113 refused —
     * which read as "the server does not allow this" and is nothing of the sort. The ordinary path
     * does not have this problem because `_placeBlockWithOptions` waits for a blockUpdate event; a
     * raw packet has nothing to wait on, and 100ms is inside the round trip to 6b6t through a proxy.
     * Polling to a deadline costs nothing when the block arrives promptly and is honest when it does
     * not.
     */
    const landed = await this.awaitBlockAt(target, AIR_PLACE_CONFIRM_TICKS);
    if (landed.kind !== 'chest') {
      this.airPlaceRefusals += 1;
      this.log.debug(`${label}: air placement was not honoured — the cell is still ${describeOccupant(landed)}`);
      return 'failed';
    }
    this.airPlacements += 1;
    return 'placed';
  }

  /** Poll until a block shows up in the cell, or the deadline passes. Returns whatever is there. */
  private async awaitBlockAt(target: Vec3, ticks: number): Promise<Occupant> {
    let seen = this.observe(target);
    for (let waited = 0; waited < ticks && seen.kind === 'empty'; waited += 1) {
      await this.bot.waitForTicks(1);
      seen = this.observe(target);
    }
    return seen;
  }

  /**
   * Pick a reference block that will produce a SINGLE.
   *
   * Vertical faces first, and not as a fallback: a vertical clicked face cannot trigger the
   * force-pair branch at all, so it is safe even when the block below happens to be a chest. That is
   * the common case in a stash — the layer underneath is chests — and it is why this preference
   * survives from the old solver even though the old solver used it for the wrong reason.
   *
   * Horizontal faces are only allowed against a NON-chest, because clicking a single chest's side
   * while sneaking is precisely how a force-pair happens, and a pair formed with an unplanned
   * neighbour is a defect that then blocks two other pairs.
   *
   * REACH IS NOT CHECKED HERE, deliberately. Folding it in returns null for a perfectly good
   * reference block that simply happens to be five blocks away, and null means "there is nothing to
   * build against" — so the caller reported failure instead of out-of-reach, the driver never walked
   * closer, and the pair burned its whole step budget standing still. Whether a reference EXISTS and
   * whether the bot can currently touch it are two different questions with two different answers.
   */
  private referenceForSingle(target: Vec3): { block: Block; faceVector: Vec3 } | null {
    let fallback: { block: Block; faceVector: Vec3 } | null = null;
    for (const from of SINGLE_REFERENCE_ORDER) {
      const block = this.bot.blockAt(target.plus(vectorFor(from)));
      if (!block || !this.isClickable(block)) continue;
      const clickedFace = OPPOSITE[from];
      if (clickedFace !== 'up' && clickedFace !== 'down' && block.name === CHEST_ITEM) continue;
      const candidate = { block, faceVector: vectorFor(clickedFace) };
      // Prefer one we can reach right now; otherwise keep the best so far so the caller can be told
      // to move rather than being told the build is impossible here.
      if (this.reachToFace(candidate.block, candidate.faceVector) <= this.config.placementReach) {
        return candidate;
      }
      fallback ??= candidate;
    }
    return fallback;
  }

  private async breakAt(position: Vec3, label: string): Promise<boolean> {
    const block = this.bot.blockAt(position);
    if (!block || REPLACEABLE.has(block.name)) {
      return true; // already gone
    }
    try {
      await this.equipBreakingTool();
      await this.bot.dig(block, true);
    } catch (error) {
      this.log.debug(`${label}: dig failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    // Digging aims the head, so the cached placement rotation is stale.
    this.lastYaw = null;

    for (let tick = 0; tick < 20; tick += 1) {
      await this.bot.waitForTicks(2);
      const now = this.bot.blockAt(position);
      if (!now || REPLACEABLE.has(now.name)) return true;
    }
    return false;
  }

  /* ---------------------------------------------------------------------------------------------
   * Hands, head and posture
   * ------------------------------------------------------------------------------------------- */

  private hasChest(): boolean {
    return this.bot.inventory.items().some((item) => item.name === CHEST_ITEM);
  }

  private async equipChest(): Promise<void> {
    if (this.bot.heldItem?.name === CHEST_ITEM) return;
    const item = this.bot.inventory.items().find((candidate) => candidate.name === CHEST_ITEM);
    if (!item) throw new Error('no chests in inventory');
    await this.bot.equip(item, 'hand');
  }

  /**
   * An axe if there is one, otherwise whatever is in hand. A chest is 3.75s by hand and well under a
   * second with an axe — irrelevant for the 18 repairs the survey found, and hours across a full
   * rebuild, so it is worth the one inventory scan.
   */
  private async equipBreakingTool(): Promise<void> {
    if (this.bot.heldItem?.name.endsWith('_axe')) return;
    const axe = this.bot.inventory.items().find((item) => item.name.endsWith('_axe'));
    if (!axe) return;
    await this.bot.equip(axe, 'hand');
  }

  private async faceFor(facing: ChestPair['first']['facing']): Promise<void> {
    const yaw = yawForChestFacing(facing);
    if (this.lastYaw !== null && Math.abs(this.lastYaw - yaw) < 1e-3) return;
    await this.bot.look(yaw, 0, true);
    this.lastYaw = yaw;
    await this.bot.waitForTicks(this.config.rotationSettleTicks);
  }

  private async ensureSneak(): Promise<void> {
    if (this.sneakLatched && this.bot.getControlState('sneak')) return;
    await this.relatchSneak();
  }

  /**
   * Re-send the latch, off then on.
   *
   * The off is not redundant. mineflayer only writes the entity action when the control state
   * CHANGES, so asking for sneak while it already believes sneak is on sends nothing at all — and
   * after a teleport or a respawn the server's copy has been reset while mineflayer's has not.
   */
  private async relatchSneak(): Promise<void> {
    this.bot.setControlState('sneak', false);
    await this.bot.waitForTicks(1);
    this.bot.setControlState('sneak', true);
    await this.bot.waitForTicks(2);
    this.sneakLatched = true;
  }

  /**
   * Drop the latch, for a placement that must NOT pair with anything.
   *
   * Tracked in `sneakLatched` so the next force-pair re-sends it rather than assuming mineflayer's
   * cached control state matches the server's — the same edge-triggering that makes `relatchSneak`
   * send the off first.
   */
  private async releaseSneak(): Promise<void> {
    if (!this.bot.getControlState('sneak') && !this.sneakLatched) return;
    this.bot.setControlState('sneak', false);
    this.sneakLatched = false;
    await this.bot.waitForTicks(1);
  }

  /* ---------------------------------------------------------------------------------------------
   * Reach
   * ------------------------------------------------------------------------------------------- */

  /**
   * Does the bot's own body overlap this block? A minimum placement range, in effect.
   *
   * Compared as boxes rather than by comparing block coordinates. A player is 0.6 wide and stands
   * wherever the physics leaves it, so a bot nudged a little off centre straddles two cells while its
   * feet still floor to only one of them — and the half it is leaning into is exactly the half that
   * silently refuses to accept a chest. Vanilla makes this same test against the entity's bounding
   * box, so this makes the same test.
   */
  /**
   * Walk one block clear of `cell` and stay within reach of it.
   *
   * Deliberately NOT a pathfinder call: the goal is one block away, the pathfinder is what put the
   * bot here, and a fresh A* search costs more than the placement it is unblocking. A short walk in
   * the emptiest direction is enough, and if it is not, the caller still has out-of-reach.
   */
  private async stepOffCell(cell: Vec3, label: string): Promise<boolean> {
    const here = this.bot.entity.position;
    // Prefer moving directly away from the cell centre, then try the other headings.
    const away = new Vec3(here.x - (cell.x + 0.5), 0, here.z - (cell.z + 0.5));
    const candidates: Vec3[] = [];
    if (away.norm() > 0.01) {
      const unit = away.normalize();
      candidates.push(new Vec3(unit.x, 0, unit.z));
    }
    candidates.push(new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1));

    for (const direction of candidates) {
      const destination = here.offset(direction.x * 1.4, 0, direction.z * 1.4);
      const footing = this.bot.blockAt(destination.offset(0, -1, 0));
      const body = this.bot.blockAt(destination);
      const head = this.bot.blockAt(destination.offset(0, 1, 0));
      // Somewhere to stand, nothing to stand inside, and still in range of the cell we are filling.
      if (!footing || footing.boundingBox !== 'block') continue;
      if (body && body.boundingBox === 'block') continue;
      if (head && head.boundingBox === 'block') continue;
      if (destination.distanceTo(cell) > this.config.placementReach) continue;

      await this.bot.lookAt(destination.offset(0, 1.6, 0), true);
      this.bot.setControlState('forward', true);
      const deadline = Date.now() + 1_200;
      while (Date.now() < deadline && this.standingIn(cell)) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      this.bot.setControlState('forward', false);
      await this.bot.waitForTicks(2);
      if (!this.standingIn(cell)) return true;
    }
    this.log.debug(`${label}: no free cell beside it to step into`);
    return false;
  }

  private standingIn(cell: Vec3): boolean {
    const position = this.bot.entity.position;
    const halfWidth = (this.bot.entity.width ?? 0.6) / 2;
    const height = this.bot.entity.height ?? 1.8;
    return (
      position.x + halfWidth > cell.x &&
      position.x - halfWidth < cell.x + 1 &&
      position.z + halfWidth > cell.z &&
      position.z - halfWidth < cell.z + 1 &&
      position.y + height > cell.y &&
      position.y < cell.y + 1
    );
  }

  private isClickable(block: Block): boolean {
    if (REPLACEABLE.has(block.name)) return false;
    return block.boundingBox === 'block';
  }

  private eye(): Vec3 {
    const position = this.bot.entity.position;
    return new Vec3(position.x, position.y + (this.bot.entity.height ?? 1.8) * 0.9, position.z);
  }

  private reachToFace(reference: Block, faceVector: Vec3): number {
    const hit = reference.position.offset(
      0.5 + faceVector.x * 0.5,
      0.5 + faceVector.y * 0.5,
      0.5 + faceVector.z * 0.5,
    );
    return this.eye().distanceTo(hit);
  }

  private reachToBlock(position: Vec3): number {
    return this.eye().distanceTo(position.offset(0.5, 0.5, 0.5));
  }
}
