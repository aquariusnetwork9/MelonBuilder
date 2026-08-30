/**
 * Packet-driven elytra flight.
 *
 * mineflayer's own physics loop is taken out of the path entirely: `physicsEnabled = false` stops it
 * simulating and stops it sending position packets, and this module integrates vanilla's elytra
 * physics itself and writes the resulting stream. See flight/elytraphysics.ts for the integration
 * and for why doing it this way is legitimate movement rather than a bypass.
 *
 * THE THREE THINGS THAT MADE THE MINEFLAYER PATH FAIL, and what replaces each:
 *
 *  1. `bot.equip()` on every rocket. Equipping is a server round trip, so each boost carried the
 *     latency of a request/response before the rocket even fired. The rocket is equipped ONCE here,
 *     up front, and firing afterwards is a single outbound packet with nothing to wait for.
 *  2. A fixed rocket interval. A timer cannot know whether the glide is still fast; it fires late
 *     when the bot has already bled speed and early when it has not. Boosting here is driven by the
 *     bot's actual speed against the bearing.
 *  3. Ticks that only advance when mineflayer's physics runs. Every wait in the old path was
 *     hostage to a simulation that stalls exactly when things go wrong. This runs on a wall clock.
 */
import type { Bot } from 'mineflayer';

import type { Logger } from '../logger.js';
import { dist } from '../logger.js';
import {
  applyBoost,
  pitchFor,
  stepElytra,
  toProtocolAngles,
  yawToward,
  type FlightState,
  type Vec3Like,
} from './elytraphysics.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** One Minecraft tick. The position stream must run at this rate or the server sees teleports. */
const TICK_MS = 50;

/**
 * How long a boost is assumed to last. Deliberately SHORT of a flight-3 rocket's real lifetime
 * (~40-53 ticks): under-estimating re-boosts a little early, which costs rockets, while
 * over-estimating keeps applying thrust the server is no longer applying, which drifts the
 * simulation away from the server's copy and earns a correction. Rockets are the cheaper error.
 */
const ASSUMED_BOOST_TICKS = 28;
/** Never fire two rockets closer together than this, whatever the speed says. */
const MIN_BOOST_GAP_TICKS = 12;
/**
 * Boost when horizontal speed drops below this, in blocks per tick.
 *
 * 1.8 b/t is ~36 blocks/s, and sits deliberately ABOVE the 1.5 b/t that a single boost pulls toward
 * — so in practice the bot is boosting almost continuously, which is exactly how a player flies and
 * exactly what the old fixed 1.8-second interval failed to do. A lower gate looks thriftier and is
 * a false economy: the flight takes proportionally longer, so it burns much the same number of
 * rockets to cover the same ground, just slower and with more time spent exposed.
 */
const BOOST_BELOW_SPEED = 1.8;

export type FlightOutcome =
  | { readonly kind: 'arrived'; readonly flightMs: number; readonly rocketsUsed: number; readonly corrections: number }
  | { readonly kind: 'aborted'; readonly reason: string; readonly rocketsUsed: number; readonly corrections: number };

export interface PacketFlightOptions {
  /** Steering target. Only its horizontal components are used. */
  readonly target: Vec3Like;
  /** Blocks still to go; the flight ends when this reaches zero. Also drives the progress line. */
  readonly remaining: (here: Vec3Like) => number;
  readonly cruiseY: number;
  readonly timeoutMs: number;
}

export class PacketFlyer {
  private rocketsUsed = 0;
  private corrections = 0;

  constructor(
    private readonly bot: Bot,
    private readonly log: Logger,
  ) {}

  private rocketCount(): number {
    return this.bot.inventory
      .items()
      .filter((i) => i.name === 'firework_rocket')
      .reduce((sum, i) => sum + i.count, 0);
  }

  /** Send one position/look packet. onGround is always false — we are gliding, and saying otherwise invites a correction. */
  private writePosition(state: FlightState, yaw: number, pitch: number): void {
    const angles = toProtocolAngles(yaw, pitch);
    this.bot._client.write('position_look', {
      x: state.position.x,
      y: state.position.y,
      z: state.position.z,
      yaw: angles.yaw,
      pitch: angles.pitch,
      onGround: false,
    });
    // Keep mineflayer's own view in step, so distance checks, chunk pruning and anything else that
    // reads bot.entity.position during the flight sees where we actually are.
    this.bot.entity.position.set(state.position.x, state.position.y, state.position.z);
    this.bot.entity.yaw = yaw;
    this.bot.entity.pitch = pitch;
  }

