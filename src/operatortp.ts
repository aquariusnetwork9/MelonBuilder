/**
 * Accepting teleport requests from the operator, and from nobody else.
 *
 * This is a security boundary, not a convenience. The bots stand in a stash whose location is the
 * one thing worth protecting, and `/tpy` hands that location to whoever is asking. So the rule is an
 * allow-list of exactly one name, matched against a sentence only the SERVER produces.
 *
 * THE SPOOF THIS EXISTS TO STOP. On 6b6t a player's chat arrives at the client as a system message
 * with `sender === null` — indistinguishable from a server notice by the delivery path alone. The
 * previous watcher accepted whenever the operator's name appeared anywhere in any system message,
 * which means anybody could have typed "the operator's name" in public chat and had every bot in the fleet
 * fire off a teleport accept. Today that only wastes a command, because an accept without a matching
 * request does nothing. It stops being harmless the moment someone sends a request first and then
 * says the name.
 *
 * Two independent gates, either of which is enough on its own:
 *   1. the line must not look like player chat (`Name » text`, `<Name> text`)
 *   2. it must match the server's request sentence exactly, and the name in it must be the operator
 */
import type { Bot } from 'mineflayer';

import type { Logger } from './logger.js';
import { looksLikePlayerChat } from './worldstate.js';

/**
 * The server's own wording, captured live:
 *
 *   bot_1 wants to teleport to you.
 *   Type /tpy bot_1 to accept or /tpn bot_1 to deny.
 *
 * Anchored at the start so "…and then the operator wants to teleport to you" cannot match, and
 * bounded to Minecraft's legal name shape so it cannot swallow a sentence.
 */
const REQUEST = /^([A-Za-z0-9_]{3,16}) wants to teleport to you\b/;

/**
 * The requesting player named in a teleport request, or null if this is not one.
 * PURE — the offline proof lives in verify-operator.mjs.
 */
export function teleportRequestFrom(line: string): string | null {
  const trimmed = line.trim();
  if (looksLikePlayerChat(trimmed)) return null;
  const match = REQUEST.exec(trimmed);
  return match ? (match[1] as string) : null;
}

/** Is this a genuine request from the one player we accept? Case-insensitive, as names are. */
export function isOperatorRequest(line: string, operator: string): boolean {
  const requester = teleportRequestFrom(line);
  return requester !== null && requester.toLowerCase() === operator.trim().toLowerCase();
}

/**
 * The allowed requester named in this line, or null. The allow-list grew from one name to a set —
 * the operator plus the fleet's own accounts — because bot-to-bot teleports are the rescue path
 * for a bot sealed inside the build (operator's design: a healthy bot repositions on open ground,
 * the stuck one asks to come to it). The gates are unchanged: the server's own sentence, not
 * player chat, exact name match. A stranger typing a fleet name in chat still matches nothing.
 */
export function allowedRequestFrom(line: string, allowed: readonly string[]): string | null {
  const requester = teleportRequestFrom(line);
  if (requester === null) return null;
  const lower = requester.toLowerCase();
  const hit = allowed.find((name) => name.trim().toLowerCase() === lower);
  return hit ? requester : null;
}

/**
 * Watch for teleport requests from any allowed name and accept them, until disposed.
 *
 * `/tpy` has no cooldown on 6b6t, so the rate limit here is not about the command — it is about not
 * answering the same request twice when the server repeats itself, which reads as spam.
 */
export function watchForTeleportRequests(
  bot: Bot,
  allowed: readonly string[],
  log: Logger,
): { dispose(): void } {
  let lastAcceptAt = 0;

  const handler = (message: { toString(): string }): void => {
    const line = message.toString();
    const requester = allowedRequestFrom(line, allowed);
    if (requester === null) return;
    if (Date.now() - lastAcceptAt < 3_000) return;
    lastAcceptAt = Date.now();
    log.info(`${requester} asked to teleport in — accepting`);
    bot.chat(`/tpy ${requester}`);
  };

  bot.on('message', handler as never);
  return { dispose: () => bot.off('message', handler as never) };
}

/** The single-name form, kept for callers that only ever mean the operator. */
export function watchForOperatorTeleport(
  bot: Bot,
  operator: string,
  log: Logger,
): { dispose(): void } {
  return watchForTeleportRequests(bot, [operator], log);
}
