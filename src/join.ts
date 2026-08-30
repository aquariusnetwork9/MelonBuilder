import { readFileSync, writeFileSync } from 'node:fs';

import type { Bot } from 'mineflayer';

import { clearGate, recordGate } from './fleet/authgate.js';
import { yawLookingAt, type Horizontal } from './geometry.js';
import type { Logger } from './logger.js';
import { scrub } from './logger.js';
import {
  classify,
  looksLikeArrival,
  counterTrend,
  ingestCounter,
  isCommandPermissible,
  liveCounter,
  looksLikeAuthGate,
  type Assessment,
  type AuthGate,
  type CounterTemplate,
  type EscapeMode,
  type JoinSnapshot,
  type OfferedCommand,
  type RungId,
  type Verdict,
} from './worldstate.js';

/* ------------------------------------------------------------------------------------------------
 * Errors. Each maps to a distinct exit code so an unattended run says WHY it stopped rather than
 * bottoming out in a misleading downstream message like "no serviceable elytra".
 * ---------------------------------------------------------------------------------------------- */

export class JoinError extends Error {
  constructor(message: string, readonly verdict: Verdict) {
    super(message);
    this.name = new.target.name;
  }
}
export class JoinTimeoutError extends JoinError {}
export class ConnectionLostError extends JoinError {}
export class AuthGateError extends JoinError {}
export class LobbyEscapeUnknownError extends JoinError {}

export interface JoinOptions {
  readonly escapeMode: EscapeMode;
  /** Heading for the walk-out rung. West on 6b6t, per the capture. */
  readonly walkDirection: Horizontal | 'forward';
  readonly walkMs: number;
  readonly skipCommand: string | undefined;
  readonly commandAllowlist: readonly string[];
  readonly menuLabel: string | undefined;
  readonly npcName: string | undefined;
  readonly budgetMs: number;
}

export interface JoinOutcome {
  readonly verdict: Verdict;
  readonly confidence: 'high' | 'assumed';
  readonly escapeUsed: RungId | 'none';
  readonly transfers: number;
  readonly reason: string;
}

/** Wall-clock sleep. NEVER bot.waitForTicks — see the note on the tap below. */
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------------------------------------
 * The tap.
 *
 * Installed immediately after createBot and BEFORE any await. That timing is load-bearing, not
 * tidiness: MelonBank's session.ts records from observed traffic that 6b6t sends its welcome banner
 * DURING LOGIN, before the world spawn. Anything that starts listening after the first spawn cannot
 * see it, and cannot see whatever a lobby says on arrival either — which is the moment a lobby is
 * most likely to tell you what it wants.
 *
 * NOTHING in this file calls bot.waitForTicks. tickPhysics (physics.js:78-79) early-returns when
 * there is no position or `bot.blockAt(position) == null`, so no physicsTick is emitted, and
 * waitForTicks REJECTS after ticks*50+5000ms. In a chunkless lobby — precisely the situation this
 * code exists to handle — every tick-based wait throws.
 * ---------------------------------------------------------------------------------------------- */

export interface JoinTap {
  snapshot(): JoinSnapshot;
  /** Fingerprint from the raw login/respawn packets. Logged for diagnosis; never a classification rule. */
  fingerprint(): Record<string, unknown>;
  offers(): OfferedCommand[];
  transfers(): number;
  recentLines(): string[];
  dispose(): void;
}

interface RawLoginPacket {
  worldName?: string;
  worldNames?: string[];
  worldType?: string;
  isFlat?: boolean;
  isDebug?: boolean;
  maxPlayers?: number;
  gameMode?: number;
}

