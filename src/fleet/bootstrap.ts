/**
 * Bootstrap planning. PURE — no mineflayer, no vec3, no fs, in keeping with the rest of src/fleet.
 * Every rule here is testable with object literals and no live server, which matters because these
 * are the decisions that get a real account teleported across a real anarchy map exactly once.
 *
 * WHAT BOOTSTRAP IS. An account joins wherever the server last left it, which for a fresh account is
 * spawn. The build site is millions of blocks away, so nothing gets there by travelling. It gets
 * there by teleporting to the anchor — the one account that already holds a home at the site — and
 * then setting its own home. After that runs ONCE, every future session for that account is
 * connect → /home → work, and none of this machinery is ever needed again.
 *
 * The obstacle is 6b6t's spawn rule: you cannot teleport OUT from within 5,000 blocks of 0,0. You
 * can teleport IN to that region from outside, and /home is exempt from the rule entirely — which is
 * exactly why setting a home is the whole point of this exercise.
 */

/* ------------------------------------------------------------------------------------------------
 * The command set.
 * ---------------------------------------------------------------------------------------------- */

/**
 * THE BOOTSTRAP COMMANDS — a separate trust domain from the escape ladder's, deliberately.
 *
 * worldstate.ts's `isCommandPermissible` BLOCKS /tpa, /tpaccept, /home and /sethome, and that is
 * correct where it lives: the ladder's candidates are harvested from an anarchy server's chat and
 * topped up from an operator's env var, so a teleport in that set would be a stranger's lever on
 * where our bots stand.
 *
 * These are the opposite kind of command, and the difference is structural rather than a promise:
 *
 *   - they are a CLOSED UNION declared in this file, not strings from anywhere,
 *   - nothing the server says and nothing in .env can add a member,
 *   - the entire set has exactly ONE variable in it — a Minecraft username — and that username must
 *     match the registration charset before it can be interpolated.
 *
 * That last point is what makes injection impossible rather than unlikely. A username cannot contain
 * a space or a newline, so no roster entry, however malformed, can turn one command into two.
 */
export type BootstrapCommand =
  | { readonly kind: 'skiplobby' }
  | { readonly kind: 'tpa'; readonly target: string }
  | { readonly kind: 'tpahere'; readonly target: string }
  /** 6b6t's accept. NOT /tpaccept — operator-confirmed, and it has no cooldown. */
  | { readonly kind: 'tpy'; readonly target: string | null }
  /** 6b6t REQUIRES a home name: bare /sethome is rejected with a usage hint. Captured live 2026-08-10. */
  | { readonly kind: 'sethome'; readonly name: string }
  /** Removing the old home is required before re-setting it — and 6b6t wants ~a minute between them. */
  | { readonly kind: 'delhome'; readonly name: string }
  | { readonly kind: 'home'; readonly name: string };

/** Mojang's registration charset. 3-16 of [A-Za-z0-9_] — no spaces, so no command can be split. */
export const USERNAME_PATTERN = /^[A-Za-z0-9_]{3,16}$/;

export function isValidUsername(name: string): boolean {
  return USERNAME_PATTERN.test(name);
}

function requireUsername(name: string, where: string): string {
  if (!isValidUsername(name)) {
    /**
     * THROW rather than sanitise. A sanitised name silently produces a DIFFERENT command — one that
     * teleports to the wrong player, or that the server parses as two commands. There is no salvage
     * here that is safer than stopping, and this only ever fires on a malformed roster.
     */
    throw new Error(`refusing to build /${where}: "${name}" is not a Minecraft username`);
  }
  return name;
}

/** Home names go on the wire too, so they get the same treatment as usernames: validate, never sanitise. */
export const HOME_NAME_PATTERN = /^[A-Za-z0-9_]{1,16}$/;

export function isValidHomeName(name: string): boolean {
  return HOME_NAME_PATTERN.test(name);
}

function requireHomeName(name: string): string {
  if (!isValidHomeName(name)) {
    throw new Error(`refusing to build a home command: "${name}" is not a usable home name`);
  }
  return name;
}

