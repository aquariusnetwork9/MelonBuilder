import { appendFileSync } from 'node:fs';
import { Socket } from 'node:net';

import mineflayer, { type Bot } from 'mineflayer';
import pathfinderPackage from 'mineflayer-pathfinder';
import { SocksClient } from 'socks';

import type { ConnectionConfig } from './config.js';
import {
  awaitFirstSpawn,
  ensureInWorld,
  fileLadderStore,
  installJoinTap,
  JoinError,
  type JoinOptions,
  type JoinOutcome,
  type JoinTap,
} from './join.js';
import type { Logger } from './logger.js';
import { scrub } from './logger.js';
import { isTransientKick } from './worldstate.js';
import { resolveMinecraftTarget } from './fleet/target.js';
import { pruneDistantChunks } from './world.js';

/** One JSONL file for every disconnect of every bot, so the fleet can be answered for as a whole. */
const DISCONNECT_LOG = process.env['DISCONNECT_LOG'] ?? 'logs/disconnects.jsonl';

const { pathfinder } = pathfinderPackage;

/**
 * Build the `connect` override mineflayer uses when we route egress through a SOCKS5 proxy.
 *
 * IT MUST RESOLVE SRV ITSELF. minecraft-protocol does its `_minecraft._tcp` lookup inside its own
 * default connect (client/tcp_dns.js), so supplying this override skips it entirely. Without the
 * lookup the tunnel is opened to the configured hostname — and `6b6t.org` is Cloudflare, which does
 * not listen on the game port and drops the connection instead of refusing it. The bot then hangs
 * until the stale-connection watchdog fires, and it looks like a dead proxy rather than a missing
 * DNS lookup. Direct (unproxied) connections never showed this because mineflayer resolved for them.
 */
function socksConnect(
  config: ConnectionConfig,
  log: Logger,
): ((client: { setSocket(s: Socket): void; emit(e: string, ...a: unknown[]): void }) => void) | undefined {
  const proxy = config.socks;
  if (!proxy) {
    return undefined;
  }
  return (client) => {
    void (async () => {
      let target;
      try {
        target = await resolveMinecraftTarget(config.host, config.port);
      } catch (error) {
        client.emit('error', error instanceof Error ? error : new Error(String(error)));
        return;
      }
      if (target.viaSrv) {
        log.debug(`SRV resolved ${config.host} to ${target.host}:${target.port}`);
      }

      SocksClient.createConnection(
        {
          proxy: {
            host: proxy.host,
            port: proxy.port,
            type: 5,
            ...(proxy.username ? { userId: proxy.username } : {}),
            ...(proxy.password ? { password: proxy.password } : {}),
          },
          command: 'connect',
          destination: { host: target.host, port: target.port },
        },
        (err, info) => {
          if (err || !info) {
            client.emit('error', err ?? new Error('socks connection failed'));
            return;
          }
          client.setSocket(info.socket);
          client.emit('connect');
        },
      );
    })();
  };
}

/**
 * Wait until the server has actually sent the player inventory.
 *
 * Without this, reading `bot.inventory` right after spawn reports an empty inventory and the caller
 * concludes the account is carrying nothing. That is a false negative: the window contents arrive
 * some time after the position does. This distinguishes "not synced yet" from "genuinely empty" —
 * returns true once any item appears, false if the wait elapses with the inventory still bare.
 */
export async function waitForInventory(bot: Bot, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (bot.inventory.items().length > 0 || bot.inventory.slots[6]) {
      return true;
    }
    // Wall-clock, NOT waitForTicks. tickPhysics (physics.js:78-79) early-returns when there is no
    // position or no chunk under the bot, so no physicsTick is emitted and waitForTicks REJECTS
    // after ticks*50+5000ms — meaning this function used to THROW in exactly the chunkless lobby it
    // was written to survive, instead of returning false.
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return bot.inventory.items().length > 0 || Boolean(bot.inventory.slots[6]);
}

