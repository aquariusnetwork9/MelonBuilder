/**
 * Join-state classification. PURE — this module imports nothing from mineflayer, vec3 or node:fs,
 * so every rule in it is testable with object literals and no live server. That constraint is the
 * whole point: the classification is the part we cannot debug against 6b6t interactively, so it has
 * to be provable offline.
 *
 * WHY THIS EXISTS AT ALL: an unranked account does not land in the world, it lands in a lobby. Every
 * readiness signal the bot previously trusted turns out to fire there too:
 *
 *   - `bot.on('spawn')` is emitted from `bot._client.once('update_health')` (health.js:11-15). It
 *     proves a health packet arrived, nothing more. A lobby sends one.
 *   - Inventory non-emptiness proves nothing either: a lobby hands you a server-selector compass,
 *     which is exactly one item, and that satisfied the old "an inventory arrived, we're in a world"
 *     test.
 *   - `bot.game.dimension` is derived from `worldType` and is identical for a lobby and the world
 *     when both sit behind the same proxy.
 *
 * So readiness is decided here, from several independent signals, and the result is allowed to be
 * "unknown". An honest unknown that halts is worth more than a confident wrong answer that flies a
 * bot into a wall.
 */

export type Verdict = 'world' | 'lobby' | 'queue' | 'limbo' | 'auth-gate' | 'unknown';

/**
 * 'high'  — the world gate held AND something independent corroborated it.
 * 'assumed' — the world gate held with zero corroboration. Survival gamemode does not PROVE a world;
 *             a survival lobby with real chunks under the bot is the one case this cannot decide,
 *             and it is disclosed rather than papered over.
 */
export type Confidence = 'high' | 'assumed';

export type RungId =
  | 'wait'
  | 'discover'
  | 'walk-out'
  | 'cmd-operator'
  | 'gui'
  | 'item'
  | 'entity'
  | 'nudge'
  | 'cmd-allowlisted';

export type EscapeMode = 'off' | 'observe' | 'auto';

/**
 * A command the bot may consider sending. `source` is a CLOSED union with no 'guess' member — that
 * is what makes "the bot can never send a command nobody offered it" a structural property rather
 * than a promise. Every literal here came from the server or from a human.
 */
export interface OfferedCommand {
  readonly literal: string;
  readonly source: 'declare_commands' | 'tab_complete' | 'click_event' | 'operator';
}

export interface CounterSample {
  readonly numbers: readonly number[];
  readonly atMs: number;
}

export interface CounterTemplate {
  readonly template: string;
  readonly samples: readonly CounterSample[];
  readonly lastSeenAt: number;
}

export interface AuthGate {
  readonly url: string;
  readonly code: string;
}

/** Everything the classifier is allowed to look at. Assembled by the tap in join.ts. */
export interface JoinSnapshot {
  readonly nowMs: number;
  readonly hasPosition: boolean;
  /** `bot.blockAt(bot.entity.position) != null`. The second of tickPhysics' two early-returns. */
  readonly chunkUnderFeet: boolean;
  /** Whether a real `physicsTick` has been observed. Proves the client is simulating, not guessing. */
  readonly physicsTicked: boolean;
  readonly gameMode: string | null;
  /** Title of a window the SERVER opened without us asking. The strongest single lobby tell. */
  readonly unpromptedWindowTitle: string | null;
  /** Exactly one hotbar item, custom-named, and not a placeable block. Shape, not presence. */
  readonly selectorShape: boolean;
  readonly namedEntityCount: number;
  readonly playerChatSeen: boolean;
  readonly counters: readonly CounterTemplate[];
  readonly authGate: AuthGate | null;
  /**
   * The server has announced arrival — "You're now playing on <worker>, hosted on <node>".
   *
   * NOT proof of the world. A second live capture (2026-08-10) showed this message arriving while
   * the bot was still in the LOBBY: it announces which backend worker you landed on, and the lobby
   * is a worker too. It may only ever PROMOTE an otherwise-passing gate, never override a failing
   * one — see classify(). An earlier version of this comment called it the only reliable
   * discriminator, which was wrong.
   */
  readonly arrivalMarkerSeen: boolean;
  /** Clientbound login/respawn packets beyond the first — a real sub-server transfer. */
  readonly transfers: number;
  /**
   * How many dimensions the server declared in the login packet, or null if not seen.
   *
   * Captured from both sides on 2026-08-10: the lobby declares exactly one
   * (`["minecraft:overworld"]`), the real world declares three (overworld, nether, end). That makes
   * it the sturdiest lobby tell available — it is structural, arrives in the login packet before
   * anything else, and cannot be varied by a server operator the way gamemode and chat text can.
   */
  readonly dimensionCount: number | null;
}

