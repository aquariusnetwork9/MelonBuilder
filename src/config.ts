import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import dotenv from 'dotenv';
import { Vec3 } from 'vec3';

import type { LogLevel } from './logger.js';
import type { Horizontal, PatternName, TowerSpec } from './geometry.js';

const HORIZONTALS: readonly Horizontal[] = ['north', 'south', 'east', 'west'];

/**
 * 'forward' means KEEP THE SPAWN HEADING and just walk.
 *
 * 6b6t's lobby puts a portal to the main world about ten blocks straight ahead of where the bot
 * lands, so the heading it spawns with is already the correct one. Overriding it with a compass
 * direction walks confidently past the exit — which is what 'west' was doing every time, three
 * attempts a login, before giving up and calling the world unreachable.
 */

function parseHorizontal(raw: string): Horizontal | 'forward' {
  const value = raw.trim().toLowerCase() as Horizontal | 'forward';
  if (value === 'forward') return value;
  if (!HORIZONTALS.includes(value)) {
    throw new Error(`LOBBY_WALK_DIRECTION must be forward|${HORIZONTALS.join('|')}, got "${raw}"`);
  }
  return value;
}
import { parseAllowlist, parseEscapeMode, type EscapeMode } from './worldstate.js';

dotenv.config();

function str(name: string, fallback?: string): string {
  const value = process.env[name]?.trim();
  if (value === undefined || value === '') {
    if (fallback === undefined) {
      throw new Error(`missing required env var ${name}`);
    }
    return fallback;
  }
  return value;
}

function num(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`env var ${name} must be a number, got "${raw}"`);
  }
  return value;
}

export interface ConnectionConfig {
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly auth: 'microsoft' | 'offline';
  /** Pinned protocol version. See .env.example for why this is load-bearing on 6b6t. */
  readonly version: string;
  readonly socks: { host: string; port: number; username?: string; password?: string } | null;
  readonly staleConnectionMs: number;
  readonly chunkKeepRadius: number;
  /**
   * Ticks to settle after 'spawn' before treating the bot as usable. 6b6t sends its welcome banner
   * during login, BEFORE the world spawn, and the first spawn can land in the configuration/limbo
   * phase — so 'spawn' is a starting gun, not a ready signal. MelonBank uses 20; we use more because
   * we immediately read the inventory, which syncs later than the position does.
   */
  readonly spawnSettleTicks: number;
  /** How long to wait for the inventory to actually arrive before believing it is empty. */
  readonly inventoryWaitMs: number;
  /**
   * Chat command that leaves the lobby for the main world.
   *
   * EVERY account routes through 6b6t's lobby, ranked or not — an earlier comment here claimed
   * ranked accounts join direct, and a live capture disproved it: the account in that capture held
   * `Rank: [Elite Ultra]` and still went through the lobby.
   *
   * The real fix is not a per-join command but a one-time account preference, `/skiplobby on`, which
   * persists server-side and is run once during bootstrap. It is not reliable enough to remove the
   * escape ladder: the server still drops an account into the lobby occasionally, so the ladder
   * stays as the fallback for exactly those times.
   */
  readonly lobbySkipCommand: string | undefined;
  /** How long the lobby recon listens before reporting. */
  readonly lobbyReconMs: number;
  /**
   * How hard the bot may try to leave a lobby. Defaults to `observe`, which sends no chat and takes
   * no physical action — the first connection's job is to come back with evidence, not to start
   * clicking things unattended on a real account.
   */
  readonly escapeMode: EscapeMode;
  /**
   * Heading and duration for the lobby walk-out. Confirmed from a live capture: 6b6t's lobby is left
   * by walking WEST roughly 15 blocks from the spawn point, across a pressure plate. Relative, so no
   * coordinates are needed and none are stored.
   */
  readonly walkDirection: Horizontal | 'forward';
  readonly walkMs: number;
  /** Commands the operator permits IF the server independently declares them. Empty by default. */
  readonly commandAllowlist: readonly string[];
  /** Substring used to pick one icon out of a server-selector menu. */
  readonly menuLabel: string | undefined;
  /** Substring used to pick one NPC when several are named. */
  readonly npcName: string | undefined;
  /**
   * Hard wall-clock ceiling on the whole join. The stale-connection watchdog cannot bound this: it
   * trips on packet SILENCE, and a lobby or queue sends keepalives forever, so a parked bot looks
   * perfectly healthy while going nowhere.
   */
  readonly joinBudgetMs: number;
}

