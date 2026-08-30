/**
 * Control-mode elytra flight: hover and translate at any height, by declaring position rather than
 * simulating it.
 *
 * This replaces the approach in `packetflight.ts`, which integrates vanilla's elytra physics itself
 * and steers with pitch. That is the honest way to fly and it does not work well enough to build
 * from: a copy of the server's physics drifts from the server's, and the drift is answered with
 * position corrections — 363 of them in one 45-second flight. What the operator's client actually
 * does, confirmed from a packet capture of their own session on this server, is simpler and has no
 * drift to accumulate, because there is no simulation to drift.
 *
 * THE RECIPE, MEASURED (2026-08-10 capture, operator's client, ~9 seconds, ZERO corrections):
 *
 *   1. Elytra worn. No firework rockets — none in the inventory, none fired, at any point.
 *   2. An ordinary jump.
 *   3. START_FALL_FLYING near the apex. The server replies with the gliding flag and FALL_FLYING pose.
 *   4. From then on the client writes its own absolute position every tick and the server takes it.
 *
 * Hovering is not a special mode: it is step 4 with the same coordinate every time. The capture shows
 * a byte-identical Y going out about once a second while the player held station exactly. That is the
 * property block placement needs, and it is why this is worth building on — a bot that can stop dead
 * at an arbitrary height can reach every chest in a 27-layer bank without standing on anything.
 *
 * WHY A physicsTick HOOK AND NOT physicsEnabled = false
 *
 * The obvious implementation is to switch mineflayer's physics off and write the packets by hand,
 * which is what `packetflight.ts` and `hoverprobe.ts` both do. It is a trap here. In physics.js:
 *
 *     if (bot.physicsEnabled && shouldUsePhysics) { simulatePlayer(...).apply(bot); emit('physicsTick') }
 *     if (shouldUsePhysics) { updatePosition(now) }
 *
 * `physicsTick` is emitted only inside the guarded block, and `bot.waitForTicks` is built on that
 * event — so with physics off it never resolves and REJECTS after ticks*50+5000ms. Every await in
 * `chestplacer.ts`, `placement.ts`, `inventory.ts` and `supply.ts` is a `waitForTicks`. Turning
 * physics off to fix flying would have broken placing, which is the part that already works.
 *
 * The emit is synchronous and happens BEFORE `updatePosition` reads the position. So a `physicsTick`
 * listener that overwrites `bot.entity.position` is the last word on what goes out on the wire, and
 * costs nothing else: physics keeps ticking, `waitForTicks` keeps resolving, and the simulation's
 * opinion is simply discarded each tick before anyone can act on it.
 *
 * It also means the OUTGOING CADENCE is mineflayer's own, which is vanilla's: a packet when the
 * position changed, and otherwise one a second to say we are still here. That is exactly the pattern
 * in the capture. There is nothing to imitate — leaving the sender alone reproduces it.
 */
import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';

import type { Logger } from '../logger.js';
import {
  ARRIVE_EPSILON,
  DEFAULT_HORIZONTAL_SPEED,
  DEFAULT_VERTICAL_SPEED,
  advanceToward,
  bodyCells,
  clearCeiling,
  candidateRouteTo,
  legIsClear,
  routeHugsBlocks,
  searchRouteToAny,
  type Point,
} from './hovergeometry.js';

const TICK_MS = 50;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Speed cap (blocks per tick) while the server refuses the glide. During those windows the server
 * is simulating this body ITSELF from our position packets, and it bills what its simulation sees:
 * the damage tracer's signature find was repeated ~6-damage hits in open air with no mob within 32
 * and no projectile in flight — elytra kinetic collisions against walls our packets skipped past,
 * charged for days as mystery bleed. Vanilla kinetic damage is roughly speed×10−3, so under 0.3
 * blocks/tick it rounds to nothing; 0.15 leaves margin for the server's own interpolation. Costs
 * throughput only inside desync windows, which is exactly when speed was buying damage anyway.
 */
const DESYNC_CRAWL = 0.15;

/**
 * How long to wait for the server to confirm the glide before giving up on a takeoff. `elytraFlying`
 * comes from entity metadata the SERVER sends, so it is its opinion and not ours — which is the only
 * confirmation worth having before we start describing our own movement.
 *
 * Was 1_500: about one jump arc, so in practice ONE attempt. Of 278 refusals measured on the tower
 * band, 245 were logged with EIGHT blocks of headroom — the most the check measures — and only 24
 * involved a spent elytra. Open sky and working wings; the server simply was not ready within those
 * few ticks. Long enough now for several jump-and-deploy cycles.
 */
const GLIDE_CONFIRM_MS = Number(process.env['GLIDE_CONFIRM_MS'] ?? 5_000);
/** How long a jump gets to leave the ground. Anything longer means something is overhead. */
const JUMP_CLEAR_MS = 1_500;
/**
 * Ticks between re-deploys. The server drops the gliding state periodically and the fix is to send
 * START_FALL_FLYING again — this is RusherHack's AutoRedeploy, and the reason the operator has not
 * needed a firework to take off in months. `packetflight.ts` treats the same event as a failure and
 * aborts the flight.
 *
 * Rate-limited because the deploy is refused while the server still thinks we are grounded, and a
 * refused deploy every tick is a packet storm that says nothing.
 */
const REDEPLOY_GAP_TICKS = 10;
/**
 * Consecutive re-deploys that fail before the glide is written off. A handful covers a server that
 * is slow to acknowledge; beyond that the cause is not transient.
 */
const MAX_FAILED_REDEPLOYS = 6;
/** Cadence of the persistent retry after the glide is written off — slow enough to be free. */
const SLOW_REDEPLOY_GAP_TICKS = 40;
/**
 * Approach-hop length. Well inside the loaded ring around the bot, so each waypoint is in known
 * space; the ring refreshes as the bot arrives, which is the whole mechanism.
 */