export function installJoinTap(bot: Bot, log: Logger): JoinTap {
  let counters: CounterTemplate[] = [];
  let authGate: AuthGate | null = null;
  let arrivalMarkerSeen = false;
  let playerChatSeen = false;
  let physicsTicked = false;
  let unpromptedWindowTitle: string | null = null;
  let loginPackets = 0;
  let respawnPackets = 0;
  let fingerprintData: Record<string, unknown> = {};
  const lines: string[] = [];
  const offered = new Map<string, OfferedCommand>();

  const client = bot._client as unknown as {
    on(event: string, handler: (packet: unknown) => void): void;
    off(event: string, handler: (packet: unknown) => void): void;
  };

  const captureLogin = (packet: unknown): void => {
    loginPackets += 1;
    const p = packet as RawLoginPacket;
    // Verified present on the 1.20.1 pin: mineflayer's game.js takes `worldType ?? dimension` and
    // DISCARDS the level name, so this is information the bot otherwise throws away.
    //
    // `worldNames` is now a RULE, not just evidence — both sides were captured on 2026-08-10, the
    // lobby declaring one dimension and the world declaring three. See JoinSnapshot.dimensionCount.
    // The rest stays evidence: recorded for diagnosis, never acted on.
    fingerprintData = {
      worldName: p.worldName ?? null,
      worldNames: p.worldNames ?? null,
      worldType: p.worldType ?? null,
      isFlat: p.isFlat ?? null,
      isDebug: p.isDebug ?? null,
      maxPlayers: p.maxPlayers ?? null,
    };
  };
  const captureRespawn = (): void => {
    respawnPackets += 1;
  };

  const onPhysics = (): void => {
    physicsTicked = true;
  };

  const onWindowOpen = (window: { title?: unknown }): void => {
    if (unpromptedWindowTitle === null) {
      unpromptedWindowTitle = readLabel(window.title) ?? '(untitled)';
    }
  };

  /**
   * Harvest command literals from clickable chat components, and ONLY from system messages.
   * `sender === null` is emitted exactly for systemChat (chat.js:140) while player chat carries
   * data.sender (chat.js:130), so this filter is mechanical rather than textual. It matters: an
   * anarchy lobby is an adversarial channel, and a troll typing a clickable "/kill" must never end
   * up in the candidate set.
   */
  const harvestClickEvents = (msg: unknown): void => {
    const node = msg as { clickEvent?: { action?: string; value?: string }; extra?: unknown[] };
    const click = node?.clickEvent;
    if (click?.action === 'run_command' && typeof click.value === 'string') {
      const literal = click.value.trim().split(/\s+/)[0] ?? '';
      if (isCommandPermissible(literal)) {
        offered.set(literal, { literal, source: 'click_event' });
      }
    }
    for (const child of node?.extra ?? []) {
      harvestClickEvents(child);
    }
  };

  const onMessage = (msg: { toString(): string }, position: string, sender: string | null): void => {
    const text = msg.toString();
    if (sender !== null) {
      playerChatSeen = true;
      return; // Player chat is untrusted input. Never harvested, never templated.
    }

    const safe = scrub(text);
    lines.push(`[${position}] ${safe}`);
    if (lines.length > 60) lines.shift();

    if (!arrivalMarkerSeen && looksLikeArrival(text)) {
      arrivalMarkerSeen = true;
      log.info('server announced arrival in the world');
    }
    if (!authGate) {
      authGate = looksLikeAuthGate(text);
      if (authGate) {
        log.warn('this account appears to need a one-time approval before it can join');
      }
    }
    counters = ingestCounter(counters, text, Date.now());
    harvestClickEvents(msg);
  };

  const onDeclareCommands = (packet: unknown): void => {
    const p = packet as { nodes?: { flags?: { command_node_type?: number | string }; extraNodeData?: { name?: string } }[] };
    for (const node of p.nodes ?? []) {
      const type = node.flags?.command_node_type;
      const isLiteral = type === 1 || type === 'literal';
      const name = node.extraNodeData?.name;
      if (isLiteral && typeof name === 'string') {
        const literal = `/${name}`;
        if (isCommandPermissible(literal) && !offered.has(literal)) {
          offered.set(literal, { literal, source: 'declare_commands' });
        }
      }
    }
  };

  client.on('login', captureLogin);
  client.on('respawn', captureRespawn);
  client.on('declare_commands', onDeclareCommands);
  bot.on('physicsTick', onPhysics);
  bot.on('windowOpen', onWindowOpen as never);
  bot.on('message', onMessage as never);

  return {
    snapshot(): JoinSnapshot {
      const position = bot.entity?.position;
      const hasPosition = Boolean(position) && Number.isFinite(position?.x);
      let chunkUnderFeet = false;
      if (hasPosition && position) {
        try {
          chunkUnderFeet = bot.blockAt(position) != null;
        } catch {
          chunkUnderFeet = false;
        }
      }
      return {
        nowMs: Date.now(),
        hasPosition,
        chunkUnderFeet,
        physicsTicked,
        gameMode: bot.game?.gameMode ?? null,
        unpromptedWindowTitle,
        selectorShape: hasSelectorShape(bot),
        namedEntityCount: namedEntities(bot).length,
        playerChatSeen,
        counters,
        authGate,
        arrivalMarkerSeen,
        transfers: Math.max(0, loginPackets - 1) + respawnPackets,
        // Null when no login packet has been seen yet — absence of evidence, not evidence of a lobby.
        dimensionCount: Array.isArray(fingerprintData['worldNames'])
          ? (fingerprintData['worldNames'] as string[]).length
          : null,
      };
    },
    fingerprint: () => ({ ...fingerprintData, loginPackets, respawnPackets }),
    offers: () => [...offered.values()],
    transfers: () => Math.max(0, loginPackets - 1) + respawnPackets,
    recentLines: () => [...lines],
    dispose(): void {
      client.off('login', captureLogin);
      client.off('respawn', captureRespawn);
      client.off('declare_commands', onDeclareCommands);
      bot.off('physicsTick', onPhysics);
      bot.off('windowOpen', onWindowOpen as never);
      bot.off('message', onMessage as never);
    },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Shared inspection helpers. Exported for the offline tests.
 * ---------------------------------------------------------------------------------------------- */

/**
 * Read a label that may be a 1.20.1 NBT JSON string or a modern component object. ViaVersion sits
 * between us and the server and we do not know exactly what it emits when down-translating a modern
 * custom_name, so this goes through the reader that handles both and callers match by case-insensitive
 * SUBSTRING — never equality.
 */
export function readLabel(raw: unknown): string | null {
  if (raw == null) return null;
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      return flattenComponent(parsed);
    } catch {
      return raw;
    }
  }
  return flattenComponent(raw);
}