/**
 * Substrings that mean "you have arrived in the real world", matched case-insensitively.
 *
 * The first is captured verbatim from live traffic. The second is MelonBank's long-standing guess,
 * kept only as a fallback: it does NOT appear anywhere in the observed join, so anything relying on
 * it alone would never have fired.
 */
export const ARRIVAL_MARKERS = ["now playing on", 'welcome to 6b6t'];

export function looksLikeArrival(text: string): boolean {
  const lower = text.toLowerCase();
  return ARRIVAL_MARKERS.some((marker) => lower.includes(marker));
}

export interface Assessment {
  readonly verdict: Verdict;
  readonly confidence: Confidence;
  /** Human-readable, already safe to log — never contains coordinates. */
  readonly reason: string;
  /** Independent lobby tells that fired. A non-empty list vetoes 'world' into 'unknown'. */
  readonly indicators: readonly string[];
}

/** A live counter must not have gone quiet; older than this and it is history, not a queue. */
export const COUNTER_STALE_MS = 45_000;

/* ------------------------------------------------------------------------------------------------
 * Queue detection, without knowing a single word of 6b6t's queue wording.
 *
 * We have zero captured samples of 6b6t's queue — not one line, in either repo. Writing a phrase
 * list would mean inventing strings and then trusting them. Instead this is structural: collapse
 * every run of digits to '#', and call it a counter when one template recurs with exactly ONE slot
 * changing. That works on any wording, in any language, including wording nobody has ever seen.
 * ---------------------------------------------------------------------------------------------- */

export function templateOf(line: string): { template: string; numbers: number[] } {
  const numbers: number[] = [];
  const template = line.replace(/\d+/g, (match) => {
    numbers.push(Number(match));
    return '#';
  });
  return { template, numbers };
}

export function ingestCounter(
  existing: readonly CounterTemplate[],
  line: string,
  atMs: number,
): CounterTemplate[] {
  const { template, numbers } = templateOf(line);
  if (numbers.length === 0) {
    return [...existing];
  }
  const out = existing.map((c) => ({ ...c, samples: [...c.samples] }));
  const found = out.find((c) => c.template === template);
  if (found) {
    found.samples.push({ numbers, atMs });
    // Keep the window bounded; a queue that runs for an hour must not grow unboundedly.
    if (found.samples.length > 40) {
      found.samples.splice(0, found.samples.length - 40);
    }
    return out.map((c) => (c.template === template ? { ...c, lastSeenAt: atMs } : c));
  }
  out.push({ template, samples: [{ numbers, atMs }], lastSeenAt: atMs });
  return out;
}

/**
 * A template qualifies as a live counter when it has recurred at least 3 times, spans at least 10s,
 * has EXACTLY ONE numeric slot that varies (two varying slots is a clock or a scoreboard, not a
 * queue position), that slot took at least 2 distinct values, and it has been seen recently.
 */