export function renderCommand(cmd: BootstrapCommand): string {
  switch (cmd.kind) {
    case 'skiplobby':
      return '/skiplobby on';
    case 'sethome':
      return `/sethome ${requireHomeName(cmd.name)}`;
    case 'delhome':
      return `/delhome ${requireHomeName(cmd.name)}`;
    case 'home':
      return `/home ${requireHomeName(cmd.name)}`;
    case 'tpa':
      return `/tpa ${requireUsername(cmd.target, 'tpa')}`;
    case 'tpahere':
      return `/tpahere ${requireUsername(cmd.target, 'tpahere')}`;
    case 'tpy':
      /**
       * 6b6t's accept is `/tpy <requestor>`, not the `/tpaccept` most plugins use — operator-
       * confirmed, and worth stating loudly because the wrong literal fails as silence: the request
       * sits there unanswered and the bot reads it as "the spawn rule refused us".
       *
       * Named where we can. A bare accept takes the most recent request, and on an anarchy server
       * the most recent request is not necessarily ours — a stranger's /tpa landing inside our
       * window would otherwise bring them to the build site.
       */
      return cmd.target === null ? '/tpy' : `/tpy ${requireUsername(cmd.target, 'tpy')}`;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Departure geometry.
 * ---------------------------------------------------------------------------------------------- */

/** 6b6t's spawn rule: no outbound teleport from inside this radius. Operator-confirmed. */
export const SPAWN_RADIUS = 5_000;

/** Where we aim. The margin covers the arrival tolerance of the flight and ordinary drift. */
export const DEPARTURE_TARGET_RADIUS = 5_500;

export interface Horizontal2 {
  readonly x: number;
  readonly z: number;
}

/**
 * Distance from spawn, measured as max(|x|,|z|) — Chebyshev — and NOT as sqrt(x² + z²).
 *
 * The choice of metric is load-bearing and gets it wrong silently. We do not know which one the
 * server checks, so we use the one that satisfies BOTH. Chebyshev never exceeds Euclidean, so
 * max(|x|,|z|) >= 5000 implies sqrt(x² + z²) >= 5000. The converse is false, and that is the trap:
 * a bot 5,500 blocks out on a 45-degree bearing sits at |x| = |z| = 3,889 and would fail a per-axis
 * check having comfortably passed a radial one — it would fly the whole way and still be refused.
 */
export function spawnDistance(pos: Horizontal2): number {
  return Math.max(Math.abs(pos.x), Math.abs(pos.z));
}

export function hasDeparted(pos: Horizontal2, radius: number = SPAWN_RADIUS): boolean {
  return spawnDistance(pos) >= radius;
}

/**
 * The nearest point that satisfies the rule: extend along whichever axis is already dominant,
 * sign-preserving, leaving the other coordinate alone. That is the closest corner of the Chebyshev
 * square, so it is also the shortest flight — and it keeps the bot on an axis, which on 6b6t is
 * where the highways run and the terrain is already cleared.
 *
 * From dead centre (0,0) the tie breaks east, arbitrarily but deterministically.
 */
export function departureGoal(pos: Horizontal2, radius: number = DEPARTURE_TARGET_RADIUS): Horizontal2 {
  if (hasDeparted(pos, radius)) {
    return pos; // Never fly backwards to reach a threshold we already satisfy.
  }
  if (Math.abs(pos.x) >= Math.abs(pos.z)) {
    return { x: (pos.x < 0 ? -1 : 1) * radius, z: pos.z };
  }
  return { x: pos.x, z: (pos.z < 0 ? -1 : 1) * radius };
}

/**
 * Rockets needed to cover `blocks` on a boosted glide, with margin.
 *
 * MEASURED, not guessed. Flying the real controller through the real physics in verify-flight.mjs
 * costs 143 rockets for a 5,500-block leg launched from build height — about one per 38 blocks, most
 * of the shortfall being the climb out. A quarter again on top covers headwind off the bearing and
 * the fact that running dry mid-flight strands the account exactly where it cannot teleport from.
 *
 * The first version of this divided by 50 and asked for 124, which the simulation then showed was
 * nineteen rockets short of the flight it was sizing.
 */
export function rocketsFor(blocks: number): number {
  return Math.max(16, Math.ceil(blocks / 30));
}

/* ------------------------------------------------------------------------------------------------
 * Kit readiness.
 * ---------------------------------------------------------------------------------------------- */

export interface KitView {
  readonly wearingElytra: boolean;
  /** Best remaining durability across worn and carried elytra, or null if there is none at all. */
  readonly bestElytraDurability: number | null;
  readonly rockets: number;
}

export interface KitNeed {
  readonly rockets: number;
  readonly comfortableRockets: number;
  readonly elytraDurability: number;
}

export interface KitReadiness {
  readonly ready: boolean;
  /** Blocking gaps. Non-empty means the flight cannot start. */
  readonly missing: readonly string[];
  /** Non-blocking concerns worth saying out loud while a human is standing there able to fix them. */
  readonly marginal: readonly string[];
}

export function kitNeedFor(blocks: number, minDurability = 40): KitNeed {
  const rockets = rocketsFor(blocks);
  return { rockets, comfortableRockets: Math.ceil(rockets * 1.5), elytraDurability: minDurability };
}

export function kitReadiness(view: KitView, need: KitNeed): KitReadiness {
  const missing: string[] = [];
  const marginal: string[] = [];

  if (view.bestElytraDurability === null) {
    missing.push('an elytra');
  } else if (view.bestElytraDurability < need.elytraDurability) {
    // Blocking, not marginal: an elytra that breaks mid-flight drops the account into terrain it
    // cannot teleport out of, which costs the whole attempt plus whatever it was carrying.
    missing.push(
      `an elytra with more than ${need.elytraDurability} durability (best carried: ${view.bestElytraDurability})`,
    );
  }

  if (view.rockets < need.rockets) {
    missing.push(`${need.rockets - view.rockets} more firework rockets (have ${view.rockets}, need ${need.rockets})`);
  } else if (view.rockets < need.comfortableRockets) {
    marginal.push(
      `${view.rockets} rockets is enough but leaves no margin — ${need.comfortableRockets} would be comfortable`,
    );
  }

  return { ready: missing.length === 0, missing, marginal };
}

/* ------------------------------------------------------------------------------------------------
 * Reading the outcome.
 * ---------------------------------------------------------------------------------------------- */

/**
 * A teleport moved us; anything smaller did not.
 *
 * Position-based rather than chat-based on purpose. We never have to guess at 6b6t's wording, and a
 * player in chat cannot fake it. The threshold only has to clear rubber-banding and chunk-load
 * corrections — the bot is standing still while it waits — and a real teleport to a site millions of
 * blocks out overshoots it by three orders of magnitude.
 */
export const TELEPORT_JUMP_BLOCKS = 1_000;

export function looksTeleported(
  before: Horizontal2,
  after: Horizontal2,
  minJump: number = TELEPORT_JUMP_BLOCKS,
): boolean {
  return Math.hypot(after.x - before.x, after.z - before.z) >= minJump;
}

/** Close enough to the anchor to call it the same place — used to skip a bootstrap that is already done. */
export function isColocated(a: Horizontal2, b: Horizontal2, radius = 256): boolean {
  return Math.hypot(a.x - b.x, a.z - b.z) <= radius;
}

/**
 * Did the server confirm a home was set?
 *
 * Heuristic, and labelled as one everywhere it is used. We have no captured sample of 6b6t's
 * /sethome reply, and the honest options were "guess a phrase" or "believe the command worked
 * because we sent it" — this is the third one: require the server to have said something about a
 * home, and require that something not to be a refusal. Several plausible refusals ("you have
 * reached the maximum number of homes") contain the word "home" too, which is exactly why a bare
 * substring test would have reported success on failure.
 *
 * The real proof is the next session's /home. The caller says so in its report rather than implying
 * this settled it.
 */
const HOME_REFUSALS = [
  'maximum',
  'limit',
  'cannot',
  "can't",
  'not allowed',
  // Captured verbatim from 6b6t's answer to a bare /sethome.
  'invalid',
  'did you mean',
  // Bare 'permission' rather than a phrasing. "no permission", "do not have permission" and
  // "insufficient permission" are the same refusal written three ways, and a reply that genuinely
  // set a home has no reason to mention permissions at all — so matching the noun catches the whole
  // family where matching a phrase catches whichever one we happened to imagine.
  'permission',
  'denied',
  'unknown command',
  'usage:',
  'error',
  'failed',
];

export function looksLikeHomeSet(text: string): boolean {
  const lower = text.toLowerCase();
  if (!lower.includes('home')) return false;
  if (looksLikeUsageHint(text)) return false;
  return !HOME_REFUSALS.some((refusal) => lower.includes(refusal));
}

/**
 * A line that is documenting a command rather than reporting one.
 *
 * `/sethome <homeName> - Sets a home at your current location.` is the line that broke the first
 * live bootstrap: it mentions a home, it says "sets a home at your current location", and it is a
 * HELP ENTRY for a command that was just rejected. Nothing about its wording distinguishes it from
 * success — but its SHAPE does, and shape is what this matches.
 */
export function looksLikeUsageHint(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.startsWith('/') || /[<>]/.test(trimmed);
}

export type SetHomeResult = 'confirmed' | 'refused' | 'silent' | 'unclear';

/**
 * Read the whole reply to /sethome as ONE block, not line by line.
 *
 * THIS IS THE BUG THAT MARKED AN ACCOUNT BOOTSTRAPPED WHEN IT WAS NOT. 6b6t answered a bare
 * /sethome with two lines:
 *
 *     Invalid command! Did you mean:
 *     /sethome <homeName> - Sets a home at your current location.
 *
 * Judged individually, the first is plainly a refusal and the second reads like a confirmation — and
 * `lines.some(looksLikeHomeSet)` only needs one line to agree. So a rejected command was recorded as
 * a home, the roster was written, and the run exited 0. A multi-line error is one answer, and has to
 * be judged as one: ANY refusal anywhere in the window refuses the whole thing, and a confirmation
 * only counts when nothing else contradicts it.
 *
 * Player chat is dropped first, because on 6b6t it arrives as system chat and would otherwise let
 * a stranger typing about homes decide whether an account is bootstrapped.
 */
export function readSetHomeResult(
  lines: readonly string[],
  isPlayerChat: (text: string) => boolean,
): SetHomeResult {
  const fromServer = lines.filter((line) => !isPlayerChat(line));
  if (fromServer.length === 0) return 'silent';

  const refused = fromServer.some(
    (line) => looksLikeUsageHint(line) || HOME_REFUSALS.some((r) => line.toLowerCase().includes(r)),
  );
  if (refused) return 'refused';

  return fromServer.some(looksLikeHomeSet) ? 'confirmed' : 'unclear';
}

/** Vanilla's parser error, and the common plugin variants. Tells us a command does not exist here. */
export function looksLikeUnknownCommand(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes('unknown command') ||
    lower.includes('unknown or incomplete command') ||
    lower.includes('command not found')
  );
}

/* ------------------------------------------------------------------------------------------------
 * The route.
 * ---------------------------------------------------------------------------------------------- */

/**
 * How this account is going to reach the site.
 *
 *  already-onsite — it is standing with the anchor. Nothing to do but set a home.
 *  pull           — the anchor asks it over with /tpahere. FREE: no kit, no flight, no rockets.
 *  flight         — the account flies clear of spawn under its own power, then teleports out.
 *
 * `pull` is tried first because it costs one command to find out, and if 6b6t's spawn rule is
 * written against the requesting player rather than the travelling one, it makes the entire kit
 * handover and the 5.5k flight unnecessary. If it is written against the travelling player — the
 * likelier reading — nothing has been lost but a few seconds, and the flight runs as planned.
 * Neither outcome is assumed; the position tells us which happened.
 */
export type Route = 'already-onsite' | 'pull' | 'flight';

export interface RouteDecision {
  readonly route: Route;
  readonly reason: string;
  /** Blocks the account must cover under its own power before it can teleport out. 0 for pull. */
  readonly flightDistance: number;
}

export function planRoute(
  subject: Horizontal2,
  anchor: Horizontal2,
  pullAvailable: boolean,
  radius: number = DEPARTURE_TARGET_RADIUS,
): RouteDecision {
  if (isColocated(subject, anchor)) {
    return {
      route: 'already-onsite',
      reason: 'the account is already standing with the anchor — only a home is missing',
      flightDistance: 0,
    };
  }
  if (pullAvailable) {
    return {
      route: 'pull',
      reason: 'trying the free route first: the anchor asks the account over with /tpahere',
      flightDistance: 0,
    };
  }
  const goal = departureGoal(subject, radius);
  return {
    route: 'flight',
    reason: hasDeparted(subject, SPAWN_RADIUS)
      ? 'already clear of the spawn radius — no flight needed before the teleport'
      : 'inside the spawn radius, where outbound teleports are refused — flying clear first',
    flightDistance: Math.hypot(goal.x - subject.x, goal.z - subject.z),
  };
}