function flattenComponent(node: unknown): string | null {
  if (node == null) return null;
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) {
    return node.map(flattenComponent).filter(Boolean).join('') || null;
  }
  if (typeof node === 'object') {
    const n = node as { text?: string; extra?: unknown[]; translate?: string };
    const parts = [n.text ?? '', ...(n.extra ?? []).map((e) => flattenComponent(e) ?? '')];
    const joined = parts.join('');
    return joined || n.translate || null;
  }
  return null;
}

interface NamedItem {
  slot: number;
  label: string;
  name: string;
}

/** Hotbar slots in a player inventory window. */
const HOTBAR_START = 36;
const HOTBAR_END = 44;

export function namedHotbarItems(bot: Bot): NamedItem[] {
  const out: NamedItem[] = [];
  for (let slot = HOTBAR_START; slot <= HOTBAR_END; slot += 1) {
    const item = bot.inventory?.slots?.[slot] as { customName?: unknown; name?: string } | null | undefined;
    if (!item) continue;
    const label = readLabel(item.customName);
    if (label) out.push({ slot, label, name: item.name ?? 'unknown' });
  }
  return out;
}

/**
 * "Selector shape" — exactly one custom-named hotbar item that is NOT a placeable block.
 *
 * Presence of items is NOT the signal; shape is. The old readiness test treated a non-empty
 * inventory as proof of a world, which a single lobby compass satisfies. The block-vs-item split is
 * defence in depth for this particular bot, which legitimately carries named shulker boxes: a
 * shulker is in blocksByName, a compass is not.
 */
export function hasSelectorShape(bot: Bot): boolean {
  const named = namedHotbarItems(bot);
  if (named.length !== 1) return false;
  const blocks = bot.registry?.blocksByName as Record<string, unknown> | undefined;
  if (!blocks) return true;
  return !(named[0]!.name in blocks);
}

export function namedEntities(bot: Bot, maxDistance = 6): { id: number; label: string }[] {
  const out: { id: number; label: string }[] = [];
  const self = bot.entity;
  for (const entity of Object.values(bot.entities ?? {})) {
    if (!entity || entity.id === self?.id) continue;
    // getCustomName() reads metadata[2] — the ACTUAL label. entity.displayName is the registry TYPE
    // name ("Villager", entities.js:164) and can never surface an NPC's real name.
    const custom = (entity as { getCustomName?: () => { toString(): string } | null }).getCustomName?.();
    const label = custom ? custom.toString() : null;
    if (!label) continue;
    if (self?.position && entity.position && self.position.distanceTo(entity.position) > maxDistance) continue;
    out.push({ id: entity.id, label });
  }
  return out;
}

/* ------------------------------------------------------------------------------------------------
 * First spawn, bounded.
 * ---------------------------------------------------------------------------------------------- */

/**
 * A THREE-way race, replacing a promise that raced only 'spawn' against 'error'. bot.quit() — including
 * the stale-connection watchdog's own quit — emits 'end', not 'error', so the old version could never
 * settle once the watchdog fired: the bot was gone and connect() waited for it forever.
 */