const APPROACH_STEP = 24;
/** Sixteen hops is ~380 blocks — more than the whole site, so a genuine approach never runs out. */
const APPROACH_HOPS = 16;
/** How long the server gets to send the next ring of chunks after each hop. */
const CHUNK_SETTLE_MS = 600;
/**
 * Corrections tolerated AFTER the glide is written off before position control is called dead. A few
 * are ordinary drift being tidied; a stream means the server has stopped accepting an airborne player
 * with no elytra deployed, and every placement after that comes from a position the bot is not in.
 */
const TOLERATED_CORRECTIONS = 30;

/** The six faces of a cell. Used to ask whether anything solid is touching the body. */
const TOUCHING: ReadonlyArray<readonly [number, number, number]> = [
  [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
];
/**
 * Blocks per tick when the route passes within a cell of anything solid. Six blocks a second: brisk
 * walking pace, and a fifth of what open sky is flown at. The legs this applies to are a few blocks
 * long, so the whole cost is a fraction of a second per pair.
 */
const TIGHT_SPEED = 0.3;
/** How far down to look for something to land on. */
const LANDING_SEARCH = 64;
/** Vanilla elytra durability. Used only when the item does not report its own. */
const ELYTRA_MAX_DURABILITY = 432;
/**
 * Swap below this. Vanilla refuses to start fall-flying at 1 remaining, so the margin buys enough
 * flying time to finish the manoeuvre in progress and get down rather than cutting out mid-air.
 */
const ELYTRA_MIN_DURABILITY = 40;

export type EngageResult =
  | 'gliding'
  | 'no-elytra'
  | 'never-left-ground'
  | 'server-refused';

export type FlyResult =
  | { readonly kind: 'arrived' }
  /** No candidate route was clear — the destination is enclosed by the build. */
  | { readonly kind: 'blocked' }
  /** The server moved us. Whatever we were doing is void; the caller should re-read and re-plan. */
  | { readonly kind: 'rubber-banded'; readonly corrections: number }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'not-flying' };

export type LandResult = 'landed' | 'no-ground-below' | 'timeout' | 'not-flying';

export interface HoverStats {
  readonly ticks: number;
  readonly corrections: number;
  readonly redeploys: number;
}

export interface HoverOptions {
  /** Blocks per tick, vertically. The capture proves 1.5 is accepted; the default is gentler. */
  readonly verticalSpeed?: number;
  /** Blocks per tick, horizontally. The capture proves 2.07 is accepted; the default is gentler. */
  readonly horizontalSpeed?: number;
  /**
   * A Y above the whole build, if the caller knows one. Enables the climb-cross-drop candidate
   * route, which works at any distance without a search — the clearance check still validates it,
   * so a wrong value fails safe rather than flying the bot into a roof.
   */
  readonly cruiseY?: number;
}

export class HoverPilot {
  /** Not readonly: a leg that passes close to blocks is flown slower and then restored. */
  private verticalSpeed: number;
  private horizontalSpeed: number;
  /** A Y known to clear the whole build, or undefined when the caller could not say. */
  private readonly cruiseY: number | undefined;

  /** The position we are asserting. Null when not engaged. MUTATED IN PLACE by the tick hook. */
  private station: Vec3 | null = null;
  /** Where the station is heading, or null to hold. Cleared by the hook on arrival. */
  private destination: Vec3 | null = null;
  private hooked = false;
  /** Set during the final descent so the hook stops re-deploying a glide we are trying to end. */
  private landing = false;

  private ticks = 0;
  private corrections = 0;
  private redeploys = 0;
  private lastDeployTick = -REDEPLOY_GAP_TICKS;
  /** Re-deploys since the glide was last seen working. Reset the moment the server agrees we glide. */
  private failedRedeploys = 0;
  /** Set when the glide is unrecoverable. The station is still held; the driver must land. */
  private glideLost = false;
  /** Correction count at the moment the glide was written off, so later ones can be attributed to it. */
  private correctionsAtGlideLoss = 0;
  /** Raised by a server correction, read and cleared by whatever was flying at the time. */
  private disturbed = false;
  /** When the hook last engaged — the takeoff ramp is measured from here. */
  private engagedAt = 0;

  constructor(
    private readonly bot: Bot,
    private readonly log: Logger,
    options: HoverOptions = {},
  ) {
    this.verticalSpeed = options.verticalSpeed ?? DEFAULT_VERTICAL_SPEED;
    this.horizontalSpeed = options.horizontalSpeed ?? DEFAULT_HORIZONTAL_SPEED;
    this.cruiseY = options.cruiseY;
  }

  /**
   * Do we still own the position?
   *
   * NOT the same question as "are we gliding", and conflating them cost a whole pass. The glide is
   * needed to GET airborne; it is not needed to stay where we say we are, because the position comes
   * from the tick hook and the hook does not care what the server thinks our pose is. Inside a dense
   * chest bank the server cancels fall-flying constantly — a body hovering against blocks reads as
   * landed to its ground check, and it then refuses the re-deploy for the same reason — so requiring
   * a live glide meant abandoning flight every ten seconds in exactly the place flight is most useful.
   */
  isEngaged(): boolean {
    return this.hooked;
  }

  /**
   * True when the glide is gone and could not be restored. Informational: the hook still holds the
   * position and placement continues. What matters is whether the SERVER is still accepting it, which
   * is `isPositionRejected`.
   */
  hasLostGlide(): boolean {
    return this.hooked && this.glideLost;
  }

  /**
   * True when the glide is gone AND the server has started arguing about where we are.
   *
   * This is the honest stopping condition. Losing the glide is survivable and routine; losing the
   * glide and then being repeatedly corrected means the server has stopped accepting a player who is
   * airborne without an elytra deployed, and carrying on would place blocks from positions the bot is
   * not actually in.
   */
  isPositionRejected(): boolean {
    return this.hooked && this.glideLost && this.corrections - this.correctionsAtGlideLoss > TOLERATED_CORRECTIONS;
  }

  stats(): HoverStats {
    return { ticks: this.ticks, corrections: this.corrections, redeploys: this.redeploys };
  }

