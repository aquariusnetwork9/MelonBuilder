import type { Bot } from 'mineflayer';
import type { Item } from 'prismarine-item';
import { Vec3 } from 'vec3';

import type { ElytraConfig } from './config.js';
import { Logger, dist } from './logger.js';
import { horizontalDistance, pruneDistantChunks } from './world.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export type TravelResult =
  | { readonly kind: 'arrived'; readonly flightMs: number; readonly rocketsUsed: number }
  | { readonly kind: 'aborted'; readonly reason: string; readonly rocketsUsed: number };

/**
 * Remaining durability of a damageable item (maxDurability minus damage taken).
 *
 * Standalone as well as a method, because the bootstrap has to answer "has a human handed this
 * account a serviceable elytra yet?" before there is any reason to construct a pilot.
 */
export function remainingDurability(item: Item): number {
  const max = item.maxDurability ?? 432;
  const damage = (item as unknown as { durabilityUsed?: number }).durabilityUsed ?? 0;
  return max - damage;
}

/**
 * Elytra travel between stash sites.
 *
 * A note on framing, because the request asked for "flight exploits": nothing here bypasses movement
 * validation, and it does not need to. Firework-boosted elytra is genuinely the fastest travel in the
 * game, it is ordinary client behaviour that no anti-cheat objects to, and — importantly — the
 * alternative does not actually help. Packet-level movement tricks are keyed to a specific protocol,
 * and every packet this bot sends is being rewritten by ViaVersion on the way in (we speak 1.20.1 to
 * a much newer server), so anything depending on exact movement-packet semantics is rewritten out
 * from under it. Rockets are both more reliable and faster.
 *
 * Elytra is also deliberately NOT used for the build itself. You cannot hover on an elytra, and stash
 * placement needs the bot to hold a position within ~4 blocks of the target for a rotation-settle plus
 * a place packet. The builder pillars up instead, which is what the technique is for. Fly between
 * sites; scaffold within one.
 */
export class ElytraPilot {
  private rocketsUsed = 0;

  constructor(
    private readonly bot: Bot,
    private readonly config: ElytraConfig,
    private readonly log: Logger,
  ) {}

  private items(name: string): Item[] {
    return this.bot.inventory.items().filter((item) => item.name === name);
  }

  private count(name: string): number {
    return this.items(name).reduce((sum, item) => sum + item.count, 0);
  }

  /** Remaining durability of an elytra item (maxDurability minus damage). */
  private durability(item: Item): number {
    return remainingDurability(item);
  }

  /**
   * Make sure a serviceable elytra is on the torso, swapping in a fresh one when the current one is
   * nearly gone. Ported from Musheor's ElytraTweakz `auto-swap-broken` (default threshold 10; we use
   * a larger default because a bot cannot react to a mid-flight break the way a human can).
   */
  async ensureElytra(): Promise<boolean> {
    const worn = this.bot.inventory.slots[6]; // torso armour slot
    if (worn?.name === 'elytra' && this.durability(worn) > this.config.durabilityThreshold) {
      return true;
    }

    const spare = this.items('elytra')
      .filter((item) => this.durability(item) > this.config.durabilityThreshold)
      .sort((a, b) => this.durability(b) - this.durability(a))[0];

    if (!spare) {
      this.log.warn('no elytra above the durability threshold available');
      return false;
    }

    await this.bot.equip(spare, 'torso');
    await this.bot.waitForTicks(4);
    this.log.info(`equipped a fresh elytra (${this.durability(spare)} durability remaining)`);
    return true;
  }

  /** Fire a rocket, but only if one is not already burning. Mirrors ElytraTweakz's rocket keybind. */
  private async fireRocket(): Promise<boolean> {
    if (this.bot.fireworkRocketDuration > 0) {
      return false;
    }
    const rocket = this.items('firework_rocket')[0];
    if (!rocket) {
      return false;
    }
    if (this.bot.heldItem?.name !== 'firework_rocket') {
      await this.bot.equip(rocket, 'hand');
    }
    this.bot.activateItem();
    this.rocketsUsed += 1;
    return true;
  }