export async function awaitFirstSpawn(bot: Bot, timeoutMs: number, username?: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let timer: NodeJS.Timeout | null = null;
    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      bot.off('spawn', onSpawn);
      bot.off('end', onEnd as never);
      bot.off('kicked', onKicked as never);
      bot.off('error', onError);
    };
    const onSpawn = (): void => { cleanup(); resolve(); };
    const onEnd = (reason: string): void =>
      { cleanup(); reject(new ConnectionLostError(`disconnected before spawn (${reason})`, 'unknown')); };

    /**
     * THE VERIFICATION GATE ARRIVES HERE, NOT IN CHAT.
     *
     * Everything else this project built for the gate — looksLikeAuthGate on the message tap,
     * recordGate, the panel's banner, the ten-minute hold — hangs off `bot.on('message')` during a
     * live session, and none of it had ever executed. 6b6t sends the gate as a KICK REASON before
     * the world spawn and closes the connection:
     *
     *   You have been detected as using a VPN/Proxy/Unregistered.
     *   Please verify at https://verify.enderdash.com/c/XXXXXX
     *
     * So the account died with a generic "kicked before spawn", the panel showed nothing, and the
     * code was only visible to whoever happened to be reading stdout. The reason is a chat component
     * rather than a string, hence flattening it first.
     */
    const onKicked = (reason: unknown): void => {
      cleanup();
      const text = readLabel(reason) ?? String(reason);
      const gate = looksLikeAuthGate(text);
      if (gate) {
        /**
         * The CONFIGURED name, not bot.username.
         *
         * This gate arrives before login completes, so mineflayer has not populated bot.username
         * yet — the first live capture reported "unknown must be verified" and filed the gate under
         * "unknown" on the panel, which is useless precisely when a human is trying to work out
         * which account to go and verify. The name we dialled with is known the whole time.
         */
        const account = username ?? bot.username ?? 'unknown';
        try {
          recordGate({
            username: account,
            code: gate.code,
            url: gate.url,
            seenAt: Date.now(),
            expiresAt: Date.now() + 30 * 60_000,
          });
        } catch {
          /* publishing is a convenience; never let it mask the real failure */
        }
        reject(
          new AuthGateError(
            `${account} must be verified before it can join — open ${gate.url} (code ${gate.code}) ` +
              'FROM THE SAME IP the account connects through, then run this again',
            'auth-gate',
          ),
        );
        return;
      }
      reject(new ConnectionLostError(`kicked before spawn (${scrub(text)})`, 'unknown'));
    };
    const onError = (error: Error): void => { cleanup(); reject(error); };

    timer = setTimeout(() => {
      cleanup();
      reject(new JoinTimeoutError(
        `no spawn within ${Math.round(timeoutMs / 1000)}s — the server accepted the login but never ` +
        'sent a health packet, which usually means a limbo or configuration-phase hold',
        'limbo',
      ));
    }, timeoutMs);

    bot.once('spawn', onSpawn);
    bot.once('end', onEnd as never);
    bot.once('kicked', onKicked as never);
    bot.once('error', onError);
  });
}

/* ------------------------------------------------------------------------------------------------
 * The ledger.
 *
 * Deliberately anaemic: it can DISABLE a rung that has failed twice, and nothing else. It can never
 * influence a verdict. That keeps classification reproducible — same inputs, same verdict, always —
 * which is the property you actually need when debugging why a bot decided it was in a world.
 * ---------------------------------------------------------------------------------------------- */

export interface LadderStore {
  failures(rung: RungId): number;
  recordFailure(rung: RungId): void;
  recordSuccess(rung: RungId): void;
}

export const nullLadderStore: LadderStore = {
  failures: () => 0,
  recordFailure: () => {},
  recordSuccess: () => {},
};

const LEDGER_PATH = './.join-ledger.json';
const DISABLE_AFTER_FAILURES = 2;

export function fileLadderStore(key: string, log: Logger): LadderStore {
  interface Entry { failures: Record<string, number>; lastGood?: string }
  interface File { schemaVersion: number; entries: Record<string, Entry> }

  let data: File = { schemaVersion: 1, entries: {} };
  try {
    const parsed = JSON.parse(readFileSync(LEDGER_PATH, 'utf8')) as File;
    if (parsed?.schemaVersion === 1 && parsed.entries) data = parsed;
  } catch {
    // Absent or corrupt degrades to "no history" — never throws. A ledger is an optimisation, and
    // failing a join because a cache file is malformed would be absurd.
  }
  const entry = (data.entries[key] ??= { failures: {} });

  const persist = (): void => {
    try {
      writeFileSync(LEDGER_PATH, JSON.stringify(data, null, 2));
    } catch (error) {
      log.debug(`could not write the join ledger: ${String(error)}`);
    }
  };

  return {
    failures: (rung) => entry.failures[rung] ?? 0,
    recordFailure: (rung) => { entry.failures[rung] = (entry.failures[rung] ?? 0) + 1; persist(); },
    recordSuccess: (rung) => { entry.failures[rung] = 0; entry.lastGood = rung; persist(); },
  };
}

/* ------------------------------------------------------------------------------------------------
 * The ladder.
 * ---------------------------------------------------------------------------------------------- */

interface RungContext {
  readonly bot: Bot;
  readonly cfg: JoinOptions;
  readonly tap: JoinTap;
  readonly log: Logger;
  commandsSent: number;
}

interface RungSpec {
  readonly id: RungId;
  /** How many times this rung may run per join. Default 1. */
  readonly maxAttempts?: number;
  /** 'lobby' means the rung only runs on a confident lobby; 'any' runs on any non-world verdict. */
  readonly minVerdict: 'any' | 'lobby';
  readonly modes: readonly EscapeMode[];
  /** Returns a SKIP REASON string, or null when eligible. A skip is always logged, never silent. */
  precondition(s: JoinSnapshot, ctx: RungContext): string | null;
  run(ctx: RungContext, s: JoinSnapshot): Promise<void>;
}

const MAX_COMMANDS_PER_SESSION = 1;

