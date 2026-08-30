/**
 * Resolving one roster account into a connection: its username, and the proxy its egress names.
 *
 * Lives here rather than in index.ts because more than one command needs it now — the lobby recon
 * tests a single account, and the bootstrap opens two sessions at once on two different egresses.
 * Without it the fleet shares whatever single SOCKS_HOST is in .env, which puts every bot behind one
 * IP: the exact thing 6b6t's per-IP cap forbids.
 */
import type { ConnectionConfig, RuntimeConfig } from '../config.js';
import type { Logger } from '../logger.js';
import { DIRECT, loadProxies } from './proxies.js';
import { loadRoster, type FleetAccount, type Roster } from './roster.js';

export function rosterPath(): string {
  return process.env['FLEET_ROSTER'] ?? './fleet.json';
}

export function proxiesPath(): string {
  return process.env['FLEET_PROXIES'] ?? './proxies.json';
}

/** Look one account up by name, case-insensitively, failing with the list of what does exist. */
export function findAccount(roster: Roster, username: string): FleetAccount {
  const account = roster.accounts.find((a) => a.username.toLowerCase() === username.toLowerCase());
  if (!account) {
    throw new Error(
      `no account named "${username}" in the roster — have: ${roster.accounts.map((a) => a.username).join(', ')}`,
    );
  }
  return account;
}

/**
 * Build the connection for one account. Passing no username falls back to the single account in
 * .env, which is what the older single-bot commands still use.
 *
 * Logs the egress host and port so a run is diagnosable, and NEVER the credentials.
 */
export function connectionForAccount(
  config: RuntimeConfig,
  username: string | undefined,
  log: Logger,
): ConnectionConfig {
  if (!username) {
    return config.connection;
  }
  const account = findAccount(loadRoster(rosterPath()), username);

  /**
   * FORCE ONE ACCOUNT ONTO THIS MACHINE'S IP, for clearing a verification gate.
   *
   * The gate is the awkward kind: the server issues a one-time URL and demands it be opened FROM THE
   * SAME IP THE ACCOUNT CONNECTS THROUGH. An account on a proxy therefore cannot be verified from a
   * browser here — the addresses do not match — and the code rotates on every attempt, so there is no
   * copying one down for later either.
   *
   * The way out costs nothing: connect the account directly for one join, which makes its egress this
   * machine's home address, and the operator can then open the fresh link from any device sharing
   * that address. The gate is per (account, country), so clearing it from a US home line also clears
   * the US proxies the account normally uses.
   *
   * Comma-separated usernames. Temporary by design — unset it once the account is through.
   */
  const forced = (process.env['FLEET_FORCE_DIRECT'] ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  if (forced.includes(account.username)) {
    log.info(`${account.username} forced onto direct (FLEET_FORCE_DIRECT) — this machine's IP, for verification`);
    return { ...config.connection, username: account.username, socks: null };
  }

  if (account.egress === DIRECT) {
    log.info(`${account.username} (${account.rank}) via direct — this machine's IP`);
    return { ...config.connection, username: account.username, socks: null };
  }

  const store = loadProxies(proxiesPath());
  const egress = store[account.egress];
  if (!egress) {
    throw new Error(
      `account "${account.username}" names egress "${account.egress}", which is not in the proxies file`,
    );
  }
  log.info(`${account.username} (${account.rank}) via ${account.egress} → ${egress.host}:${egress.port}`);
  return {
    ...config.connection,
    username: account.username,
    socks: {
      host: egress.host,
      port: egress.port,
      ...(egress.username ? { username: egress.username } : {}),
      ...(egress.password ? { password: egress.password } : {}),
    },
  };
}