  /** True once a firework stack is actually in the hand. Cheap when it already is — no packet, no wait. */
  private async ensureRocketInHand(): Promise<boolean> {
    const held = this.bot.heldItem;
    if (held?.name === 'firework_rocket' && held.count > 0) {
      return true;
    }
    const next = this.bot.inventory.items().find((i) => i.name === 'firework_rocket');
    if (!next) return false;
    await this.bot.equip(next, 'hand');
    this.log.info('held rocket stack ran out — equipped the next one');
    return true;
  }

  /** Raw START_FALL_FLYING. Sent directly rather than via bot.elytraFly(), which gates on mineflayer's own state. */
  private startGliding(): void {
    this.bot._client.write('entity_action', {
      entityId: this.bot.entity.id,
      actionId: 8,
      jumpBoost: 0,
    });
  }

  /**
   * Jump, engage the elytra, and wait for the server to agree we are gliding.
   *
   * Runs on mineflayer's physics deliberately — this is the one part of a flight where being an
   * ordinary client is the whole point. `elytraFlying` comes from entity metadata the SERVER sends,
   * so it is the server's opinion rather than ours, which is exactly the confirmation needed before
   * claiming the right to describe our own movement.
   */
  /**
   * A METHOD, not a property read.
   *
   * The server mutates this between awaits, and reading `bot.entity.elytraFlying` directly lets
   * TypeScript's control-flow analysis pin it to whatever it was before the await — which would
   * make the confirmation loop below unable to ever observe the glide starting. elytra.ts hit the
   * same thing; the compiler catches it as an impossible comparison.
   */
  private isGliding(): boolean {
    return this.bot.entity.elytraFlying === true;
  }

  private async takeOff(): Promise<boolean> {
    if (this.isGliding()) return true;

    this.bot.setControlState('jump', true);
    await sleep(TICK_MS * 2);
    this.bot.setControlState('jump', false);

    // Off the ground before the action, or the server refuses it outright.
    const airborneBy = Date.now() + 1_500;
    while (Date.now() < airborneBy && this.bot.entity.onGround) {
      await sleep(TICK_MS);
    }
    if (this.bot.entity.onGround) {
      this.log.warn('the jump never left the ground — is there anything overhead?');
      return false;
    }

    this.startGliding();

    // A first rocket immediately: the hop buys only a few ticks of airtime, and a glide with no
    // thrust touches back down before the packet loop has taken over.
    const confirmBy = Date.now() + 1_000;
    while (Date.now() < confirmBy) {
      if (this.isGliding()) {
        this.bot.activateItem();
        this.rocketsUsed += 1;
        this.log.info('airborne and gliding — taking over the position stream');
        return true;
      }
      await sleep(TICK_MS);
    }
    return false;
  }