export function liveCounter(
  counters: readonly CounterTemplate[],
  nowMs: number,
  staleMs: number = COUNTER_STALE_MS,
): CounterTemplate | null {
  for (const c of counters) {
    if (c.samples.length < 3) continue;
    if (nowMs - c.lastSeenAt > staleMs) continue;

    const span = c.samples[c.samples.length - 1]!.atMs - c.samples[0]!.atMs;
    if (span < 10_000) continue;

    const slotCount = c.samples[0]!.numbers.length;
    if (!c.samples.every((s) => s.numbers.length === slotCount)) continue;

    let varyingSlot = -1;
    let varyingCount = 0;
    for (let slot = 0; slot < slotCount; slot += 1) {
      const values = new Set(c.samples.map((s) => s.numbers[slot]));
      if (values.size >= 2) {
        varyingCount += 1;
        varyingSlot = slot;
      }
    }
    if (varyingCount === 1 && varyingSlot >= 0) {
      return c;
    }
  }
  return null;
}

/**
 * Is the queue moving? A stalled queue and a progressing one call for different patience, and a
 * counter that never changes is probably not a queue at all.
 */
export function counterTrend(counter: CounterTemplate): 'progressing' | 'stalled' | 'unknown' {
  const slotCount = counter.samples[0]?.numbers.length ?? 0;
  for (let slot = 0; slot < slotCount; slot += 1) {
    const values = counter.samples.map((s) => s.numbers[slot]!);
    if (new Set(values).size < 2) continue;
    const first = values[0]!;
    const last = values[values.length - 1]!;
    // Queues count down toward 1. Anything monotonic in either direction is movement.
    if (last !== first) return 'progressing';
  }
  return 'stalled';
}

/* ------------------------------------------------------------------------------------------------
 * Auth gate detection, by SHAPE rather than by phrase.
 *
 * MelonBank carries three guessed auth-gate phrases that have never fired once. Rather than inherit
 * them, this matches what such a gate must contain in order to function at all: a URL you visit and
 * a short token you type. The caller passes only messages with `sender === null` (system messages),
 * so a player in chat cannot forge one.
 * ---------------------------------------------------------------------------------------------- */
/**
 * Does this system message look like a PLAYER talking?
 *
 * It has to be asked, because 6b6t routes player chat through systemChat. Captured live 2026-08-10:
 * lines like `Cool26078 » ?kits` and `[Prime] Meushi_mimi » ...` arrive with `sender === null`, which
 * is the exact signal every "only the server can say this" rule in this codebase was resting on. So
 * the sender check is necessary but NOT sufficient on this server, and anything that grants trust to
 * a message has to run this too.
 *
 * Matches the guillemet format 6b6t uses and vanilla's `<Name> message`, both anchored so that a
 * server line merely quoting a chat message is not mistaken for one.
 */
const PLAYER_CHAT_SHAPES = [
  /^(?:\[[^\]]*\]\s*)*[A-Za-z0-9_]{3,16}\s*»/u,
  /^(?:\[[^\]]*\]\s*)*<[A-Za-z0-9_]{3,16}>/u,
];

export function looksLikePlayerChat(text: string): boolean {
  const trimmed = text.trim();
  return PLAYER_CHAT_SHAPES.some((shape) => shape.test(trimmed));
}

export function looksLikeAuthGate(text: string): AuthGate | null {
  // A player can post a URL and a short code in chat, and on this server that arrives looking like a
  // server message. Believing one would park the bot for ten minutes waiting on a gate nobody set.
  if (looksLikePlayerChat(text)) return null;
  const url = /https?:\/\/[^\s]+/.exec(text);
  if (!url) return null;
  // Deliberately excludes the URL itself from token matching, or the scheme would match.
  const withoutUrl = text.replace(url[0], ' ');
  const code = /\b[A-Z0-9]{4,8}\b/.exec(withoutUrl);
  if (code) {
    return { url: url[0], code: code[0] };
  }

  /**
   * 6b6t puts the code INSIDE the URL, with nothing beside it:
   *
   *   Please verify at https://verify.enderdash.com/c/EXAMPLE1
   *
   * Stripping the URL before looking for a token — which is right, or the scheme matches — therefore
   * threw away the only copy of the code, and this returned null on the real gate. Captured live
   * 2026-08-10.
   *
   * The `verify` guard is doing real work and is not decoration. Without it the fallback matches any
   * message carrying a link with a path segment, and the server MOTD and player chat are both full of
   * those — `https://discord.gg/QTKePGWvnt` would read as a verification code and park the bot for
   * ten minutes on a gate that does not exist.
   */
  if (!/verif/i.test(text)) return null;
  const inPath = /\/([A-Za-z0-9]{4,12})\/?$/.exec(url[0]);
  return inPath?.[1] ? { url: url[0], code: inPath[1] } : null;
}