/**
 * Take a bot's transport down so the PROCESS CAN ACTUALLY EXIT.
 *
 * A kick BEFORE spawn — a verification gate, "already online", a full queue — rejects the connect
 * promise, the caller logs it and returns an exit code, and everything looks correct. It is not:
 * minecraft-protocol's socket and its keepalive timers are never unref'd, so the event loop has a
 * live handle, nothing drains, and node sits there forever with no work to do.
 *
 * Measured 2026-08-14. bot_4 was gated at 06:07:08 and logged its fatal error immediately; the
 * process was still alive at 06:53. `build-phase.sh` reads a pass through a pipe, so it was blocked
 * on a process that would never finish and could not reach its own gate branch — and the supervisor
 * waits for every shell before it re-probes. Layer 5's chests were finished at 06:13 and the fleet
 * sat idle until 06:51. One gate, 44 minutes, no work done and nothing in the log saying so.
 *
 * bot.quit() alone does not do it, for two reasons that took an adversarial review to separate:
 * Client.end() arms a 30s ref'd timer of its own (see below), and it does not close the socket, it
 * only pushes a FIN down the stream chain. So: quit, defuse the timer, then take the socket down.
 *
 * An earlier version of this comment said quit() "writes a disconnect packet" and deferred the
 * destroy by 2s to avoid cutting it off. That is wrong — Client.end() (client.js:194-209) calls
 * serializer.end() and writes nothing; the serverbound disconnect does not exist, server.js:38 sends
 * it the other way and mineflayer's kick.js only listens. The 2s deferral bought nothing and opened
 * the SOCKS window below, so it is gone.
 */
function teardownClient(bot: Bot, reason: string): void {
  try {
    bot.quit(reason);
  } catch {
    /* Already gone, or never got far enough to have a client. */
  }

  /**
   * AND UNREF THE TIMER quit() JUST ARMED. Read after the quit, because that call is what creates it.
   *
   * minecraft-protocol's Client.end() (client.js:194-209) ends the stream chain and then arms
   *
   *     this.closeTimer = setTimeout(this.socket.destroy.bind(this.socket), closeTimeout)   // 30s
   *
   * with no unref. So merely asking a client to close pins the event loop open for THIRTY SECONDS
   * with nothing left to do. Measured here against a local server that hangs up during login: the
   * pass rejected at 0.6s and the process exited at 30.6s. Multiply by the three attempts
   * connectWithRetry makes and one gated account spends a minute and a half doing nothing, per pass,
   * with its phase shell blocked on the pipe the whole time.
   *
   * Unref'd, not cleared: the destroy is still WANTED, it just must not be the reason we are alive.
   * If real work outlives it the socket is reaped on schedule; if nothing does, the process exits and
   * the OS closes the socket anyway.
   */
  const client = (bot as unknown as {
    _client?: { closeTimer?: { unref?: () => void }; socket?: { destroy?: () => void } };
  })._client;
  client?.closeTimer?.unref?.();

  const kill = (): boolean => {
    const socket = client?.socket;
    if (socket?.destroy === undefined) {
      return false;
    }
    try {
      socket.destroy();
    } catch {
      /* This function exists to let the process die, not to add a new way for it to crash. */
    }
    return true;
  };

  /**
   * THE SOCKET MAY NOT EXIST YET, AND THAT IS THE DANGEROUS CASE.
   *
   * Six of the seven accounts reach 6b6t through a per-account SOCKS egress, and socksConnect only
   * calls client.setSocket() after SRV resolution AND the proxy handshake — with Microsoft auth, all
   * of which happens after the token round-trip. Until then `client.socket` is undefined, which means:
   * Client.end() skips arming closeTimer at all (client.js:204 guards on `this.socket`), so there is
   * nothing to unref; and a destroy captured now would be a destroy of `undefined`.
   *
   * Then the tunnel completes and calls setSocket() on the client we just ended, which resets
   * `ended = false` (client.js:158) and pipes a LIVE, ref'd socket onto a corpse. Nothing closes it,
   * ever. Confirmed by adversarial review against a stub SOCKS proxy that stalls its CONNECT past the
   * join budget: the pass rejected at 8.6s and the process was still alive at 90s. This is strictly
   * worse than the bug this function was written for, because no timer bounds it.
   *
   * So if there is no socket yet, keep looking for one. Unref'd, so it can never be the reason the
   * process is alive — and it does not need to be: if a socket does turn up it is ref'd and holding
   * the loop open by itself, which is exactly when this fires. If none ever does, the process exits
   * and the poll goes with it.
   */
  if (!kill()) {
    const deadline = Date.now() + 60_000;
    const poll = setInterval(() => {
      if (kill() || Date.now() > deadline) {
        clearInterval(poll);
      }
    }, 250);
    poll.unref();
  }
}