const LADDER: readonly RungSpec[] = [
  {
    /**
     * FIRST, because the capture confirmed this is 6b6t's actual mechanism. It used to sit behind a
     * 20s wait and a discovery probe, which cost half a minute on every join of every bot for no
     * reason — that ordering was correct only while the mechanism was unknown.
     *
     * Retried, because a walk can fail in ways a resend cannot: catching on lobby geometry, or
     * spawning at a different heading. Three attempts is ~30s worst case.
     */
    id: 'walk-out',
    maxAttempts: 3,
    minVerdict: 'any',
    modes: ['auto'],
    precondition(s) {
      if (!s.chunkUnderFeet) return 'no chunk under the bot — walking does nothing without physics';
      return null;
    },
    async run(ctx) {
      // 'forward' keeps whatever heading the server spawned us with — the lobby portal is straight
      // ahead of the spawn point, so re-aiming at a compass direction walks past it.
      const keepHeading = ctx.cfg.walkDirection === 'forward';
      ctx.log.info(`walking ${ctx.cfg.walkDirection} for ${Math.round(ctx.cfg.walkMs / 1000)}s to leave the lobby`);
      try {
        // NEVER pass force:true — see the note on the banned third argument below.
        if (!keepHeading) await ctx.bot.look(yawLookingAt(ctx.cfg.walkDirection), 0);
        ctx.bot.setControlState('forward', true);
        // Poll rather than sleeping the whole leg: the transfer usually lands mid-walk, and there is
        // no reason to keep walking into whatever is on the far side once it has.
        const until = Date.now() + ctx.cfg.walkMs;
        const before = ctx.tap.transfers();
        while (Date.now() < until) {
          await sleep(250);
          if (ctx.tap.transfers() > before) {
            ctx.log.info('transferred mid-walk');
            break;
          }
        }
      } finally {
        ctx.bot.setControlState('forward', false);
        ctx.bot.clearControlStates();
      }
      // The transfer lands ~1s after the trigger; give it a beat before re-assessing.
      await sleep(5_000);
    },
  },
  {
    id: 'discover',
    minVerdict: 'any',
    modes: ['observe', 'auto'],
    precondition: () => null,
    async run(ctx) {
      // Sends at most one invisible packet and no chat. Its entire output is the candidate set,
      // which turns "we don't know the mechanism" into a one-line config change after ONE connection.
      try {
        const matches = await (ctx.bot as unknown as {
          tabComplete(text: string, assumeCommand: boolean, sendBlockInSight: boolean): Promise<unknown[]>;
        }).tabComplete('/', true, false);
        //                                    ^^^^^ sendBlockInSight MUST be false: the default is
        // true, which calls bot.blockAtCursor() and ships a block POSITION to the server
        // (chat.js:169-177). That is an outbound coordinate leak.
        for (const m of matches ?? []) {
          const text = typeof m === 'string' ? m : (m as { match?: string }).match;
          if (typeof text !== 'string') continue;
          const literal = text.startsWith('/') ? text : `/${text}`;
          if (isCommandPermissible(literal)) {
            ctx.log.debug(`server tab-completes ${literal}`);
          }
        }
      } catch (error) {
        // tabComplete rejects after 5s if the server never replies. That is information, not failure.
        ctx.log.debug(`tab-complete did not answer: ${String(error)}`);
      }

      const offers = ctx.tap.offers();
      if (offers.length === 0) {
        ctx.log.info('the server declared no usable command literals');
        return;
      }
      ctx.log.info(`server offers ${offers.length} command(s): ${offers.map((o) => `${o.literal} (${o.source})`).join(', ')}`);
    },
  },
  {
    /**
     * WAIT. Demoted below walk-out now that the mechanism is known: the capture shows a real player
     * had to walk, so nothing suggests 6b6t's lobby transfers you on its own. Kept because it is the
     * only zero-action rung available in `observe` mode, and because it is the correct response to a
     * queue — which this ladder may still meet on a busy day.
     */
    id: 'wait',
    minVerdict: 'any',
    modes: ['observe', 'auto'],
    precondition: () => null,
    async run(ctx) {
      ctx.log.info('waiting — a holding area may transfer us without being asked');
      await sleep(20_000);
    },
  },
  {
    id: 'cmd-operator',
    minVerdict: 'any',
    modes: ['auto'],
    precondition(_s, ctx) {
      if (!ctx.cfg.skipCommand) return 'LOBBY_SKIP_COMMAND is not set';
      if (ctx.commandsSent >= MAX_COMMANDS_PER_SESSION) return 'the per-session command budget is spent';
      if (!isCommandPermissible(ctx.cfg.skipCommand)) return `"${ctx.cfg.skipCommand}" is not a permissible command literal`;
      return null;
    },
    async run(ctx) {
      const literal = ctx.cfg.skipCommand!;
      // Logged verbatim BEFORE sending, so there is a permanent record of what was said to a real
      // anarchy server on a real account.
      ctx.log.info(`sending operator-supplied command: ${literal}`);
      ctx.commandsSent += 1;
      ctx.bot.chat(literal);
      await sleep(8_000);
    },
  },
  {
    id: 'gui',
    minVerdict: 'lobby',
    modes: ['auto'],
    precondition(s, ctx) {
      if (s.unpromptedWindowTitle === null) return 'no window is open';
      if (!ctx.bot.currentWindow) return 'the window has already closed';
      return null;
    },
    async run(ctx) {
      const window = ctx.bot.currentWindow!;
      const items = (window as unknown as { containerItems(): { slot: number; name: string; customName?: unknown }[] })
        .containerItems();

      // Log every label with its slot FIRST, always, even when the click succeeds. This is the recon
      // payoff — it is how an operator learns what to put in LOBBY_MENU_LABEL.
      const labelled = items.map((i) => ({ slot: i.slot, name: i.name, label: readLabel(i.customName) }));
      ctx.log.info(`menu has ${labelled.length} icon(s):`);
      for (const l of labelled) {
        ctx.log.info(`  slot ${l.slot}: ${l.name}${l.label ? ` — "${scrub(l.label)}"` : ''}`);
      }

      const wanted = ctx.cfg.menuLabel?.toLowerCase();
      const candidates = wanted
        ? labelled.filter((l) => l.label?.toLowerCase().includes(wanted))
        : labelled.filter((l) => l.label !== null);

      if (candidates.length !== 1) {
        // Refusing to click is the correct move: clicking the wrong icon in an unknown menu is an
        // action we cannot take back, and we cannot even tell whether the server accepted it.
        ctx.log.warn(`${candidates.length} plausible icons — refusing to guess; set LOBBY_MENU_LABEL to disambiguate`);
        return;
      }

      const target = candidates[0]!;
      ctx.log.info(`clicking slot ${target.slot}`);
      // Exactly ONE click per opened window. window.acceptClick mutates selectedItem locally before
      // the packet goes out (inventory.js:567-597), so a second click in the same window ships a
      // corrupt cursor. Retry means re-opening, never clicking twice.
      await ctx.bot.clickWindow(target.slot, 0, 0);
      // The click's resolution proves NOTHING on this pin: transactionPacketExists is false from
      // 1.17 and waitForWindowUpdate has no branch for container windows, so it resolves whether the
      // server accepted, rejected, or never received it. Success is only ever an external transfer.
      await sleep(8_000);
    },
  },
  {
    id: 'item',
    minVerdict: 'lobby',
    modes: ['auto'],
    precondition(s, ctx) {
      if (!s.selectorShape) return 'no single custom-named non-block item in the hotbar';
      if (namedHotbarItems(ctx.bot).length !== 1) return 'hotbar shape changed';
      return null;
    },
    async run(ctx) {
      const named = namedHotbarItems(ctx.bot)[0]!;
      const item = ctx.bot.inventory.slots[named.slot];
      if (!item) return;
      ctx.log.info(`using hotbar item "${scrub(named.label)}"`);
      await ctx.bot.equip(item, 'hand');
      ctx.bot.activateItem();
      await sleep(6_000);
    },
  },
  {
    id: 'entity',
    minVerdict: 'lobby',
    modes: ['auto'],
    precondition(_s, ctx) {
      const named = namedEntities(ctx.bot).filter((e) =>
        ctx.cfg.npcName ? e.label.toLowerCase().includes(ctx.cfg.npcName.toLowerCase()) : true,
      );
      if (named.length === 0) {
        // NOT "there is no NPC". On the 1.20.1 pin, entities.js drops named_entity_spawn for any
        // UUID not already in bot.uuidToUsername, so a tablist-hidden NPC never enters bot.entities
        // and no filter can find it. Saying "no NPC present" would send someone down a false trail.
        return 'no named entities visible (note: the 1.20.1 named_entity_spawn tablist guard may be hiding them)';
      }
      if (named.length > 1) return `${named.length} named entities — set LOBBY_NPC_NAME to disambiguate`;
      return null;
    },
    async run(ctx) {
      const target = namedEntities(ctx.bot)[0]!;
      const entity = ctx.bot.entities[target.id];
      if (!entity) return;
      ctx.log.info(`interacting with "${scrub(target.label)}"`);
      // activateEntity, never useOn: useOn routes through entities.js:901-919 which omits the `hand`
      // field, and on 1.20.1 hand is required whenever mouse is 0, so useOn is simply broken here.
      await ctx.bot.activateEntity(entity);
      await sleep(6_000);
    },
  },
  {
    id: 'nudge',
    minVerdict: 'lobby',
    modes: ['auto'],
    precondition(s) {
      if (!s.chunkUnderFeet) return 'no chunk under the bot — walking does nothing without physics';
      return null;
    },
    async run(ctx) {
      ctx.log.info('stepping forward briefly to trip any region or pressure-plate trigger');
      try {
        ctx.bot.setControlState('forward', true);
        await sleep(600);
      } finally {
        ctx.bot.setControlState('forward', false);
        ctx.bot.clearControlStates();
      }
      await sleep(4_000);
    },
  },
  {
    id: 'cmd-allowlisted',
    minVerdict: 'lobby',
    modes: ['auto'],
    precondition(_s, ctx) {
      if (ctx.commandsSent >= MAX_COMMANDS_PER_SESSION) return 'the per-session command budget is spent';
      if (ctx.cfg.commandAllowlist.length === 0) {
        const offers = ctx.tap.offers().map((o) => o.literal);
        return offers.length > 0
          ? `server declares ${offers.join(', ')} — none allowlisted, sending nothing`
          : 'LOBBY_COMMAND_ALLOWLIST is empty';
      }
      return null;
    },
    async run(ctx) {
      // BOTH gates required: the server must independently declare the literal (it exists), AND a
      // human must have allowlisted it (someone accepted the consequence). Existence alone is not
      // sanction — plenty of declared commands are harmful.
      const declared = new Set(ctx.tap.offers().map((o) => o.literal.toLowerCase()));
      const allowed = ctx.cfg.commandAllowlist.filter(
        (c) => declared.has(c.toLowerCase()) && isCommandPermissible(c),
      );
      if (allowed.length === 0) {
        ctx.log.info('no allowlisted command is also declared by the server — sending nothing');
        return;
      }
      const literal = allowed[0]!;
      ctx.log.info(`sending allowlisted, server-declared command: ${literal}`);
      ctx.commandsSent += 1;
      ctx.bot.chat(literal);
      await sleep(8_000);
    },
  },
];