export interface BuildConfig {
  readonly placementReach: number;
  readonly rotationSettleTicks: number;
  readonly placeRetryTicks: number;
  readonly inventorySettleTicks: number;
  readonly maxPlaceAttempts: number;
}

export interface ElytraConfig {
  readonly durabilityThreshold: number;
  readonly cruiseY: number;
  readonly rocketIntervalMs: number;
  readonly arriveRadius: number;
}

export interface StashSite {
  readonly name: string;
  readonly tower: TowerSpec;
  /** Where to fly to before building. Omit to build wherever the bot already is. */
  readonly travelTo: Vec3 | null;
  /** Column the bot pillars up in while building. Defaults to the middle of the tower's west face. */
  readonly scaffoldColumn: Vec3 | null;
  /** Item used to pillar upward. */
  readonly scaffoldItem: string;
}

/**
 * Everything that does not depend on a site file. `probe` needs only this — it places nothing and
 * goes nowhere, so requiring a stash definition just to run a movement diagnostic was pure friction.
 */
export interface RuntimeConfig {
  readonly connection: ConnectionConfig;
  readonly build: BuildConfig;
  readonly elytra: ElytraConfig;
  readonly logLevel: LogLevel;
}

interface RawSiteFile {
  name?: string;
  pattern?: string;
  origin?: { x: number; y: number; z: number };
  travelTo?: { x: number; y: number; z: number } | null;
  scaffoldColumn?: { x: number; y: number; z: number } | null;
  scaffoldItem?: string;
  width?: number;
  depth?: number;
  height?: number;
  doubleChests?: boolean;
}

const PATTERNS: readonly PatternName[] = ['chest-column', 'hopper-fed-column', 'hopper-chain', 'chest-slab'];

function vec(raw: { x: number; y: number; z: number } | null | undefined): Vec3 | null {
  if (!raw) {
    return null;
  }
  if (![raw.x, raw.y, raw.z].every((n) => Number.isFinite(n))) {
    throw new Error('site file contains a position with a non-numeric component');
  }
  return new Vec3(Math.floor(raw.x), Math.floor(raw.y), Math.floor(raw.z));
}

/**
 * Load the site definition. This file holds real coordinates, so it lives outside the repo tree by
 * default and is gitignored — and nothing in this codebase ever logs its contents.
 */
export function loadSite(path: string): StashSite {
  let parsed: RawSiteFile;
  try {
    parsed = JSON.parse(readFileSync(resolve(path), 'utf8')) as RawSiteFile;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`could not read site file at ${path}: ${detail}`);
  }

  const origin = vec(parsed.origin);
  if (!origin) {
    throw new Error('site file must define an "origin" with numeric x/y/z');
  }

  const pattern = (parsed.pattern ?? 'hopper-fed-column') as PatternName;
  if (!PATTERNS.includes(pattern)) {
    throw new Error(`unknown pattern "${pattern}" — expected one of ${PATTERNS.join(', ')}`);
  }

  const height = Math.max(1, Math.floor(parsed.height ?? 32));
  const width = Math.max(1, Math.floor(parsed.width ?? 1));
  const depth = Math.max(1, Math.floor(parsed.depth ?? 1));

  return {
    name: parsed.name ?? 'unnamed-site',
    tower: {
      pattern,
      origin,
      width,
      depth,
      height,
      // Defaults to singles: every reference block above layer 0 is a container, so placements must
      // sneak, and vanilla never auto-pairs a chest placed while sneaking against a vertical face.
      doubleChests: parsed.doubleChests ?? false,
    },
    travelTo: vec(parsed.travelTo),
    scaffoldColumn: vec(parsed.scaffoldColumn),
    scaffoldItem: parsed.scaffoldItem ?? 'cobblestone',
  };
}