  /**
   * EASE INTO SPEED AFTER TAKEOFF. Full cruise from the very first airborne tick is a step change
   * no real client produces — an elytra accelerates — and the operator watched fresh takeoffs
   * rubber-band for a minute or two before settling, exactly the window when the server is also
   * still streaming chunks to a new session. So the first half-minute flies gently and the next
   * minute ramps to whatever the caller configured. Costs a few seconds per takeoff; buys back
   * the minutes a correction storm used to spend re-arguing every placement.
   */
  private rampedSpeed(base: number): number {
    const RAMP_MS = 90_000;
    const FLOOR = 0.3;
    const t = Date.now() - this.engagedAt;
    if (t >= RAMP_MS) return base;
    if (base <= FLOOR) return base;
    return FLOOR + (base - FLOOR) * (t / RAMP_MS);
  }

  /** Where we are asserting we are, or null when not engaged. A copy — mutating it does nothing. */
  stationPosition(): Vec3 | null {
    return this.station === null ? null : this.station.clone();
  }

  /**
   * A METHOD, not a property read.
   *
   * The server mutates `elytraFlying` between awaits, and reading it directly lets TypeScript's
   * control-flow analysis pin it to whatever it was before the await — which makes a confirmation
   * loop unable to ever observe the glide starting. `elytra.ts` and `packetflight.ts` both hit this;
   * the compiler reports it as an impossible comparison.
   */
  private isGliding(): boolean {
    return this.bot.entity.elytraFlying === true;
  }

  /** Raw START_FALL_FLYING. Sent directly rather than via bot.elytraFly(), which gates on mineflayer's own state. */
  private deploy(): void {
    this.bot._client.write('entity_action', {
      entityId: this.bot.entity.id,
      actionId: 8,
      jumpBoost: 0,
    });
  }

  /**
   * Wear an elytra with life left in it.
   *
   * DURABILITY IS NOT OPTIONAL. Vanilla refuses to start fall-flying on an elytra with 1 durability
   * remaining, and the refusal is silent — the deploy goes out, no glide comes back, and a pilot that
   * only checks the item's NAME will re-send it forever. That is the shape of the 524 re-deploys the
   * first live pass produced. An elytra loses a point per second of flight, so a pass that flies for
   * ten minutes needs a second one partway through regardless.
   */
  private async wearElytra(): Promise<boolean> {
    const worn = this.bot.inventory.slots[6];
    if (worn?.name === 'elytra' && this.durabilityLeft(worn) > ELYTRA_MIN_DURABILITY) return true;

    const spare = this.bot.inventory
      .items()
      .filter((item) => item.name === 'elytra' && this.durabilityLeft(item) > ELYTRA_MIN_DURABILITY)
      .sort((a, b) => this.durabilityLeft(b) - this.durabilityLeft(a))[0];

    if (!spare) {
      if (worn?.name === 'elytra') {
        this.log.warn('the worn elytra is spent and there is no fresh one in the bag');
      }
      return false;
    }
    /**
     * Diagnostic while the early-glide-death hunt is on: a fresh Unbreaking III elytra lasts ~28
     * minutes and passes are dying at 2-4, which smells like durability reading as full when it is
     * not — every elytra would look fresh right up until the server silently refuses the deploy.
     * If this line always says 432, the reader is broken and that is the bug.
     */
    this.log.info(`wearing an elytra reading ${this.durabilityLeft(spare)}/432 durability`);
    await this.bot.equip(spare, 'torso');
    this.log.info(`equipped a fresh elytra (${this.durabilityLeft(spare)} durability left)`);
    return true;
  }

  private durabilityLeft(item: { maxDurability?: number; durabilityUsed?: number }): number {
    const max = item.maxDurability ?? ELYTRA_MAX_DURABILITY;
    return max - (item.durabilityUsed ?? 0);
  }