export interface Session {
  readonly bot: Bot;
  /** Resolves when the bot is disconnected, for any reason. */
  readonly closed: Promise<void>;
  /**
   * What the join actually achieved. Required, not optional, so every call site that assumes it is
   * standing in the world has to acknowledge the possibility that it is not.
   */
  readonly join: JoinOutcome;
  /** The join tap, still live, so diagnostics can read what the server said during login. */
  readonly tap: JoinTap;
  stop(reason: string): void;
}

export interface ConnectOptions {
  /**
   * Whether to insist on reaching the real world before returning. `npm run lobby` sets this false —
   * it is the tool that exists to diagnose a lobby, so gating it on escaping one would make the one
   * command that can answer the question unable to run.
   */
  readonly requireWorld?: boolean;
}

/**
 * Connect, retrying the disconnects that mean "not now".
 *
 * A fleet walking through several accounts hits 6b6t's login rate limit by construction, and a
 * reconnect within a second or two of a disconnect hits "already online" because the previous
 * session has not been dropped yet. Both are timing, not failure — but `connect` quite correctly
 * throws on them, and every caller was then treating a two-second wait as a dead account.
 *
 * The backoff is generous (45s, then 90s) because the thing being waited on is a server-side
 * session timeout, and retrying faster than it expires simply spends another attempt discovering
 * the same thing. Only reasons `isTransientKick` recognises are retried; everything else throws
 * immediately, so a banned or misconfigured account still fails fast and loudly.
 */