  async fly(opts: PacketFlightOptions): Promise<FlightOutcome> {
    this.rocketsUsed = 0;
    this.corrections = 0;

    const elytra = this.bot.inventory.slots[6];
    if (elytra?.name !== 'elytra') {
      const spare = this.bot.inventory.items().find((i) => i.name === 'elytra');
      if (!spare) return this.abort('no elytra to wear');
      await this.bot.equip(spare, 'torso');
    }

    // ONCE. This is the round trip that used to happen before every single boost.
    const rocket = this.bot.inventory.items().find((i) => i.name === 'firework_rocket');
    if (!rocket) return this.abort('no firework rockets');
    await this.bot.equip(rocket, 'hand');

    /**
     * Resync on any server correction.
     *
     * This is the honesty mechanism for the whole module. Our simulation is a copy of the server's,
     * and copies drift — from a rocket lasting a different number of ticks, from clipping scenery,
     * from anything. When the server disagrees it sends a position, and the only correct response is
     * to accept it and carry on from there. Fighting it produces exactly the rubber-band loop this
     * is supposed to avoid, and the count is logged because a flight full of corrections means the
     * physics above is wrong and should be fixed rather than tolerated.
     */
    let state: FlightState = {
      position: { ...this.bot.entity.position },
      velocity: { x: 0, y: 0, z: 0 },
    };
    const onForcedMove = (): void => {
      this.corrections += 1;
      state = { position: { ...this.bot.entity.position }, velocity: { x: 0, y: 0, z: 0 } };
    };
    this.bot.on('forcedMove', onForcedMove);

    /**
     * TAKE OFF FOR REAL, BEFORE TAKING OVER.
     *
     * The first packet-flight attempt faked the launch: it set velocity.y to a jump impulse and
     * started writing positions. The server threw away all of them — 363 corrections in 45 seconds,
     * zero distance covered — because from its side the bot was still standing on the roof and had
     * never begun gliding, so every packet described a player flying without an elytra. Grim is
     * quite right to reject that.
     *
     * So the takeoff is done the legitimate way, with mineflayer's physics still running: a real
     * jump, a real START_FALL_FLYING once airborne, and confirmation that the server agrees we are
     * gliding. Only then does the packet stream take over, seeded from where the server thinks we
     * are. That was never the part that was broken — the old flight got airborne fine and then
     * failed to sustain the glide.
     */
    if (!(await this.takeOff())) {
      this.bot.off('forcedMove', onForcedMove);
      return this.abort('could not get airborne — the server never acknowledged the glide');
    }
    state = {
      position: { ...this.bot.entity.position },
      velocity: { ...this.bot.entity.velocity },
    };

    const physicsWas = this.bot.physicsEnabled;
    this.bot.physicsEnabled = false;

    const startedAt = Date.now();
    let boostTicks = 0;
    let sinceBoost = MIN_BOOST_GAP_TICKS;
    let lastReportAt = 0;
    const gliding = true;

    try {
      while (Date.now() - startedAt < opts.timeoutMs) {
        /**
         * Bail out of a correction storm rather than riding it.
         *
         * A handful of corrections over a long flight is drift being tidied up. A stream of them is
         * the server rejecting everything we send, and continuing means burning the flight budget
         * and the account's exposure at spawn to accomplish nothing — which is precisely what the
         * first attempt did for forty-five seconds. Fail fast and say why.
         */
        if (this.corrections >= 25 && Date.now() - startedAt < 15_000) {
          return this.abort(
            `the server rejected the position stream (${this.corrections} corrections in ` +
              `${Math.round((Date.now() - startedAt) / 1000)}s) — falling back to physics flight`,
          );
        }

        const left = opts.remaining(state.position);
        if (left <= 0) {
          this.log.info(`flight complete — ${this.rocketsUsed} rockets, ${this.corrections} server corrections`);
          return { kind: 'arrived', flightMs: Date.now() - startedAt, rocketsUsed: this.rocketsUsed, corrections: this.corrections };
        }

        const yaw = yawToward(state.position, opts.target);
        const pitch = pitchFor(state.position.y, opts.cruiseY);

        const speed = Math.hypot(state.velocity.x, state.velocity.z);
        const wantBoost = gliding && boostTicks <= 0 && sinceBoost >= MIN_BOOST_GAP_TICKS && speed < BOOST_BELOW_SPEED;
        if (wantBoost) {
          if (this.rocketCount() === 0) {
            return this.abort('out of rockets mid-flight');
          }
          /**
           * Re-equip when the held STACK runs dry, not just when the inventory does.
           *
           * The first successful flight hid this: it was handed 187 rockets as 64 + 64 + 59, equipped
           * the 59-stack, burned it, and then called activateItem 51 more times into an empty hand
           * while two full stacks sat in other slots. The flight only survived because an elytra
           * glides well enough to coast the last 1,400 blocks unpowered — on a longer leg it would
           * simply have sunk, with the log cheerfully reporting rockets it was not burning.
           *
           * The equip is a round trip and does stall the position stream briefly, but it happens
           * once per 64 rockets rather than once per boost, which is the distinction that made
           * pre-equipping worth doing in the first place.
           */
          if (!(await this.ensureRocketInHand())) {
            return this.abort('rockets are in the inventory but could not be equipped');
          }
          // A local packet with nothing to await — the whole point of pre-equipping.
          this.bot.activateItem();
          this.rocketsUsed += 1;
          boostTicks = ASSUMED_BOOST_TICKS;
          sinceBoost = 0;
        }

        let velocity = state.velocity;
        if (boostTicks > 0) {
          velocity = applyBoost(velocity, yaw, pitch);
          boostTicks -= 1;
        }
        sinceBoost += 1;

        state = stepElytra({ position: state.position, velocity }, yaw, pitch);
        this.writePosition(state, yaw, pitch);

        if (Date.now() - lastReportAt > 15_000) {
          lastReportAt = Date.now();
          this.log.info(
            `in flight — ${dist(left)} remaining, y ${Math.round(state.position.y)}, ` +
              `${(speed * 20).toFixed(0)} blocks/s, ${this.rocketCount()} rockets left` +
              (this.corrections > 0 ? `, ${this.corrections} corrections` : ''),
          );
        }

        await sleep(TICK_MS);
      }
      return this.abort('flight timed out');
    } finally {
      this.bot.off('forcedMove', onForcedMove);
      this.bot.physicsEnabled = physicsWas;
    }
  }

  private abort(reason: string): FlightOutcome {
    return { kind: 'aborted', reason, rocketsUsed: this.rocketsUsed, corrections: this.corrections };
  }
}