export function loadConfig(): RuntimeConfig {
  const socksHost = process.env['SOCKS_HOST']?.trim();
  const socksPort = process.env['SOCKS_PORT']?.trim();
  const socksUser = process.env['SOCKS_USERNAME']?.trim();
  const socksPass = process.env['SOCKS_PASSWORD']?.trim();

  const auth = str('MC_AUTH', 'microsoft');
  if (auth !== 'microsoft' && auth !== 'offline') {
    throw new Error(`MC_AUTH must be "microsoft" or "offline", got "${auth}"`);
  }

  return {
    connection: {
      host: str('MC_HOST', '6b6t.org'),
      port: num('MC_PORT', 25565),
      username: str('MC_USERNAME'),
      auth,
      version: str('MC_VERSION', '1.20.1'),
      socks:
        socksHost && socksPort
          ? {
              host: socksHost,
              port: Number(socksPort),
              ...(socksUser ? { username: socksUser } : {}),
              ...(socksPass ? { password: socksPass } : {}),
            }
          : null,
      staleConnectionMs: num('STALE_CONNECTION_MS', 60_000),
      chunkKeepRadius: num('CHUNK_KEEP_RADIUS', 8),
      spawnSettleTicks: num('SPAWN_SETTLE_TICKS', 60),
      inventoryWaitMs: num('INVENTORY_WAIT_MS', 15_000),
      lobbySkipCommand: process.env['LOBBY_SKIP_COMMAND']?.trim() || undefined,
      lobbyReconMs: num('LOBBY_RECON_MS', 45_000),
      escapeMode: parseEscapeMode(process.env['LOBBY_ESCAPE'] ?? 'observe'),
      walkDirection: parseHorizontal(process.env['LOBBY_WALK_DIRECTION'] ?? 'forward'),
      walkMs: num('LOBBY_WALK_MS', 8_000),
      commandAllowlist: parseAllowlist(process.env['LOBBY_COMMAND_ALLOWLIST'] ?? ''),
      menuLabel: process.env['LOBBY_MENU_LABEL']?.trim() || undefined,
      npcName: process.env['LOBBY_NPC_NAME']?.trim() || undefined,
      joinBudgetMs: num('JOIN_BUDGET_MS', 600_000),
    },
    build: {
      placementReach: num('PLACEMENT_REACH', 4.5),
      rotationSettleTicks: num('ROTATION_SETTLE_TICKS', 2),
      placeRetryTicks: num('PLACE_RETRY_TICKS', 60),
      inventorySettleTicks: num('INVENTORY_SETTLE_TICKS', 40),
      maxPlaceAttempts: num('MAX_PLACE_ATTEMPTS', 6),
    },
    elytra: {
      durabilityThreshold: num('ELYTRA_DURABILITY_THRESHOLD', 25),
      cruiseY: num('ELYTRA_CRUISE_Y', 320),
      rocketIntervalMs: num('ELYTRA_ROCKET_INTERVAL_MS', 1800),
      arriveRadius: num('ELYTRA_ARRIVE_RADIUS', 48),
    },
    logLevel: str('LOG_LEVEL', 'info') as LogLevel,
  };
}

/** Load the site named by STASH_SITE_FILE. Only `plan` and `build` need this; `probe` does not. */
export function loadSiteFromEnv(): StashSite {
  return loadSite(str('STASH_SITE_FILE', './sites/site.json'));
}