  /**
   * Vertical clearance above the bot's head, in blocks, capped at `max`.
   *
   * A count, never a position — see logger.ts.
   *
   * This exists because the first live launch failed in a way the old code could not describe. It
   * reported gliding, lost it 0.9s later, relaunched three times and burned five rockets in four
   * seconds. Every one of those attempts was the bot jumping into a ceiling: 6b6t drops new players
   * inside an enclosed spawn, and an elytra needs sky. Without this the failure reads as "lost the
   * glide", which sounds like a flight problem and is really a geometry problem.
   */
  private headroom(max = 24): number {
    const feet = this.bot.entity?.position;
    if (!feet) return 0;
    for (let up = 2; up <= max + 1; up += 1) {
      const block = this.bot.blockAt(feet.offset(0, up, 0));
      // An unloaded column reads as null. Treat that as blocked rather than open: launching into
      // chunks we cannot see is how a bot discovers a ceiling the expensive way.
      if (block === null || block.boundingBox !== 'empty') {
        return up - 2;
      }
    }
    return max;
  }

  /** Enough clearance to jump, engage, and take one rocket without meeting anything. */
  private static readonly MIN_HEADROOM = 6;

  /**
   * Never climb past this. Operator-confirmed: 6b6t's absolute ceiling is y 1500, so this leaves
   * room to overshoot on a boost without finding out what happens above it.
   */
  private static readonly MAX_ALTITUDE = 1_400;

  /**
   * Always climb at least this far above wherever the launch happened, even when the configured
   * cruise altitude is already below it. 6b6t drops most accounts on an obsidian roof at build
   * height, which is at or above the old default of 320 — the bot then believed it had arrived at
   * cruise and pitched down into the roof it was standing on.
   */
  private static readonly CLIMB_ABOVE_LAUNCH = 120;

  /**
   * Walk out from under whatever is overhead until there is sky.
   *
   * Deliberately a straight walk rather than pathfinding: it is the same technique that already gets
   * these accounts out of the lobby, it needs no navmesh in a chunk full of spawn griefing, and it is
   * bounded in time. If it does not find sky it says so, which is a far better failure than five
   * rockets and "lost the glide".
   */
  private async clearForTakeoff(yaw: number, maxMs = 30_000): Promise<boolean> {
    if (this.headroom() >= ElytraPilot.MIN_HEADROOM) {
      return true;
    }
    this.log.info(`only ${this.headroom()} blocks of clearance overhead — walking out from under it`);

    const deadline = Date.now() + maxMs;
    try {
      await this.bot.look(yaw, 0);
      this.bot.setControlState('forward', true);
      this.bot.setControlState('sprint', true);
      // Jump continuously: spawn geometry is full of one-block steps, and a bot that cannot climb
      // them walks into the same wall for thirty seconds and reports it as "no sky".
      this.bot.setControlState('jump', true);
      while (Date.now() < deadline) {
        await sleep(250);
        if (this.headroom() >= ElytraPilot.MIN_HEADROOM) {
          this.log.info('found open sky');
          return true;
        }
      }
    } finally {
      this.bot.clearControlStates();
    }

    this.log.error(`still under cover after ${Math.round(maxMs / 1000)}s — an elytra cannot launch from here`);
    return false;
  }

  /**
   * Is the bot currently gliding?
   *
   * Deliberately a method rather than a bare property read: this value is mutated by the server
   * between awaits, and reading the property directly lets TypeScript's control-flow analysis pin it
   * to whatever it was before the await — which is exactly the bug that would make a failed relaunch
   * look successful.
   */
  private isGliding(): boolean {
    return this.bot.entity.elytraFlying === true;
  }

  /**
   * Get airborne and start gliding, with a rocket to sustain it.
   *
   * This rocket is for TRAVEL, not for engaging the glide -- START_FALL_FLYING needs only a jump
   * (see HoverProbe.engageFromStanding). It is here because real gliding decays without thrust and
   * the bot would touch down within a couple of seconds of launching.
   */
  private async launch(): Promise<boolean> {
    if (this.isGliding()) {
      return true;
    }

    this.bot.setControlState('sneak', false);
    this.bot.setControlState('jump', true);
    await this.bot.waitForTicks(2);
    this.bot.setControlState('jump', false);

    try {
      await this.bot.elytraFly();
    } catch (error) {
      this.log.fail('could not start gliding', error);
      return false;
    }

    // The jump only buys a few ticks of airtime, so the first rocket has to land immediately or the
    // bot touches down and the glide cancels.
    await this.fireRocket();
    await this.bot.waitForTicks(5);
    return this.isGliding();
  }