export async function connectWithRetry(
  config: ConnectionConfig,
  log: Logger,
  opts: ConnectOptions = {},
  attempts = 3,
): Promise<Session> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await connect(config, log, opts);
    } catch (error) {
      lastError = error;
      const reason = error instanceof Error ? error.message : String(error);
      if (!isTransientKick(reason) || attempt === attempts) {
        throw error;
      }
      const waitMs = 45_000 * attempt;
      log.warn(`${scrub(reason)} — retrying in ${Math.round(waitMs / 1000)}s (attempt ${attempt + 1} of ${attempts})`);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * Connect to the server and wait for the first spawn.
 *
 * Two things here are 6b6t-specific and deliberate:
 *
 *  - The protocol version is pinned (see .env.example). 6b6t runs a modern MC behind ViaVersion, and
 *    mineflayer's container-click implementation for the current protocol is incomplete, so inventory
 *    moves silently no-op. Speaking 1.20.1 lets Via translate upward, which is what makes shulker
 *    restocking work at all.
 *
 *  - There is a stale-connection watchdog. 6b6t's queue and the occasional half-open TCP connection
 *    leave the bot "connected" but receiving nothing; without this the build loop spins forever
 *    against a world that stopped updating.
 */
export async function connect(
  config: ConnectionConfig,
  log: Logger,
  opts: ConnectOptions = {},
): Promise<Session> {
  const requireWorld = opts.requireWorld ?? true;
  const bot = mineflayer.createBot({
    host: config.host,
    port: config.port,
    username: config.username,
    auth: config.auth,
    version: config.version,
    // Keep the Microsoft token cache inside the repo (gitignored) rather than the default location
    // in the user profile, so it is obvious where it lives and trivial to revoke by deleting it.
    profilesFolder: './.msa-cache',
    /**
     * Microsoft device-code login. No password is ever typed into this program: mineflayer asks
     * Microsoft for a short code, the operator approves it on Microsoft's own site in whatever
     * browser they like, and a refresh token lands in .msa-cache. Subsequent runs are silent.
     *
     * Printed loudly because this runs headless over SSH, where it is easy to miss a prompt buried
     * in log output and conclude the bot has simply hung.
     */
    onMsaCode: (data: { user_code?: string; verification_uri?: string; message?: string }) => {
      const lines = [
        '',
        '='.repeat(64),
        '  MICROSOFT SIGN-IN REQUIRED (one time — the token is cached afterwards)',
        '',
        `  1. Open:  ${data.verification_uri ?? 'https://www.microsoft.com/link'}`,
        `  2. Enter: ${data.user_code ?? '(see message below)'}`,
        '',
        '  Approve it and this will continue on its own. Nothing is typed here.',
        '='.repeat(64),
        '',
      ];
      process.stdout.write(`${lines.join('\n')}\n`);
      if (!data.user_code && data.message) {
        process.stdout.write(`${data.message}\n`);
      }
    },
    /**
     * 90s, not mineflayer's default 30s. The stream rides a SOCKS tunnel, and this site's chunks
     * are FAT — every placed chest is a block entity — so a bot transiting to far work drags a
     * corridor of heavy columns through the proxy in a burst. Bursts stall the stream for 30-60s
     * while the connection is perfectly alive, and the 30s default read every stall as death:
     * one bot lost four passes to it in twenty minutes. A truly dead link is still caught, a
     * minute later; a stalled one gets to finish swallowing.
     */
    checkTimeoutInterval: 90_000,
    ...(config.socks ? { connect: socksConnect(config, log) } : {}),
  } as Parameters<typeof mineflayer.createBot>[0]);

  bot.loadPlugin(pathfinder);

  // Installed BEFORE any await. 6b6t sends its welcome banner during login, before the world spawn,
  // so a tap installed after the first spawn cannot see it — nor whatever a lobby says on arrival,
  // which is the moment a lobby is most likely to tell us what it wants.
  const tap = installJoinTap(bot, log.child('join'));

  let lastPacketAt = Date.now();
  bot._client.on('packet', () => {
    lastPacketAt = Date.now();
  });

  let resolveClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  /**
   * Stale-connection watchdog.
   *
   * Armed on 'login', NOT at createBot. Microsoft device-code sign-in happens inside createBot and
   * blocks for however long the operator takes to walk to a browser and approve — minutes, legitimately.
   * Arming at creation meant the watchdog counted that human delay as a dead connection and started
   * killing a session that had not been established yet.
   *
   * It also fires exactly once. The old version re-triggered every 5s because clearing was left to
   * the 'end'/'kicked' handlers, which never run when the bot was never connected, so it spewed a
   * warning line forever.
   */
  let watchdog: NodeJS.Timeout | null = null;
  const stopWatchdog = (): void => {
    if (watchdog !== null) {
      clearInterval(watchdog);
      watchdog = null;
    }
  };

  bot.once('login', () => {
    lastPacketAt = Date.now();
    watchdog = setInterval(() => {
      const silentMs = Date.now() - lastPacketAt;
      if (silentMs > config.staleConnectionMs) {
        stopWatchdog();
        log.warn(`no server packets for ${Math.round(silentMs / 1000)}s — treating the connection as dead`);
        bot.quit('stale connection');
      }
    }, 5_000);
  });

  /**
   * EVERY DISCONNECT, ONE LINE OF JSON, ONE FILE, ALL BOTS.
   *
   * The reasons were always in the logs — but scattered across ~200 per-bot files, so answering "why
   * do they keep dropping" meant grepping the lot and eyeballing it, which is how 113 keepAliveErrors
   * sat unnoticed for days. Operator, 2026-08-13: "log every disconnect for every bot and its exact
   * reason... If your code is the cause, I want to know right the fuck now."
   *
   * So it goes somewhere aggregatable, with the fields needed to tell the three causes apart:
   *   - `reason` verbatim, including a kick's full JSON — the verification kicks carry a URL and the
   *     account name, and those matter
   *   - `upSeconds`: a session that dies at 60s is a keepalive; one that dies at 0s never connected
   *   - `lastPacketAgoMs`: inbound silence at the moment of death. THIS is the discriminator between
   *     "the server stopped talking to us" and "we blocked our own event loop", which are opposite
   *     problems with opposite fixes and identical symptoms.
   *   - `spawned`: did we ever reach the world, or fail before login
   *
   * Appended synchronously because the process is usually seconds from exiting when this fires, and a
   * queued async write would be lost exactly when the disconnect is most interesting.
   *
   * NO COORDINATES ARE WRITTEN HERE. Reason strings are server text and account names only.
   */
  const startedAt = Date.now();
  let sawSpawn = false;
  bot.once('spawn', () => { sawSpawn = true; });

  const recordDisconnect = (reason: string): void => {
    try {
      const line = JSON.stringify({
        at: new Date().toISOString(),
        account: config.username,
        pass: process.env['npm_lifecycle_event'] ?? 'unknown',
        route: process.env['FLEET_ROUTE'] ?? undefined,
        reason,
        upSeconds: Math.round((Date.now() - startedAt) / 1000),
        lastPacketAgoMs: lastPacketAt > 0 ? Date.now() - lastPacketAt : null,
        spawned: sawSpawn,
      });
      appendFileSync(DISCONNECT_LOG, `${line}\n`);
    } catch {
      /* Never let bookkeeping take down a session that is already ending. */
    }
  };

  const finish = (reason: string): void => {
    stopWatchdog();
    recordDisconnect(reason);
    log.info(`session ended: ${reason}`);
    resolveClosed();
  };

  bot.on('kicked', (reason) => finish(`kicked (${typeof reason === 'string' ? reason : JSON.stringify(reason)})`));
  bot.on('end', (reason) => finish(`end (${reason})`));
  bot.on('error', (error) => {
    /* The error itself is the most specific thing we ever learn — ETIMEDOUT, ECONNRESET, the
       keepalive timeout. 'end' follows with a generic "socketClosed", so capture this one too. */
    recordDisconnect(`error (${error instanceof Error ? error.message : String(error)})`);
    log.fail('bot error', error);
  });

  // Bounded, and racing 'end'/'kicked' as well as 'error'. bot.quit() — including the watchdog's own
  // quit above — emits 'end', so the previous version could never settle once the watchdog fired.
  const firstSpawnTimeoutMs = Math.min(90_000, config.joinBudgetMs);
  try {
    await awaitFirstSpawn(bot, firstSpawnTimeoutMs, config.username);
  } catch (error) {
    stopWatchdog();
    tap.dispose();
    // The path below — failing to reach the world AFTER spawn — has always called bot.quit(). This
    // one did not, and a pre-spawn kick is the commonest failure there is. See teardownClient.
    teardownClient(bot, 'never spawned');
    throw error;
  }

  log.info(`spawned as ${config.username} (protocol pinned to ${config.version})`);

  /**
   * 'spawn' proves a health packet arrived and nothing else — it is emitted from
   * bot._client.once('update_health') (health.js:11-15), and a lobby sends one too. So the bot now
   * works out for itself where it actually is. No account is ever told what rank it has: an unranked
   * account lands in a lobby and an unranked account that gets a rank next week does not need its
   * config touched.
   */
  const joinOptions: JoinOptions = {
    escapeMode: config.escapeMode,
    walkDirection: config.walkDirection,
    walkMs: config.walkMs,
    skipCommand: config.lobbySkipCommand,
    commandAllowlist: config.commandAllowlist,
    menuLabel: config.menuLabel,
    npcName: config.npcName,
    budgetMs: config.joinBudgetMs,
  };

  let join: JoinOutcome;
  try {
    join = await ensureInWorld(
      bot,
      joinOptions,
      tap,
      log.child('join'),
      fileLadderStore(`${config.username}@${config.host}`, log),
    );
  } catch (error) {
    if (requireWorld) {
      stopWatchdog();
      tap.dispose();
      // bot.quit() on its own waits for a socket close the server may never send — same hang.
      teardownClient(bot, 'could not reach the world');
      throw error;
    }
    // requireWorld:false — the caller is the diagnostic, and being stuck IS the finding.
    const verdict = error instanceof JoinError ? error.verdict : 'unknown';
    log.warn(`continuing without reaching the world: ${scrub(String(error))}`);
    join = {
      verdict,
      confidence: 'assumed',
      escapeUsed: 'none',
      transfers: tap.transfers(),
      reason: String(error),
    };
  }

  /**
   * THE SAME HANG, ONE LINE FURTHER DOWN. This block used to sit between the two try/catches and
   * outside both, so a rejection here left the loop open with the client, the watchdog interval, the
   * join tap, the 50ms physics interval and the 90s keepalive timer all still attached — a strictly
   * worse strand than the one teardownClient was written for, because nothing bounds it.
   *
   * The comment below is right that waitForTicks rejects when physics is not running, and treats that
   * as a reason the CALL is safe here. It is not a reason the call cannot FAIL here: verdict 'world'
   * means the join logic concluded we are in the world, not that chunks are under our feet. 6b6t
   * transfers bots to a limbo server that reads as millions of blocks away, and tickPhysics
   * early-returns with no chunk below, so no physicsTick is emitted and waitForTicks rejects on its
   * own timeout. Measured by adversarial review against a server that completes login and then goes
   * quiet: rejected at 5.3s, process still alive at the 40s deadline.
   *
   * Reachable a second way too: the requireWorld:false branch above copies a JoinError's verdict
   * verbatim, and JoinError can carry 'world' — so a diagnostic that just proved it has no physics
   * lands here and calls waitForTicks on it.
   */
  try {
    if (join.verdict === 'world') {
      // Only safe once we know physics is running: waitForTicks rejects when it is not.
      await bot.waitForTicks(config.spawnSettleTicks);
      pruneDistantChunks(bot, config.chunkKeepRadius);
    }
  } catch (error) {
    stopWatchdog();
    tap.dispose();
    teardownClient(bot, 'spawned but never started ticking');
    throw error;
  }

  return {
    bot,
    closed,
    join,
    tap,
    /**
     * ONE TEARDOWN, NOT TWO. This used to hand-roll its own version — quit plus a deferred, unref'd
     * socket destroy — and it was missing the closeTimer unref, so it carried the identical 30s hang
     * that teardownClient exists to remove.
     *
     * It hid because the deferred destroy usually closes the socket first, and closing it clears the
     * timer (client.js:164). But when the socket is ALREADY dead — the session died on its own and the
     * driver then calls stop() in its finally — endSocket has already run and returns early, so it
     * never clears the fresh timer quit() just armed, and the process sits for 30 seconds after all
     * its work is done. Measured by adversarial review end to end: session closed at 9.5s, stop() at
     * 9.5s, process exit at 39.6s. It happens on every session that dies without us: 4 in the last
     * 21.5 hours, each one delaying the supervisor's re-probe of the whole fleet.
     *
     * Two code paths that must agree about how to close a connection are two code paths that will
     * drift, and this pair already had.
     */
    stop: (reason: string) => {
      stopWatchdog();
      tap.dispose();
      teardownClient(bot, reason);
    },
  };
}