/* ------------------------------------------------------------------------------------------------
 * The state machine.
 * ---------------------------------------------------------------------------------------------- */

const ASSESS_MS = 6_000;
const AUTH_GATE_WAIT_MS = 600_000;

/**
 * Bring the bot from "spawned" to "demonstrably in the world", or fail with a diagnosis.
 *
 * No per-account rank configuration anywhere: the bot works out for itself whether it is in a world,
 * a lobby, a queue, limbo, or behind an auth gate. An account that gains a rank next week needs no
 * config change, because nothing here was told what to expect.
 */
export async function ensureInWorld(
  bot: Bot,
  cfg: JoinOptions,
  tap: JoinTap,
  log: Logger,
  ledger: LadderStore = nullLadderStore,
): Promise<JoinOutcome> {
  const deadline = Date.now() + cfg.budgetMs;
  const ctx: RungContext = { bot, cfg, tap, log, commandsSent: 0 };
  let escapeUsed: RungId | 'none' = 'none';
  // Counts, not a set: a rung may declare maxAttempts, because a walk can fail in ways a resend
  // cannot (catching on geometry, a different spawn heading) and deserves another go.
  const attempts = new Map<RungId, number>();

  log.info(`join fingerprint: ${JSON.stringify(tap.fingerprint())}`);

  const assess = async (): Promise<Assessment> => {
    // A passive window that sends nothing. Wall-clock, because physics may not be running.
    const until = Date.now() + ASSESS_MS;
    let latest = classify(tap.snapshot());
    while (Date.now() < until) {
      await sleep(500);
      latest = classify(tap.snapshot());
      if (latest.verdict === 'world') break;
    }
    return latest;
  };

  while (Date.now() < deadline) {
    const assessment = await assess();
    const snapshot = tap.snapshot();

    log.info(`verdict: ${assessment.verdict} (${assessment.confidence}) — ${assessment.reason}`);
    for (const indicator of assessment.indicators) {
      log.info(`  indicator: ${indicator}`);
    }

    if (assessment.verdict === 'world') {
      if (assessment.confidence === 'assumed') {
        log.warn('this is an inference, not proof: a survival lobby with real chunks would look the ' +
          'same. Downstream code should treat an unexpected environment as a lobby, not a bug.');
      }
      if (escapeUsed !== 'none') ledger.recordSuccess(escapeUsed);
      return {
        verdict: 'world',
        confidence: assessment.confidence,
        escapeUsed,
        transfers: tap.transfers(),
        reason: assessment.reason,
      };
    }

    if (assessment.verdict === 'auth-gate') {
      const gate = snapshot.authGate!;
      const username = bot.username ?? 'unknown';
      log.warn('='.repeat(64));
      log.warn('  THIS ACCOUNT NEEDS APPROVAL BEFORE IT CAN JOIN');
      log.warn(`  Visit:  ${gate.url}`);
      log.warn(`  Code:   ${gate.code}`);
      log.warn('='.repeat(64));

      /**
       * Publish it so a human can find it without reading this bot's log.
       *
       * The gate is not once-per-account: the same IP re-triggers verification, sometimes on an
       * ordinary reconnect. With a fleet of seven that means gates appear at unpredictable times on
       * unpredictable accounts, and a code buried in one process's stdout is a code nobody sees
       * until the bot has already given up waiting.
       */
      const gateDeadline = Date.now() + AUTH_GATE_WAIT_MS;
      try {
        recordGate({
          username,
          code: gate.code,
          url: gate.url ?? null,
          seenAt: Date.now(),
          expiresAt: gateDeadline,
        });
      } catch (error) {
        // Publishing is a convenience; failing to publish must not strand a bot that could still be
        // rescued from the log.
        log.warn(`could not publish the auth gate for the panel: ${String(error)}`);
      }

      // An independent, generous deadline — killing an operator who is still opening a browser is a
      // self-inflicted failure, and it is a different kind of wait from a queue.
      try {
        while (Date.now() < gateDeadline) {
          await sleep(5_000);
          if (classify(tap.snapshot()).verdict !== 'auth-gate') break;
        }
      } finally {
        // Cleared whether we got through, timed out, or threw — a stale gate on the panel sends the
        // operator to verify something nobody is waiting on.
        try {
          clearGate(username);
        } catch {
          /* best effort */
        }
      }
      continue;
    }

    if (assessment.verdict === 'queue') {
      const counter = liveCounter(tap.snapshot().counters, Date.now());
      const trend = counter ? counterTrend(counter) : 'unknown';
      log.info(`queued (${trend}) — waiting it out`);
      await sleep(30_000);
      continue;
    }

    if (cfg.escapeMode === 'off') {
      throw new LobbyEscapeUnknownError(
        `not in the world (${assessment.verdict}) and LOBBY_ESCAPE=off`,
        assessment.verdict,
      );
    }

    // Climb one rung.
    const before = tap.transfers();
    let ranSomething = false;
    for (const rung of LADDER) {
      if ((attempts.get(rung.id) ?? 0) >= (rung.maxAttempts ?? 1)) continue;
      if (!rung.modes.includes(cfg.escapeMode)) {
        log.debug(`rung ${rung.id}: not enabled in mode "${cfg.escapeMode}"`);
        continue;
      }
      if (rung.minVerdict === 'lobby' && assessment.verdict !== 'lobby') {
        log.debug(`rung ${rung.id}: needs a confident lobby, verdict is ${assessment.verdict}`);
        continue;
      }
      if (ledger.failures(rung.id) >= DISABLE_AFTER_FAILURES) {
        log.debug(`rung ${rung.id}: disabled after ${DISABLE_AFTER_FAILURES} past failures`);
        continue;
      }
      const skip = rung.precondition(snapshot, ctx);
      if (skip) {
        log.info(`rung ${rung.id}: skipped — ${skip}`);
        continue;
      }

      attempts.set(rung.id, (attempts.get(rung.id) ?? 0) + 1);
      log.info(`rung ${rung.id}: running (attempt ${attempts.get(rung.id)})`);
      ranSomething = true;
      try {
        await rung.run(ctx, snapshot);
        escapeUsed = rung.id;
      } catch (error) {
        log.warn(`rung ${rung.id} errored: ${scrub(String(error))}`);
        ledger.recordFailure(rung.id);
      }
      break;
    }

    if (tap.transfers() > before) {
      // A transition is NOT success. We may have been moved into another holding area, so re-assess
      // from scratch rather than declaring victory.
      log.info(`transferred (${tap.transfers()} total) — re-assessing, because a transition is not arrival`);
      continue;
    }

    if (!ranSomething) {
      break; // Ladder exhausted.
    }
  }

  // EXHAUSTED. Never auto-reconnect: a reconnect loop against an unranked account burns join slots
  // and teaches us nothing. Hand back everything seen, and everything deliberately not sent.
  const finalSnapshot = tap.snapshot();
  const finalAssessment = classify(finalSnapshot);
  log.error('--- could not reach the world ---');
  log.error(`final verdict:   ${finalAssessment.verdict} — ${finalAssessment.reason}`);
  log.error(`escape mode:     ${cfg.escapeMode}`);
  log.error(
    `rungs attempted: ${[...attempts].map(([id, n]) => `${id} x${n}`).join(', ') || 'none'}`,
  );
  log.error(`transfers seen:  ${tap.transfers()}`);
  log.error(`fingerprint:     ${JSON.stringify(tap.fingerprint())}`);
  const offers = tap.offers();
  log.error(`server offers:   ${offers.map((o) => o.literal).join(', ') || 'nothing usable'}`);
  log.error('recent server messages:');
  for (const line of tap.recentLines().slice(-15)) {
    log.error(`  ${line}`);
  }

  if (Date.now() >= deadline) {
    throw new JoinTimeoutError(
      `join budget of ${Math.round(cfg.budgetMs / 1000)}s elapsed while ${finalAssessment.verdict}`,
      finalAssessment.verdict,
    );
  }
  throw new LobbyEscapeUnknownError(
    `every eligible escape was tried and the bot is still ${finalAssessment.verdict}`,
    finalAssessment.verdict,
  );
}