  /**
   * The shared flight loop: get airborne, steer at `target`, and keep boosting until `remaining`
   * reaches zero.
   *
   * `remaining(here)` supplies BOTH the stop condition and the progress line, which is why it is one
   * function rather than a predicate and a metric that could drift apart. travelTo counts down the
   * distance to a site; departUntil counts down the distance to a radius. Neither one lands — that
   * decision belongs to the caller, and it is not the same decision in both cases.
   *
   * Progress is reported as a scalar only — never a position. See logger.ts.
   */
  private async cruise(
    target: Vec3,
    remaining: (here: Vec3) => number,
    timeoutMs: number,
  ): Promise<{ kind: 'reached' } | { kind: 'aborted'; reason: string }> {
    if (this.count('firework_rocket') === 0) {
      return { kind: 'aborted', reason: 'no firework rockets in inventory' };
    }
    if (!(await this.ensureElytra())) {
      return { kind: 'aborted', reason: 'no serviceable elytra' };
    }

    const startedAtMs = Date.now();
    this.log.info(`departing — ${dist(remaining(this.bot.entity.position))} to run`);

    /**
     * THE CRUISE ALTITUDE IS RELATIVE TO WHERE WE LAUNCHED, not an absolute from config.
     *
     * The first live launch failed on exactly this. 6b6t drops most accounts on an obsidian roof at
     * build height, and the configured cruise was 320 — so the bot took off already AT its cruise
     * altitude, the pitch rule read "you have arrived" and put the nose down, and it settled back
     * onto the obsidian within a second. Three relaunches, five rockets, and a "lost the glide"
     * message that pointed at the flight rather than at the arithmetic.
     *
     * Taking the higher of the two means a launch from the ground still climbs to the configured
     * altitude, and a launch from a roof still climbs clear of the roof.
     */
    const launchY = this.bot.entity.position.y;
    const cruiseTargetY = Math.min(
      ElytraPilot.MAX_ALTITUDE,
      Math.max(this.config.cruiseY, launchY + ElytraPilot.CLIMB_ABOVE_LAUNCH),
    );
    this.log.info(`climbing to y ${Math.round(cruiseTargetY)} before running out`);

    const yawToTarget = (here: Vec3): number => Math.atan2(-(target.x - here.x), -(target.z - here.z));
    if (!(await this.clearForTakeoff(yawToTarget(this.bot.entity.position)))) {
      return { kind: 'aborted', reason: 'no open sky above the launch point' };
    }
    if (!(await this.launch())) {
      return { kind: 'aborted', reason: 'failed to get airborne' };
    }

    let lastRocketAt = Date.now();
    let lastReportAt = 0;

    while (Date.now() - startedAtMs < timeoutMs) {
      const here = this.bot.entity.position;
      const left = remaining(here);

      if (left <= 0) {
        return { kind: 'reached' };
      }

      if (!this.isGliding()) {
        // Touched down or clipped something. One relaunch attempt, then give up.
        this.log.warn('glide interrupted — attempting to relaunch');
        if (!(await this.launch())) {
          return { kind: 'aborted', reason: 'lost the glide and could not relaunch' };
        }
      }

      if (!(await this.ensureElytra())) {
        return { kind: 'aborted', reason: 'elytra wore out mid-flight' };
      }

      // Steer. mineflayer yaw is atan2(-dx, -dz); pitch is positive-up.
      const dx = target.x - here.x;
      const dz = target.z - here.z;
      const yaw = Math.atan2(-dx, -dz);
      // Climb until cruise altitude, then hold roughly level. A slight nose-down while cruising
      // trades altitude for speed, which is what makes rocket-boosted elytra fast.
      const pitch = here.y < cruiseTargetY - 10 ? 0.5 : here.y > cruiseTargetY + 10 ? -0.25 : -0.05;
      await this.bot.look(yaw, pitch, true);

      /**
       * Fire whenever the last rocket has burned out, checked every loop rather than on a timer.
       *
       * The old code waited ELYTRA_ROCKET_INTERVAL_MS (1.8s) between attempts, which the operator
       * identified as the real problem: "it just sucks at using fireworks fast enough". A fixed
       * interval cannot know whether the glide is still sustained, so it fires late once the bot has
       * already bled speed and started sinking. fireRocket() self-gates on fireworkRocketDuration,
       * so calling it every 100ms boosts the moment the previous rocket expires and does nothing at
       * all in between — the cadence is set by the rockets, not by a guess about them.
       */
      if (Date.now() - lastRocketAt >= 100) {
        lastRocketAt = Date.now();
        if (this.count('firework_rocket') === 0) {
          this.log.warn('out of rockets — gliding as far as the remaining altitude allows');
        } else {
          await this.fireRocket();
        }
      }

      if (Date.now() - lastReportAt > 15_000) {
        lastReportAt = Date.now();
        this.log.info(`in flight — ${dist(left)} remaining, ${this.count('firework_rocket')} rockets left`);
      }

      await sleep(100);
    }

    return { kind: 'aborted', reason: 'flight timed out' };
  }

