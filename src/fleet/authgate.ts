/**
 * Pending 6b6t verification gates, shared between the bots and the panel.
 *
 * The gate is NOT a one-time bootstrap step. Operator-confirmed: an IP will trigger verification
 * again, sometimes on an ordinary reconnect. So this is a recurring event across the whole fleet,
 * and the thing that decides whether it costs a minute or an hour is how quickly a human sees it.
 *
 * A file rather than a socket, deliberately. Bots and the panel are separate processes with separate
 * lifetimes; a bot that is waiting on a gate must stay visible across a panel restart, and a panel
 * must not need the bot to be reachable in order to show what it is waiting for. The file is the
 * rendezvous, and it survives both.
 *
 * Writes are atomic — write to a sibling temp file and rename — because the panel polls this several
 * times a minute and a torn read would show a gate that does not exist or hide one that does.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export interface AuthGate {
  readonly username: string;
  /** The short code the operator types into the verification page. */
  readonly code: string;
  readonly url: string | null;
  /** Epoch ms when the bot first saw it. */
  readonly seenAt: number;
  /** Epoch ms after which the bot gives up waiting. */
  readonly expiresAt: number;
}

const DEFAULT_PATH = './.auth-gates.json';

export function gatesPath(): string {
  return process.env['FLEET_AUTH_GATES'] ?? DEFAULT_PATH;
}

function readAll(path: string): Record<string, AuthGate> {
  const absolute = resolve(path);
  if (!existsSync(absolute)) {
    return {};
  }
  try {
    const parsed = JSON.parse(readFileSync(absolute, 'utf8')) as Record<string, AuthGate>;
    return typeof parsed === 'object' && parsed !== null ? parsed : {};
  } catch {
    // A truncated or hand-edited file must not take the fleet down; treat it as "no gates pending"
    // and let the next write replace it.
    return {};
  }
}

function writeAll(path: string, gates: Record<string, AuthGate>): void {
  const absolute = resolve(path);
  mkdirSync(dirname(absolute), { recursive: true });
  const temp = `${absolute}.tmp`;
  writeFileSync(temp, `${JSON.stringify(gates, null, 2)}\n`, 'utf8');
  renameSync(temp, absolute);
}

/** Record a gate a bot is now blocked on. Replaces any earlier gate for the same account. */
export function recordGate(gate: AuthGate, path = gatesPath()): void {
  const all = readAll(path);
  all[gate.username.toLowerCase()] = gate;
  writeAll(path, all);
}

/** Clear a gate once the bot got past it, or stopped waiting. */
export function clearGate(username: string, path = gatesPath()): void {
  const all = readAll(path);
  if (delete all[username.toLowerCase()]) {
    writeAll(path, all);
  }
}

/**
 * Every gate still worth showing.
 *
 * Expired entries are filtered rather than deleted: the bot that owns a gate is the thing that
 * clears it, and a reader quietly deleting another process's state is how two processes end up
 * disagreeing about who is waiting for what.
 */
export function pendingGates(nowMs: number, path = gatesPath()): AuthGate[] {
  return Object.values(readAll(path))
    .filter((gate) => gate.expiresAt > nowMs)
    .sort((a, b) => a.seenAt - b.seenAt);
}
