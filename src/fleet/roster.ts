/**
 * The fleet roster: which accounts exist, what rank they hold, and what job they do.
 *
 * Gitignored, because it names real accounts. Rank is recorded rather than detected because it only
 * affects cooldowns, never capability — every 6b6t account has at least one home, so nothing in the
 * fleet design branches on rank. It is here so the planner can prefer a shorter-cooldown account
 * when it has a choice, and for nothing else.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

export type Rank = 'prime' | 'ranked' | 'unranked';

/**
 * `anchor` is the account that already holds a home at the build site and accepts incoming teleports.
 * Every other account reaches the site by teleporting to it, so the anchor is the one piece of the
 * fleet that cannot be replaced cheaply — see the note in `validateRoster`.
 */
export type Role = 'anchor' | 'builder';

export interface FleetAccount {
  readonly username: string;
  readonly rank: Rank;
  readonly role: Role;
  /** Named egress from proxies config. `direct` means this machine's own IP. */
  readonly egress: string;
  /** True once the account has a home at the site and no longer needs the spawn-escape flight. */
  readonly bootstrapped: boolean;
}

export interface Roster {
  readonly accounts: readonly FleetAccount[];
  readonly anchor: FleetAccount;
}

const RANKS: readonly Rank[] = ['prime', 'ranked', 'unranked'];
const ROLES: readonly Role[] = ['anchor', 'builder'];

interface RawAccount {
  username?: unknown;
  rank?: unknown;
  role?: unknown;
  egress?: unknown;
  bootstrapped?: unknown;
}

function readAccount(raw: RawAccount, index: number): FleetAccount {
  const where = `roster account ${index}`;
  if (typeof raw.username !== 'string' || raw.username.trim() === '') {
    throw new Error(`${where} has no username`);
  }
  const rank = (typeof raw.rank === 'string' ? raw.rank.toLowerCase() : 'unranked') as Rank;
  if (!RANKS.includes(rank)) {
    throw new Error(`${where} ("${raw.username}") has rank "${String(raw.rank)}" — expected one of ${RANKS.join('|')}`);
  }
  const role = (typeof raw.role === 'string' ? raw.role.toLowerCase() : 'builder') as Role;
  if (!ROLES.includes(role)) {
    throw new Error(`${where} ("${raw.username}") has role "${String(raw.role)}" — expected one of ${ROLES.join('|')}`);
  }
  return {
    username: raw.username.trim(),
    rank,
    role,
    egress: typeof raw.egress === 'string' && raw.egress.trim() !== '' ? raw.egress.trim() : 'direct',
    bootstrapped: raw.bootstrapped === true,
  };
}

export function loadRoster(path: string): Roster {
  const absolute = resolve(path);
  let parsed: { accounts?: unknown };
  try {
    parsed = JSON.parse(readFileSync(absolute, 'utf8')) as { accounts?: unknown };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`could not read fleet roster at ${path}: ${detail}`);
  }
  if (!Array.isArray(parsed.accounts) || parsed.accounts.length === 0) {
    throw new Error('fleet roster must contain a non-empty "accounts" array');
  }

  const accounts = parsed.accounts.map((raw, i) => readAccount(raw as RawAccount, i));

  const duplicates = accounts
    .map((a) => a.username.toLowerCase())
    .filter((name, i, all) => all.indexOf(name) !== i);
  if (duplicates.length > 0) {
    // Two rows for one account would race each other into the same session and get one of them
    // kicked with "already online" — which looks like a network fault rather than a config error.
    throw new Error(`fleet roster lists these accounts more than once: ${[...new Set(duplicates)].join(', ')}`);
  }

  const anchors = accounts.filter((a) => a.role === 'anchor');
  if (anchors.length !== 1) {
    throw new Error(
      `fleet roster must name exactly one anchor, found ${anchors.length}` +
        (anchors.length > 1 ? ` (${anchors.map((a) => a.username).join(', ')})` : ''),
    );
  }

  return { accounts, anchor: anchors[0] as FleetAccount };
}

/** Accounts that still need the one-time spawn escape before they can reach the site. */
export function needsBootstrap(roster: Roster): readonly FleetAccount[] {
  return roster.accounts.filter((a) => !a.bootstrapped);
}

/**
 * Record that an account now holds a home at the site.
 *
 * Re-reads and rewrites the raw file rather than serialising the parsed Roster, so the `$comment`
 * block and any field this module does not model survive the write. Losing the documentation at the
 * top of the roster because a bot ticked a boolean would be a poor trade.
 *
 * Atomic (temp file plus rename), for the same reason authgate.ts is: the panel reads this file on a
 * timer, and a torn read would show a fleet with no anchor — which `loadRoster` treats as fatal.
 *
 * Returns false when the flag was already set, so a caller can tell "recorded" from "no change".
 */
export function markBootstrapped(path: string, username: string, value = true): boolean {
  const absolute = resolve(path);
  const parsed = JSON.parse(readFileSync(absolute, 'utf8')) as { accounts?: RawAccount[] };
  const accounts = Array.isArray(parsed.accounts) ? parsed.accounts : [];

  const target = accounts.find(
    (a) => typeof a.username === 'string' && a.username.toLowerCase() === username.toLowerCase(),
  );
  if (!target) {
    throw new Error(`cannot mark "${username}" bootstrapped: it is not in ${path}`);
  }
  if ((target.bootstrapped === true) === value) {
    return false;
  }
  target.bootstrapped = value;

  const temp = `${absolute}.tmp`;
  writeFileSync(temp, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
  renameSync(temp, absolute);
  return true;
}

/**
 * How many distinct IPs the roster needs.
 *
 * 6b6t caps concurrent connections per IP, and the cap is tighter for unranked accounts. Ranked
 * accounts are not counted here because they are not the constraint.
 */
export function egressPressure(roster: Roster): Map<string, number> {
  const perEgress = new Map<string, number>();
  for (const account of roster.accounts) {
    perEgress.set(account.egress, (perEgress.get(account.egress) ?? 0) + 1);
  }
  return perEgress;
}
