/**
 * Named egresses: the mapping from an `egress` name in the fleet roster to a real proxy.
 *
 * SECRETS. This file holds proxy credentials, so `proxies.json` is gitignored and its contents are
 * never logged, never returned to a browser, and never included in an error message. The panel gets
 * `describeEgress()` instead, which says which proxy an account uses without saying how to use it.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

export interface Egress {
  readonly host: string;
  readonly port: number;
  readonly username?: string;
  readonly password?: string;
  /** Only socks5 is supported — it is what mineflayer's connect override speaks. */
  readonly type: 'socks5';
  /** Where this came from, e.g. a Webshare proxy id. Informational. */
  readonly source?: string;
}

/** `direct` is reserved and always means "this machine's own IP", never a proxy. */
export const DIRECT = 'direct';

export type ProxyStore = Readonly<Record<string, Egress>>;

function readEgress(name: string, raw: unknown): Egress {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error(`egress "${name}" is not an object`);
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec['host'] !== 'string' || rec['host'].trim() === '') {
    throw new Error(`egress "${name}" has no host`);
  }
  const port = Number(rec['port']);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`egress "${name}" has an invalid port`);
  }
  const type = rec['type'] ?? 'socks5';
  if (type !== 'socks5') {
    throw new Error(`egress "${name}" is type "${String(type)}" — only socks5 is supported`);
  }
  return {
    host: rec['host'].trim(),
    port,
    type: 'socks5',
    ...(typeof rec['username'] === 'string' && rec['username'] !== '' ? { username: rec['username'] } : {}),
    ...(typeof rec['password'] === 'string' && rec['password'] !== '' ? { password: rec['password'] } : {}),
    ...(typeof rec['source'] === 'string' ? { source: rec['source'] } : {}),
  };
}

export function loadProxies(path: string): ProxyStore {
  const absolute = resolve(path);
  if (!existsSync(absolute)) {
    // Absence is normal: a fleet running entirely on the host IP needs no proxies at all.
    return {};
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(readFileSync(absolute, 'utf8')) as Record<string, unknown>;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`could not read proxies at ${path}: ${detail}`);
  }

  const store: Record<string, Egress> = {};
  for (const [name, raw] of Object.entries(parsed)) {
    if (name.startsWith('$')) {
      continue; // comment keys
    }
    if (name === DIRECT) {
      throw new Error(`"${DIRECT}" is reserved and cannot be defined as a proxy`);
    }
    store[name] = readEgress(name, raw);
  }
  return store;
}

export function saveProxies(path: string, store: ProxyStore): void {
  const body = {
    $comment: 'SECRETS — proxy credentials. Gitignored. Written by the fleet panel.',
    ...store,
  };
  writeFileSync(resolve(path), `${JSON.stringify(body, null, 2)}\n`, 'utf8');
}

/** A loggable, browser-safe description. Says which proxy, never how to authenticate to it. */
export function describeEgress(name: string, store: ProxyStore): string {
  if (name === DIRECT) {
    return 'direct (this machine)';
  }
  const egress = store[name];
  if (!egress) {
    return `${name} (NOT CONFIGURED)`;
  }
  return `${name} → ${egress.host}:${egress.port} (socks5${egress.username ? ', authenticated' : ''})`;
}

/**
 * Accounts sharing an IP, which is the thing 6b6t actually limits.
 *
 * The cap applies to EVERY account regardless of rank — operator-confirmed. Do not reintroduce a
 * rank filter here: MelonBank's roster check counts only unranked accounts against a limit of two,
 * and that is simply wrong about this server.
 *
 * `direct` is a bucket like any other: every account on it shares this machine's single IP.
 */
export function overloadedEgresses(
  assignments: readonly { username: string; egress: string }[],
  limit: number,
): { egress: string; accounts: string[] }[] {
  const perEgress = new Map<string, string[]>();
  for (const { username, egress } of assignments) {
    const list = perEgress.get(egress) ?? [];
    list.push(username);
    perEgress.set(egress, list);
  }
  return [...perEgress]
    .filter(([, accounts]) => accounts.length > limit)
    .map(([egress, accounts]) => ({ egress, accounts }));
}

export interface DistributionPlan {
  /** Only the accounts that must MOVE. An account already on a fine egress is left alone. */
  readonly moves: readonly { username: string; from: string; to: string }[];
  /** Final account count per egress, including accounts that did not move. */
  readonly load: ReadonlyMap<string, number>;
  /** Set when the accounts cannot fit in the available egresses at this limit. */
  readonly shortfall: number;
}

/**
 * Spread accounts across egresses without exceeding the per-IP cap.
 *
 * STABILITY IS THE POINT. This deliberately keeps every account that is already on a legal egress
 * exactly where it is, and moves only what it must. Reassigning an account changes the IP it
 * connects from, and 6b6t's one-time verification is keyed per (account, IP) — so a "tidier"
 * redistribution that shuffles everyone would force a human to re-verify every account it touched.
 *
 * Accounts are considered in roster order, so the plan is deterministic: the same roster always
 * produces the same moves.
 */
export function planDistribution(
  accounts: readonly { username: string; egress: string }[],
  available: readonly string[],
  limit: number,
): DistributionPlan {
  const load = new Map<string, number>(available.map((name) => [name, 0]));
  const moves: { username: string; from: string; to: string }[] = [];

  // Pass 1 — honour existing assignments while they fit. First come, first served in roster order.
  const unplaced: { username: string; egress: string }[] = [];
  for (const account of accounts) {
    const current = load.get(account.egress);
    if (current !== undefined && current < limit) {
      load.set(account.egress, current + 1);
    } else {
      unplaced.push(account);
    }
  }

  // Pass 2 — everything that did not fit goes to the emptiest egress with room.
  for (const account of unplaced) {
    let best: string | null = null;
    let bestLoad = Infinity;
    for (const [name, count] of load) {
      if (count < limit && count < bestLoad) {
        best = name;
        bestLoad = count;
      }
    }
    if (best === null) {
      break; // out of capacity; the shortfall is reported below
    }
    load.set(best, bestLoad + 1);
    moves.push({ username: account.username, from: account.egress, to: best });
  }

  const placed = [...load.values()].reduce((sum, n) => sum + n, 0);
  return { moves, load, shortfall: accounts.length - placed };
}

/**
 * Parse a downloaded proxy list, one `host:port:username:password` per line.
 *
 * This is the format Webshare's "Download list" produces, and it is the only way to get at the
 * static-residential pool — the v2 API's `/proxy/list/` returns a different product entirely, with
 * different credentials. Blank lines and `#` comments are ignored so a list can be annotated.
 */
export function parseProxyList(text: string): { host: string; port: number; username: string; password: string }[] {
  const out: { host: string; port: number; username: string; password: string }[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) {
      continue;
    }
    const parts = line.split(':');
    if (parts.length < 2) {
      throw new Error(`proxy list line is not host:port[:user:pass] — "${line.slice(0, 30)}"`);
    }
    const [host, portText, username, password] = parts;
    const port = Number(portText);
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`proxy list line has an invalid host or port — "${line.slice(0, 30)}"`);
    }
    out.push({ host, port, username: username ?? '', password: password ?? '' });
  }
  return out;
}

/** Minimum distinct IPs needed for this many accounts at this cap. */
export function egressesNeeded(accountCount: number, limit: number): number {
  return limit < 1 ? Infinity : Math.ceil(accountCount / limit);
}