/* ------------------------------------------------------------------------------------------------
 * The classifier.
 * ---------------------------------------------------------------------------------------------- */

const HOLDING_GAMEMODES = new Set(['adventure', 'spectator']);

/**
 * Three stages, deliberately non-overlapping, because the ambiguity that killed an earlier draft of
 * this design was leaving it unstated whether the strict world conjunction short-circuits or the
 * lobby heuristics veto. It is BOTH, in a fixed order, and never the same signal in two stages:
 *
 *   Stage 1  vetoes      — first match wins; each means "definitely not usable yet".
 *   Stage 2  world gate  — NECESSARY, NOT SUFFICIENT. All five must hold.
 *   Stage 3  indicators  — independent lobby tells. Any of them vetoes 'world' down to 'unknown'.
 */
export function classify(s: JoinSnapshot): Assessment {
  // --- Stage 1: vetoes, in order. -----------------------------------------------------------
  if (s.authGate) {
    return {
      verdict: 'auth-gate',
      confidence: 'high',
      reason: 'a system message offered a URL and a short code — this account needs a one-time approval',
      indicators: [],
    };
  }

  const counter = liveCounter(s.counters, s.nowMs);
  if (counter) {
    return {
      verdict: 'queue',
      confidence: 'high',
      reason: `a live numeric counter is running (${counterTrend(counter)}) — you outwait a queue, you do not escape it`,
      indicators: [],
    };
  }

  // Ordered BEFORE the gamemode test on purpose: a chunkless creative limbo must read as limbo,
  // not as a lobby, or the ladder would start taking physical actions in a world with no physics.
  if (!s.hasPosition) {
    return { verdict: 'limbo', confidence: 'high', reason: 'no player position yet', indicators: [] };
  }
  if (!s.chunkUnderFeet) {
    return {
      verdict: 'limbo',
      confidence: 'high',
      reason: 'no chunk under the bot — physics is not running, so nothing here can be trusted',
      indicators: [],
    };
  }

  // --- Stage 2: the world gate. Necessary, not sufficient. ----------------------------------
  const gateFailures: string[] = [];
  if (!s.physicsTicked) gateFailures.push('no physics tick observed');
  if (s.unpromptedWindowTitle !== null) gateFailures.push('the server opened a window unprompted');
  if (s.gameMode && HOLDING_GAMEMODES.has(s.gameMode)) gateFailures.push(`gamemode is ${s.gameMode}`);
  /**
   * A single declared dimension means a lobby.
   *
   * This is the most dependable signal in the gate, and it exists because the gamemode tell is not
   * dependable: one capture found 6b6t's lobby in SURVIVAL, the next found it in ADVENTURE. Had the
   * second been survival too, every other gate signal would have passed inside the lobby.
   *
   * A real Minecraft world serves overworld, nether and end. Null means the login packet was never
   * seen, which is no evidence either way and must not fail the gate.
   *
   * ASSUMPTION, stated so it can be found: a legitimate server that disables the nether and the end
   * would trip this. That is not 6b6t, and the cost of being wrong in this direction is a bot that
   * waits instead of a bot that builds a stash inside a hub.
   */
  if (s.dimensionCount === 1) {
    gateFailures.push('the server declared only one dimension — a world serves overworld, nether and end');
  }

  // --- Stage 3: independent lobby indicators. -----------------------------------------------
  const indicators: string[] = [];
  if (s.selectorShape) indicators.push('a single custom-named non-block item in the hotbar (selector shape)');
  if (s.namedEntityCount > 0 && !s.playerChatSeen) {
    indicators.push(`${s.namedEntityCount} custom-named entit${s.namedEntityCount === 1 ? 'y' : 'ies'} and no player chat`);
  }

  if (gateFailures.length === 0) {
    /**
     * THE GATE ALONE IS NOT ENOUGH, and this is the single most important thing the live capture
     * taught us. 6b6t's lobby is SURVIVAL gamemode, sends real chunks, and runs physics — so every
     * gate signal passes *inside the lobby*. An earlier draft of this design called that case
     * "structurally prevented"; the capture shows it is the normal case, not an edge case.
     *
     * So arrival must be positively announced. The server does announce it, on transfer, with a
     * system message — that marker is now the discriminator rather than corroboration.
     */
    /**
     * A FULL DIMENSION SET OUTRANKS THE HOTBAR TELLS.
     *
     * The lobby declares ONE dimension and the world declares three — both shapes appear verbatim in
     * this fleet's logs, and the gate above already refuses a single-dimension server. So if the gate
     * held AND the login packet named all three, the server itself has said this is a real world.
     * Nothing about the player's inventory can unsay that.
     *
     * This matters because the strongest Stage 3 tell — one custom-named non-block item in the hotbar
     * — is exactly what a WORKER BOT looks like once it has spent its blocks. bot_2 ran out
     * of quartz and was then locked out of the world for 24 consecutive passes while standing in it,
     * plainly visible to the operator, because an empty hotbar reads as a lobby item selector. The
     * same trap took bot_1 earlier and had to be cleared by hand.
     *
     * A single declared dimension still vetoes, and an unknown dimension count (no login packet seen)
     * still vetoes — this only trusts a positive, three-dimension declaration.
     */
    if (indicators.length > 0 && s.dimensionCount === 3) {
      return {
        verdict: 'world',
        confidence: 'high',
        reason:
          'the server declared all three dimensions, so this is a real world — ' +
          `ignoring lobby tells that a spent inventory also produces (${indicators.join('; ')})`,
        indicators: [],
      };
    }
    if (indicators.length > 0) {
      return {
        verdict: 'unknown',
        confidence: 'assumed',
        reason: 'the world gate held but independent lobby tells fired — refusing to call it either way',
        indicators,
      };
    }
    if (s.arrivalMarkerSeen) {
      return {
        verdict: 'world',
        confidence: 'high',
        reason: 'the server announced arrival in the world',
        indicators: [],
      };
    }
    if (s.transfers > 0) {
      // Moved between sub-servers but never announced. Better than nothing, and explicitly weaker.
      return {
        verdict: 'world',
        confidence: 'assumed',
        reason: `transferred ${s.transfers} time(s) but no arrival announcement — inferred, not proven`,
        indicators: [],
      };
    }
    return {
      verdict: 'unknown',
      confidence: 'assumed',
      reason:
        'everything looks like a playable world, but the server has not announced arrival and we ' +
        'have not transferred — 6b6t\'s lobby looks exactly like this, so this is not yet the world',
      indicators: [],
    };
  }

  /**
   * The gate failed. Decide lobby vs unknown on whether anything positively says "lobby".
   *
   * A single declared dimension counts as positive, and is in fact the strongest member of this
   * set — it comes from the login packet rather than from mutable presentation. The distinction
   * matters beyond naming: five escape rungs (gui, item, entity, and the two command rungs) require
   * a verdict of `lobby` specifically, so a bot that only reached `unknown` could walk but could not
   * click a menu.
   */
  const positive =
    indicators.length > 0 ||
    s.unpromptedWindowTitle !== null ||
    (s.gameMode ? HOLDING_GAMEMODES.has(s.gameMode) : false) ||
    s.dimensionCount === 1;
  if (positive) {
    return {
      verdict: 'lobby',
      confidence: 'high',
      reason: `not a usable world (${gateFailures.join('; ')})`,
      indicators,
    };
  }
  return {
    verdict: 'unknown',
    confidence: 'assumed',
    reason: `world gate failed (${gateFailures.join('; ')}) but nothing positively indicates a lobby`,
    indicators,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Transient disconnects.
 * ---------------------------------------------------------------------------------------------- */

/**
 * Kick reasons that mean "not now" rather than "not ever", captured verbatim from 6b6t on
 * 2026-08-10 while bootstrapping accounts back to back:
 *
 *   A user with this username is already online!
 *   You are logging in too fast, try again later.
 *
 * Both are pure timing. The first appears when a previous session has not yet been dropped
 * server-side — reconnecting a second after a disconnect reliably hits it — and the second is a
 * login rate limit that a fleet walking through seven accounts will hit by construction. Treating
 * either as fatal turns an unattended run into a run that stops on its own success, which is what
 * happened: two accounts failed on the ANCHOR's login and never got as far as being attempted.
 *
 * Deliberately narrow. "Banned", "whitelist" and "server full" are NOT here — retrying those is
 * either pointless or rude, and a bot that hammers a server it has been told to leave is how a
 * fleet loses its accounts.
 */
const TRANSIENT_KICK_MARKERS = [
  'already online',
  'logging in too fast',
  'try again later',
  'please wait',
];

export function isTransientKick(reason: string): boolean {
  const lower = reason.toLowerCase();
  return TRANSIENT_KICK_MARKERS.some((marker) => lower.includes(marker));
}

/* ------------------------------------------------------------------------------------------------
 * Config parsing and command safety.
 * ---------------------------------------------------------------------------------------------- */

export function parseEscapeMode(raw: string): EscapeMode {
  const value = raw.trim().toLowerCase();
  if (value === 'off' || value === 'observe' || value === 'auto') {
    return value;
  }
  // Throws rather than falling back, so a typo fails at startup instead of silently disabling the
  // escape and leaving someone to debug a bot that mysteriously never leaves the lobby.
  throw new Error(`LOBBY_ESCAPE must be one of off|observe|auto, got "${raw}"`);
}

export function parseAllowlist(raw: string): string[] {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((s) => (s.startsWith('/') ? s : `/${s}`));
}

/**
 * Commands that must never be sent, whatever the server declares and whatever an operator pastes.
 * An anarchy lobby is an adversarial input channel: harvested command literals are UNTRUSTED text.
 * `/login` and `/register` are here because sending them blind risks setting a password to garbage;
 * the pay/trade/give family because they move real property; kill/suicide because they are
 * irreversible; and op/ban/kick because a hit would be someone else's account, not ours.
 */
const BLOCKED_COMMANDS = new Set([
  'login', 'register', 'changepassword', 'unregister',
  'msg', 'w', 'tell', 'whisper', 'r', 'reply',
  'pay', 'trade', 'give', 'drop', 'discard', 'sell', 'buy',
  'kill', 'suicide', 'ban', 'kick', 'op', 'deop', 'stop', 'restart',
  'tpa', 'tpahere', 'home', 'sethome', 'delhome', 'warp', 'setwarp',
]);

/** Reject anything that is a usage template rather than a runnable literal, or that is blocklisted. */
export function isCommandPermissible(literal: string): boolean {
  if (!literal.startsWith('/')) return false;
  if (/[<>[\]{}|]/.test(literal)) return false; // "/server <name>" is documentation, not a command
  if (/\s/.test(literal.trim().slice(1))) return false; // single-token literals only
  const name = literal.slice(1).toLowerCase();
  if (name.length === 0 || name.length > 24) return false;
  return !BLOCKED_COMMANDS.has(name);
}