  /**
   * Fly to `target` (horizontal position; Y is managed by the cruise profile), then land.
   *
   * Progress is reported as a scalar distance only — never a position. See logger.ts.
   */
  async travelTo(target: Vec3, timeoutMs = 15 * 60_000): Promise<TravelResult> {
    this.rocketsUsed = 0;
    const departedAtMs = Date.now();

    const result = await this.cruise(
      target,
      (here) => horizontalDistance(here, target) - this.config.arriveRadius,
      timeoutMs,
    );
    if (result.kind === 'aborted') {
      return { kind: 'aborted', reason: result.reason, rocketsUsed: this.rocketsUsed };
    }

    this.log.info('within the arrival radius of the site — descending');
    return this.descend(departedAtMs);
  }

  /**
   * Fly outward until `atOrBeyond(here)` holds, and STAY AIRBORNE.
   *
   * Written for the bootstrap's escape from the spawn radius, where the goal is a threshold rather
   * than a place — and where landing is the one thing you must not do. The overworld a few thousand
   * blocks from an anarchy spawn is a burned wasteland; a bot that touches down there is liable to
   * find lava, and dying costs the flight, the kit a human just handed over, and the respawn puts it
   * straight back at the point it was trying to leave. Teleporting works perfectly well mid-glide,
   * so there is nothing to gain by coming down first.
   */
  async departUntil(
    target: Vec3,
    atOrBeyond: (here: Vec3) => number,
    timeoutMs = 10 * 60_000,
  ): Promise<TravelResult> {
    this.rocketsUsed = 0;
    const departedAtMs = Date.now();

    const result = await this.cruise(target, atOrBeyond, timeoutMs);
    if (result.kind === 'aborted') {
      return { kind: 'aborted', reason: result.reason, rocketsUsed: this.rocketsUsed };
    }
    return { kind: 'arrived', flightMs: Date.now() - departedAtMs, rocketsUsed: this.rocketsUsed };
  }

  /** Bleed off altitude and land. Stops rockets so the bot does not overshoot the site. */
  /**
   * How far the bot is above the first solid block beneath it, or null if there is none in range.
   * Scans a bounded column so a descent over an ocean trench cannot walk the whole world height.
   */
  private blocksAboveGround(maxDrop = 64): number | null {
    const feet = this.bot.entity.position;
    for (let drop = 1; drop <= maxDrop; drop += 1) {
      const below = this.bot.blockAt(feet.offset(0, -drop, 0));
      if (below === null) return null; // unloaded chunk — no honest answer, so do not pretend
      if (below.boundingBox === 'block') return drop;
    }
    return null;
  }

  private async descend(departedAtMs: number): Promise<TravelResult> {
    const deadline = Date.now() + 90_000;
    await this.bot.look(this.bot.entity.yaw, -0.6, true);

    while (Date.now() < deadline) {
      if (this.bot.entity.onGround) {
        break;
      }
      /**
       * A short rocket burst near the ground converts a fatal descent into a survivable one — but
       * "near the ground" has to mean near the GROUND, not below y 80.
       *
       * This brake was gated on absolute altitude and it killed bot_3 on 2026-08-11: the flight
       * cruised at y 440, the terrain it came down on sits above y 80, so the bot fell through the
       * entire braking window without ever entering it and hit the surface unbraked. The escape had
       * worked — 4,495 blocks past the spawn boundary — and the landing threw it away, respawning
       * the account back at spawn with its /tpa already sent to the operator.
       *
       * Measuring against the surface underneath makes the brake fire on a mountain top and over a
       * deep ocean alike. If nothing solid is found below (a void column), fall back to the old
       * absolute test rather than never braking at all.
       */
      const above = this.blocksAboveGround();
      const falling = this.bot.entity.velocity.y < -1.2;
      if (falling && (above === null ? this.bot.entity.position.y < 80 : above < 18)) {
        await this.fireRocket();
      }
      await sleep(100);
    }

    await this.bot.waitForTicks(10);
    pruneDistantChunks(this.bot, 8);

    if (!this.bot.entity.onGround) {
      return { kind: 'aborted', reason: 'did not land within the descent window', rocketsUsed: this.rocketsUsed };
    }
    return { kind: 'arrived', flightMs: Date.now() - departedAtMs, rocketsUsed: this.rocketsUsed };
  }
}