  /**
   * Get gliding and take over the position stream.
   *
   * The takeoff is done the legitimate way, on mineflayer's own physics: a real jump, a real
   * START_FALL_FLYING once airborne, and confirmation from the server before we assert anything. That
   * is not caution for its own sake — the first packet-flight attempt faked the launch by setting a
   * velocity and writing positions, and the server discarded every one of them, because from its side
   * the bot was still standing on the roof and had never begun gliding. The capture shows the
   * operator's client jumping too. It is the one part of a flight where being an ordinary client is
   * the entire point.
   */
  async engage(attempts = 3): Promise<EngageResult> {
    let last: EngageResult = 'server-refused';
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      last = await this.tryEngage();
      if (last === 'gliding' || last === 'no-elytra') return last;
      /**
       * RETRY, because a takeoff is a negotiation and the first answer is not always the real one.
       *
       * Observed on the first flying pass: the bot landed to re-gear, needed nothing, and then could
       * not get airborne again — one refusal, and it walked for the rest of the pass. A takeoff
       * depends on the server's idea of whether we are on the ground, which lags ours by a tick or
       * two right after a landing, so the second ask usually succeeds where the first did not.
       */
      this.log.debug(`takeoff attempt ${attempt} of ${attempts}: ${last}`);
      await sleep(TICK_MS * 8);
    }
    return last;
  }

  private async tryEngage(): Promise<EngageResult> {
    if (this.hooked) return 'gliding';

    if (!(await this.wearElytra())) return 'no-elytra';

    if (!this.isGliding()) {
      /**
       * Re-latch rather than set. `setControlState` is edge-triggered — `if (controlState[control]
       * === state) return` — so asking for a jump it already believes is held sends nothing at all,
       * and the bot stands there while we wait for it to leave the ground.
       */
      this.bot.setControlState('jump', false);
      this.bot.setControlState('jump', true);

      const airborneBy = Date.now() + JUMP_CLEAR_MS;
      while (Date.now() < airborneBy && this.bot.entity.onGround) {
        await sleep(TICK_MS);
      }
      this.bot.setControlState('jump', false);

      if (this.bot.entity.onGround) {
        this.log.warn('the jump never left the ground — is there a block overhead?');
        return 'never-left-ground';
      }

      /**
       * DEPLOY ON EVERY AIRBORNE TICK, not once at a guessed apex.
       *
       * The capture shows the operator's client sending at the apex of its jump, so the first version
       * slept two ticks and sent once. That works from open ground and fails inside the build: a bot
       * that jumps under a low ceiling is back on the floor within a tick or two, the single deploy
       * arrives while the server still has it grounded, and `tryToStartFallFlying` refuses. Three
       * attempts in a row failed that way on one pass, and the bot walked.
       *
       * Vanilla's requirement is only `!onGround`, so re-sending each tick we are actually airborne
       * costs at most a handful of packets and catches whichever tick the server agrees with.
       */
      /**
       * AND RE-JUMP WHEN THE ARC RUNS OUT.
       *
       * One jump buys about half a second of air, and the old window was 1.5s — so in practice this
       * was ONE attempt, and if the server still had the bot grounded for those few ticks it refused
       * and the pilot gave up. The evidence says that is exactly what happens: of 278 refusals,
       * 245 were logged with EIGHT blocks of headroom (the most the check measures) and only 24
       * involved a spent elytra. Open sky, working wings, server just not ready yet.
       *
       * So treat the whole window as a sequence of attempts rather than one: deploy on every tick we
       * are airborne, and when we land again inside the window, jump once more and keep going. The
       * cost is a few extra packets; the alternative is a bot that cannot reach the towers at all.
       */
      /**
       * OUR "onGround" IS NOT THE SERVER'S.
       *
       * The deploy is only accepted while the SERVER has us airborne, and the client's opinion of
       * that arrives late by however long the round trip takes. Gating the send on our own onGround
       * therefore aims at a window that has already moved, and it shows in the per-account numbers:
       * bot_7 lands 80% of its takeoffs (196 of 246) while bot_5 manages 26% (104 of
       * 394) and bot_3 29% — same code, same open sky, same fresh 432/432 wings. What differs
       * between them is the path, and a slower path misses a window it is aiming at blind.
       *
       * So keep the airborne-tick sends, and add a slow trickle while we still believe we are
       * grounded — a deploy already in flight when the server sees the jump is one that can be
       * accepted. Every fourth tick, not every tick: a refused deploy says nothing, and the pass
       * that rate-limits re-deploys elsewhere in this file is guarding against exactly that storm.
       */
      /**
       * TRIED AND REVERTED (2026-08-12 04:12-04:35): also sending the deploy every 4th tick while
       * we still believed we were GROUNDED, on the theory that a packet already in flight would
       * catch the server's airborne window. Measured over the next 23 minutes it did not help and
       * looked actively worse — bot_5 went 26% -> 8% (2 of 24) and bot_4 36% (12 of 33).
       * Small samples, but no signal of benefit and a hint of harm, so it is not worth carrying.
       * The refused deploys probably just add noise the server ignores at best.
       *
       * What DID measurably work is below and stays: a long window with repeated jumps, which took
       * refusals from 278 to 99 across the fleet.
       */
      const confirmBy = Date.now() + GLIDE_CONFIRM_MS;
      while (Date.now() < confirmBy && !this.isGliding()) {
        if (!this.bot.entity.onGround) this.deploy();
        else {
          // Re-latch: setControlState is edge-triggered, so a jump it thinks is held sends nothing.
          this.bot.setControlState('jump', false);
          this.bot.setControlState('jump', true);
        }
        await sleep(TICK_MS);
      }
      if (!this.isGliding()) {
        /**
         * Say WHY, with a number. A takeoff needs air above the bot to be airborne in, and a bot that
         * logged back in inside the build has none — which is a fact about where it is standing, not
         * about whether flight works. Without the headroom in the message this reads identically to a
         * server that has stopped allowing elytra flight, and the two want opposite responses.
         */
        const overhead = this.headroom(8);
        this.log.warn(
          `the server never acknowledged the glide — ${overhead} block(s) of headroom here` +
            (overhead < 3 ? ', which is too little to take off from; the bot needs to move somewhere open' : ', so check elytra durability'),
        );
        return 'server-refused';
      }
    }

    /**
     * Seed from where the SERVER thinks we are, not from where we would like to be. Everything after
     * this point is us asserting positions, and an assertion that starts from a lie is a correction.
     */
    this.station = this.bot.entity.position.clone();
    this.destination = null;
    this.landing = false;
    this.disturbed = false;
    this.ticks = 0;
    this.corrections = 0;
    this.redeploys = 0;
    this.lastDeployTick = -REDEPLOY_GAP_TICKS;
    this.failedRedeploys = 0;
    this.glideLost = false;

    this.bot.on('physicsTick', this.onTick);
    this.bot.on('forcedMove', this.onForcedMove);
    this.hooked = true;
    this.engagedAt = Date.now();
    this.log.info('gliding — holding station under packet control');
    return 'gliding';
  }

  /**
   * The whole mechanism, in one synchronous listener.
   *
   * Runs after `simulatePlayer(...).apply(bot)` has had its say and before `updatePosition` reads the
   * result, so the simulation's gravity, collisions and elytra sink are all overwritten before they
   * can reach the wire. Nothing here awaits: it must finish inside the same tick or `updatePosition`
   * sends a position we have not corrected yet.
   */
  private readonly onTick = (): void => {
    const station = this.station;
    if (station === null) return;
    this.ticks += 1;

    const destination = this.destination;
    if (destination !== null) {
      // Crawl through desync windows — see DESYNC_CRAWL. The station keeps moving, just gently
      // enough that the server's own simulation of it cannot hit anything hard.
      const cap = this.glideLost ? DESYNC_CRAWL : Number.POSITIVE_INFINITY;
      const { next, arrived } = advanceToward(
        station,
        destination,
        Math.min(this.rampedSpeed(this.horizontalSpeed), cap),
        Math.min(this.rampedSpeed(this.verticalSpeed), cap),
      );
      station.set(next.x, next.y, next.z);
      if (arrived) this.destination = null;
    }

    const entity = this.bot.entity;
    entity.position.set(station.x, station.y, station.z);
    /**
     * Zeroed, not left alone. Velocity is the simulation's accumulator: left to run it grows under
     * gravity every tick, and anything reading it — a fall-damage estimate, a chunk prune, the next
     * simulation step — sees a bot plummeting while its position sits still.
     */
    entity.velocity.set(0, 0, 0);
    /**
     * Claiming to be on the ground while asserting a position in mid-air is the one contradiction the
     * server can check for free, so we never make it — except during the final descent, where it is
     * true and is what ends the glide.
     */
    entity.onGround = this.landing;

    /**
     * AutoRedeploy. The server drops the gliding state now and then; re-send and carry on. This is
     * routine rather than an error, and treating it as one is what made the previous implementation
     * abort mid-flight.
     */
    if (this.isGliding()) {
      this.failedRedeploys = 0;
      /**
       * THE GLIDE CAN COME BACK, and does: the server refuses fall-flying for a body wedged against
       * blocks and accepts it again the moment the bot is in open air. Writing it off permanently
       * meant a bot that lost the glide deep in a bank stayed "lost" forever, even while orbiting
       * through open aisles where one deploy would have healed it — and the driver then aborted a
       * pass that was placing at full speed.
       */
      if (this.glideLost) {
        this.glideLost = false;
        this.correctionsAtGlideLoss = this.corrections;
        this.log.info('the server is acknowledging the glide again');
      }
    } else if (!this.landing && this.ticks - this.lastDeployTick >= (this.glideLost ? SLOW_REDEPLOY_GAP_TICKS : REDEPLOY_GAP_TICKS)) {
      this.lastDeployTick = this.ticks;
      this.redeploys += 1;
      if (this.glideLost) {
        // Persistent slow retry: costs one packet every two seconds and silently heals the glide
        // as soon as the bot is somewhere the server will allow it.
        this.deploy();
      } else {
        this.failedRedeploys += 1;
        /**
         * DOWNGRADE, don't abort. A re-deploy that keeps failing means the server will not allow
         * the glide HERE — usually a body wedged against blocks reading as landed. Position control
         * does not need the glide, so the pilot carries on and keeps watching: corrections tell the
         * driver if the server stops accepting the position too, and the slow retry above brings
         * the glide back when the bot reaches open air.
         */
        if (this.failedRedeploys > MAX_FAILED_REDEPLOYS) {
          this.correctionsAtGlideLoss = this.corrections;
          this.glideLost = true;
          this.log.info(
            'the server stopped acknowledging the glide — carrying on under position control and ' +
              're-trying the deploy slowly; it usually comes back in open air',
          );
        } else {
          this.deploy();
        }
      }
    }
  };

  /**
   * The server disagreed and moved us.
   *
   * The only correct response is to accept it. Our position is an assertion, and an assertion the
   * server has just overruled is worthless — re-asserting it is the rubber-band loop this design
   * exists to avoid. So the station resyncs to wherever we have been put, the current move is
   * abandoned, and the caller is told, because a flight full of corrections means something above is
   * wrong and should be fixed rather than ridden out.
   */
  private readonly onForcedMove = (): void => {
    this.corrections += 1;
    this.disturbed = true;
    this.destination = null;
    if (this.station !== null) {
      const here = this.bot.entity.position;
      this.station.set(here.x, here.y, here.z);
    }
  };

  /** All route-finding, in one place so the caller can wrap it in one guard. */
  private computeRoute(
    destinations: readonly Vec3[],
    solid: (x: number, y: number, z: number) => boolean,
  ): Point[] | null {
    if (this.station === null) return null;

    /**
     * EVERY ROUTE KEEPS A BLOCK OF AIR AROUND THE BODY away from its endpoints (clearanceBeyond=3
     * / clearance=true below). Body-fit routing was legal through the inside of a chest bank, and
     * the operator watched bots thread the towers five different ways across two nights — the
     * destination gate (elbow room) fixed where bots WORK, this fixes how they TRAVEL.
     */
    for (const destination of destinations) {
      const found = candidateRouteTo(this.station, destination, solid, 0.2, this.cruiseY, 3);
      if (found !== null) return found;
    }

    /**
     * VIA THE SKY, when the straight climb is capped.
     *
     * The roof candidate needs a clear vertical shaft from the bot, and the bot is often under a
     * partial ceiling — the home spot famously has sixteen blocks of headroom and then the bank
     * resumes, so the roof route died on its first leg from there every single time. But open sky
     * is rarely more than a couple of dozen blocks away HORIZONTALLY. So: one small flood to any
     * nearby sky cell (sky is an enormous target, this finds it in a few hundred nodes), then
     * across at cruise height and down — each leg clearance-checked like any other candidate.
     */
    if (this.cruiseY !== undefined && this.station.y < this.cruiseY) {
      // Wide ring: from deep inside the footprint the nearest open sky column can be 40+ blocks
      // away horizontally, and a ring that stops at 20 turned "climb out and go" into "blocked".
      const skyGoals: Vec3[] = [];
      for (let dx = -44; dx <= 44; dx += 4) {
        for (let dz = -44; dz <= 44; dz += 4) {
          skyGoals.push(new Vec3(this.station.x + dx, this.cruiseY, this.station.z + dz));
        }
      }
      const toSky = searchRouteToAny(this.station, skyGoals, solid, 6, 120_000, true);
      if (toSky !== null && toSky.length > 0) {
        const skyEnd = toSky[toSky.length - 1] as Point;
        for (const destination of destinations) {
          const across = { x: destination.x, y: this.cruiseY, z: destination.z };
          if (legIsClear(skyEnd, across, solid, 0.2, 3) && legIsClear(across, destination, solid, 0.2, 3)) {
            return [...toSky, across, { x: destination.x, y: destination.y, z: destination.z }];
          }
        }
      }
    }

    return searchRouteToAny(this.station, destinations, solid, 24, 300_000, true);
  }

  private solidAt(x: number, y: number, z: number): boolean {
    const block = this.bot.blockAt(new Vec3(x, y, z));
    // An unloaded chunk is not "empty", it is unknown, and flying into the unknown at twenty blocks
    // a second is how a bot ends up inside a wall it never saw.
    if (!block) return true;
    return block.boundingBox !== 'empty';
  }

  /** True when a body with its feet here overlaps nothing solid. */
  bodyFits(feet: Point): boolean {
    return !bodyCells(feet).some((cell) => this.solidAt(cell.x, cell.y, cell.z));
  }

  /**
   * True when every cell the body would occupy has actually been sent to us.
   *
   * `bodyFits` deliberately conflates "solid" with "unknown", because flying into either is a bad
   * idea. This separates them again for REPORTING — a spot rejected because the chunk has not arrived
   * is a completely different problem from one rejected because there is a chest in it.
   */
  /**
   * True when nothing solid TOUCHES the body here — open air rather than a slot in the build.
   *
   * Worth preferring for three separate reasons, all observed rather than theorised:
   *
   *  1. The server cancels fall-flying for a player its ground check thinks has landed, and a body
   *     wedged against blocks reads that way. Hovering in the open keeps the glide alive; hovering
   *     inside a bank dropped it every ten seconds, which is nothing to do with elytra durability.
   *  2. Routing to an open cell is trivial, where threading into a slot needs the full search and
   *     often fails outright.
   *  3. Corrections come from flying close to blocks. Working from outside removes the cause instead
   *     of slowing down to survive it.
   *
   * Reach is unaffected: a chest bank is two cells deep and interaction reach is four, so a bot in
   * the aisle can touch everything a bot inside the bank can.
   */
  hasElbowRoom(feet: Point): boolean {
    for (const cell of bodyCells(feet)) {
      for (const [dx, dy, dz] of TOUCHING) {
        if (this.solidAt(cell.x + dx, cell.y + dy, cell.z + dz)) return false;
      }
    }
    return true;
  }

  /**
   * No solid block within `radius` cells of the body — a wider berth than `hasElbowRoom`.
   *
   * Hovering close to geometry COSTS HEALTH, and it is not fall damage or a mob: the operator
   * watched it happen and found that easing back a little makes it stop. That reads as vanilla's
   * elytra kinetic damage, which is charged on the velocity delta when a gliding player contacts a
   * block — and under packet control we assert our own positions, so a small correction taken next
   * to a wall can be scored by the server as flying into it. 62 damage events in one 35-minute
   * window, all logged "head in air, feet in air, no threat within 32, no projectiles", which is
   * exactly what a collision with no attacker looks like.
   *
   * One cell of clearance is not enough because the body occupies part of its own cell; two gives
   * the correction somewhere to happen. Reach is not the constraint — interaction range is about
   * four and a bank is two deep — so standing further out costs nothing but a longer look.
   */
  hasStandoff(feet: Point, radius: number): boolean {
    if (radius <= 1) return this.hasElbowRoom(feet);
    const span = Math.ceil(radius);
    for (const cell of bodyCells(feet)) {
      for (let dx = -span; dx <= span; dx += 1) {
        for (let dy = -span; dy <= span; dy += 1) {
          for (let dz = -span; dz <= span; dz += 1) {
            if (dx === 0 && dy === 0 && dz === 0) continue;
            if (dx * dx + dy * dy + dz * dz > radius * radius) continue;
            if (this.solidAt(cell.x + dx, cell.y + dy, cell.z + dz)) return false;
          }
        }
      }
    }
    return true;
  }

  bodyIsLoaded(feet: Point): boolean {
    return bodyCells(feet).every((cell) => this.bot.blockAt(new Vec3(cell.x, cell.y, cell.z)) !== null);
  }

  /**
   * How much height is available straight up from here, in blocks, capped at `limit`.
   *
   * Diagnostic rather than navigational: `flyTo` routes around obstructions, this just reports what
   * is overhead. Worth having because "the climb was refused" is two very different facts — a bank
   * directly above the bot, or a clearance test that rejects everything — and they need different
   * fixes.
   */
  headroom(limit = 32, from?: Point): number {
    const feet = from ?? this.station ?? this.bot.entity.position;
    return clearCeiling(feet, limit, (x, y, z) => this.solidAt(x, y, z));
  }

  /**
   * Fly to a point, routing around the build.
   *
   * `destination` is a FEET position, matching how standing spots are expressed everywhere else, so
   * the same reach arithmetic applies whether the bot walked there or flew.
   */
  async flyTo(destination: Vec3, timeoutMs = 20_000): Promise<FlyResult> {
    return this.flyToAny([destination], timeoutMs);
  }

  /**
   * Fly to WHICHEVER of these the air allows, nearest first.
   *
   * This is the shape the callers actually want — "here are the workable faces of this target, get
   * me to one" — and it is much cheaper than asking per face. The expensive routing case is the
   * FAILED search (it exhausts its node budget), and per-face retries paid that worst case once per
   * face; a multi-goal flood pays it once regardless, and cannot be fooled by every candidate
   * sharing one blocked approach.
   */
  async flyToAny(destinations: readonly Vec3[], timeoutMs = 20_000): Promise<FlyResult> {
    if (!this.hooked || this.station === null) return { kind: 'not-flying' };
    if (destinations.length === 0) return { kind: 'blocked' };

    /**
     * MEMOISE THE WORLD FOR THE DURATION OF ONE ROUTE SEARCH.
     *
     * The search asks about the same blocks relentlessly — bodyCells of neighbouring BFS nodes
     * overlap almost entirely, so each block is fetched ten-plus times through `blockAt`, which is
     * not cheap. One Map turns an exhausted 60k-node search from seconds into tens of milliseconds.
     * Scoped to the call, not the pilot: the world changes every placement, and a stale "solid"
     * from three chests ago is exactly the kind of bug that reads as a routing failure.
     */
    const memo = new Map<string, boolean>();
    const solid = (x: number, y: number, z: number): boolean => {
      const key = `${x},${y},${z}`;
      let answer = memo.get(key);
      if (answer === undefined) {
        answer = this.solidAt(x, y, z);
        memo.set(key, answer);
      }
      return answer;
    };

    // The cheap fixed candidates per destination, best-scored first — with orbit ordering this is
    // the overwhelmingly common case. Only when none clears does any search run.
    let route: Point[] | null = null;
    try {
      route = this.computeRoute(destinations, solid);
    } catch (error) {
      /**
       * The geometry throws when a coordinate is absurd — a leg longer than the site, a search box
       * bigger than the world it serves. Converting that into 'blocked' keeps the pass alive, and
       * the log line (distances only, never positions) says which target tripped it.
       */
      const span = this.station.distanceTo(destinations[0] as Vec3);
      this.log.warn(
        `route computation refused (${span.toFixed(0)} blocks to the nearest candidate): ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      return { kind: 'blocked' };
    }

    if (route === null) return { kind: 'blocked' };

    /**
     * SLOW DOWN NEAR BLOCKS.
     *
     * Speed is free in open air and expensive in a chest bank. The probe holds 20 blocks a second
     * across open sky with zero corrections; the same speed threading a two-block gap inside the
     * build produced tens of them, and a correction does not merely cost time — it voids the
     * placement the flight was for, because the bot is no longer where it decided to place from.
     *
     * Restored afterwards, so crossing the site stays quick and only the last few blocks are slow.
     */
    const tight = routeHugsBlocks(this.station, route, solid);
    const restore = { h: this.horizontalSpeed, v: this.verticalSpeed };
    if (tight) {
      this.horizontalSpeed = Math.min(this.horizontalSpeed, TIGHT_SPEED);
      this.verticalSpeed = Math.min(this.verticalSpeed, TIGHT_SPEED);
    }

    try {
      const deadline = Date.now() + timeoutMs;
      for (const leg of route) {
        const result = await this.goDirect(new Vec3(leg.x, leg.y, leg.z), deadline);
        if (result.kind !== 'arrived') return result;
      }
      return { kind: 'arrived' };
    } finally {
      this.horizontalSpeed = restore.h;
      this.verticalSpeed = restore.v;
    }
  }

  /**
   * One straight leg, already known to be clear. The hook does the moving; this waits for it.
   *
   * CHECK `disturbed` BEFORE `destination`, and never make arrival the fall-through case.
   *
   * The previous version looped `while (this.destination !== null)` and returned 'arrived' when it
   * fell out. But a server correction clears the destination too — the current move is void, so
   * `onForcedMove` abandons it — which meant every rubber-band exited the loop by the front door and
   * was reported as a SUCCESSFUL ARRIVAL. The caller then placed a chest from wherever the server had
   * just dumped the bot.
   *
   * It was invisible because both halves looked right in isolation: corrections were counted and
   * logged, flights returned plausible results, and nothing threw. It showed up only when arrivals
   * were cross-checked against the placer, which reported the bot 16 blocks from a target it had just
   * "arrived" at — and 22 corrections against 23 bad arrivals in the same pass.
   */
  private async goDirect(leg: Vec3, deadline: number): Promise<FlyResult> {
    this.disturbed = false;
    this.destination = leg;

    for (;;) {
      if (this.disturbed) {
        this.disturbed = false;
        this.destination = null;
        return { kind: 'rubber-banded', corrections: this.corrections };
      }
      if (this.destination === null) {
        return { kind: 'arrived' };
      }
      if (Date.now() > deadline) {
        this.destination = null;
        return { kind: 'timeout' };
      }
      await sleep(TICK_MS);
    }
  }

  /**
   * Close the distance to a FAR target until its chunk is loaded, hopping through loaded sky.
   *
   * Routing treats an unloaded chunk as solid — the only safe reading — which has a corollary that
   * cost two passes: a target beyond render distance is unreachable BY CONSTRUCTION, whatever the
   * build looks like, because every spot beside it and every route to it reads as stone. And the
   * stuck-recovery then teleported the bot HOME, away from the target, turning one unloaded chunk
   * into a loop.
   *
   * The answer is what a player does: fly toward it and let the world stream in. Each hop is short
   * enough to stay inside loaded ground, flown at cruise height where the sky is empty, with a beat
   * after each hop for the server to send the next ring of chunks.
   */
  async approach(target: Vec3): Promise<'loaded' | 'stuck' | 'not-flying'> {
    if (!this.hooked || this.station === null) return 'not-flying';

    for (let hop = 0; hop < APPROACH_HOPS; hop += 1) {
      if (this.bot.blockAt(target) !== null) return 'loaded';

      const here = this.station;
      const dx = target.x - here.x;
      const dz = target.z - here.z;
      const flat = Math.hypot(dx, dz);
      if (flat < 4) {
        // Standing over it and the chunk still has not arrived — give the server a moment.
        await sleep(CHUNK_SETTLE_MS * 2);
        continue;
      }

      const step = Math.min(APPROACH_STEP, flat);
      const y = this.cruiseY !== undefined ? Math.max(this.cruiseY, here.y) : here.y;
      const waypoint = new Vec3(here.x + (dx / flat) * step, y, here.z + (dz / flat) * step);
      const leg = await this.flyToAny([waypoint]);
      if (leg.kind !== 'arrived') return 'stuck';
      await sleep(CHUNK_SETTLE_MS);
    }
    return this.bot.blockAt(target) !== null ? 'loaded' : 'stuck';
  }

  /**
   * Hold exactly here.
   *
   * Placement takes a handful of ticks and the bot must not move during any of them: a chest placed
   * from a position the server has already moved on from is a chest placed somewhere else, or not at
   * all. Holding is free — with the destination cleared the hook re-asserts the same coordinate every
   * tick, and mineflayer's sender collapses that into the once-a-second keepalive the capture shows.
   */
  hold(): void {
    this.destination = null;
  }

  /** True when the station has not moved and the server has not argued since `flyTo` returned. */
  isSteady(): boolean {
    return this.hooked && this.destination === null && !this.disturbed;
  }

  /** The first solid surface below the station, as a feet Y. Null when there is nothing to land on. */
  private groundBelow(): number | null {
    const station = this.station;
    if (station === null) return null;
    const x = Math.floor(station.x);
    const z = Math.floor(station.z);
    const from = Math.floor(station.y);

    for (let y = from; y > from - LANDING_SEARCH; y -= 1) {
      if (!this.solidAt(x, y - 1, z)) continue;
      // Somewhere to stand needs a floor AND room for a body above it.
      if (!this.bodyFits({ x: station.x, y, z: station.z })) continue;
      /**
       * NEVER LAND IN WATER. Its bounding box is empty so it reads as a fine place to stand — and a
       * bot in water cannot take off again (vanilla refuses to start fall-flying there), cannot
       * pathfind out, and is not rescued by the next pass because it is still "at the site". One
       * bot spent part of a night swimming because of this line's absence.
       */
      const standIn = this.bot.blockAt(new Vec3(x, y, z));
      if (standIn?.name === 'water') continue;
      return y;
    }
    return null;
  }

  /**
   * Come down and give position back to the physics engine.
   *
   * Landing matters more than it sounds: disengaging at height hands a still-gliding bot back to a
   * simulation that will fly it into the nearest wall, and disengaging with no glide at all drops it
   * however far it happens to be up. Descending onto something solid ends the glide the way vanilla
   * ends it, with the server observing us on the ground.
   */
  async land(timeoutMs = 20_000): Promise<LandResult> {
    if (!this.hooked || this.station === null) return 'not-flying';

    const groundY = this.groundBelow();
    if (groundY === null) {
      this.log.warn('nothing to land on below — staying airborne');
      return 'no-ground-below';
    }

    /**
     * DESCEND GENTLY — a landing with a dead glide is a FALL. The server tracks fall distance
     * whenever it does not believe the elytra is deployed, and a 20-block descent at full speed
     * touches down before AutoRedeploy's next attempt can revive the glide: every fast landing
     * billed a few hearts, and the bot that lands most often (restocks, gear, recoveries) spent
     * the night at half health eating gapples to stay ahead of its own landings. At 0.3 blocks a
     * tick the redeploy has time to catch, the touchdown happens gliding, and gliding touchdowns
     * are free.
     */
    const restore = this.verticalSpeed;
    this.verticalSpeed = Math.min(this.verticalSpeed, 0.3);
    const target = new Vec3(this.station.x, groundY, this.station.z);
    const result = await this.goDirect(target, Date.now() + timeoutMs);
    this.verticalSpeed = restore;
    if (result.kind === 'timeout') return 'timeout';

    /**
     * Assert onGround for a few ticks before letting go. That is what ends the glide server-side, and
     * handing back mid-glide leaves mineflayer simulating an elytra it thinks is still deployed.
     */
    this.landing = true;
    await sleep(TICK_MS * 6);
    this.disengage();
    return 'landed';
  }

  /**
   * Fly to a standing spot beside `target` and land there. Returns true when the bot ends up close
   * enough to interact with the block (within ~4.5 of its center).
   *
   * Built for the supply run: the walk to the chest crosses the maze the build has become and fails
   * more often than anything placement does, while the air above the same trip is empty. Engages if
   * the bot is grounded, so a walking bot can ferry too.
   *
   * CONTRACT: the pilot is always disengaged when this returns, success or failure. Every caller
   * has a walk to fall back on, and a walk fought by a tick hook that still owns the position goes
   * nowhere — the pathfinder moves the entity, the hook writes it straight back.
   */
  async ferryTo(target: Vec3, within = 4.5): Promise<boolean> {
    const settle = async (ok: boolean): Promise<boolean> => {
      if (this.hooked) {
        // land() disengages on success; anything else force-disengages from a hover a couple of
        // blocks up, which is a hop the totem never notices — better than a haunted pathfinder.
        await this.land();
        this.disengage();
      }
      return ok;
    };

    if (!this.hooked && (await this.engage()) !== 'gliding') {
      this.log.debug('could not get airborne for the ferry');
      return false;
    }

    /**
     * Standing spots beside the block, nearest-to-stand first: the four neighbours at its own
     * height and one up, then straight above it. All FEET cells; the landing descends from
     * whichever the air allows.
     */
    const spots: Vec3[] = [];
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      spots.push(new Vec3(target.x + dx + 0.5, target.y, target.z + dz + 0.5));
      spots.push(new Vec3(target.x + dx + 0.5, target.y + 1, target.z + dz + 0.5));
    }
    spots.push(new Vec3(target.x + 0.5, target.y + 1, target.z + 0.5));
    spots.push(new Vec3(target.x + 0.5, target.y + 2, target.z + 0.5));
    const open = spots.filter((spot) => this.bodyFits(spot));

    const flight = await this.flyToAny(open.length > 0 ? open : spots);
    // A rubber-band near the chest may still be close enough — the distance check decides, not
    // the flight verdict. 'blocked' and 'timeout' land wherever they are; the caller walks on.
    if (flight.kind !== 'arrived' && flight.kind !== 'rubber-banded') {
      this.log.debug(`the ferry could not arrive (${flight.kind})`);
      return settle(false);
    }

    await settle(true);
    const feet = this.bot.entity.position;
    return feet.distanceTo(target.offset(0.5, 0.5, 0.5)) <= within;
  }

  /**
   * Give the position back. Safe to call twice, and safe to call from a `finally` — which is where it
   * belongs, because a pass that throws mid-flight must not leave a tick hook writing positions for a
   * bot nobody is steering any more.
   */
  disengage(): void {
    if (!this.hooked) return;
    this.bot.off('physicsTick', this.onTick);
    this.bot.off('forcedMove', this.onForcedMove);
    this.hooked = false;
    this.station = null;
    this.destination = null;
    this.landing = false;
    this.disturbed = false;
    this.glideLost = false;
    this.failedRedeploys = 0;
  }
}
