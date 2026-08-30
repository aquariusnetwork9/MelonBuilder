/**
 * The bootstrap driver: run an account through its one-time journey from spawn to a home at the
 * build site. See src/fleet/bootstrap.ts for the rules; this file only carries them out.
 *
 * It runs TWO bots in one process — the account being bootstrapped and the anchor that already holds
 * the site — because a teleport needs both halves and they have to agree on when. Doing it with two
 * separate processes and a chat parser would mean the anchor deciding, from text on an anarchy
 * server, whether an incoming request is ours. It is not: our own process sent it, so our own
 * process can say so. The anchor never reads chat to decide whom to accept.
 */
import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';

import { loadConfig, type RuntimeConfig } from './config.js';
import { ElytraPilot, remainingDurability } from './elytra.js';
import { PacketFlyer } from './flight/packetflight.js';
import {
  DEPARTURE_TARGET_RADIUS,
  SPAWN_RADIUS,
  departureGoal,
  hasDeparted,
  isColocated,
  isValidHomeName,
  isValidUsername,
  kitNeedFor,
  kitReadiness,
  looksLikeUnknownCommand,
  looksTeleported,
  planRoute,
  readSetHomeResult,
  renderCommand,
  spawnDistance,
  type BootstrapCommand,
  type Horizontal2,
  type KitNeed,
  type KitView,
  type Route,
} from './fleet/bootstrap.js';
import { connectionForAccount, findAccount, rosterPath } from './fleet/connection.js';
import { loadRoster, markBootstrapped } from './fleet/roster.js';
import { Logger, dist } from './logger.js';
import { connectWithRetry, type Session } from './session.js';
import { looksLikePlayerChat } from './worldstate.js';
import { pruneDistantChunks } from './world.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------------------------------------
 * Budgets. Generous where a human is in the loop, tight where only the server is.
 * ---------------------------------------------------------------------------------------------- */

/** A teleport request plus an accept is two round trips; anything past this did not land. */
const TELEPORT_WAIT_MS = 25_000;
/** Gap between sending a request and accepting it. Long enough for the server to register it. */
const ACCEPT_DELAY_MS = 2_500;
/** How long a human has to walk over and hand across an elytra and rockets. */
const KIT_WAIT_MS = 20 * 60_000;
const FLIGHT_TIMEOUT_MS = 10 * 60_000;
/** How long to listen for the server's reply to a command before deciding it said nothing. */
const REPLY_WINDOW_MS = 6_000;
const LANDING_WAIT_MS = 20_000;

/* ------------------------------------------------------------------------------------------------
 * Talking to the server.
 * ---------------------------------------------------------------------------------------------- */

/**
 * Send one bootstrap command, logging it VERBATIM before it goes out.
 *
 * Before, not after, and unconditionally: these are the only commands this project sends to a real
 * anarchy server on a real account, and the log is the record of what was said. A line written after
 * the send is a line missing from the one run where the send was what killed the process.
 */
function say(bot: Bot, cmd: BootstrapCommand, log: Logger): void {
  const literal = renderCommand(cmd);
  log.info(`> ${literal}`);
  bot.chat(literal);
}

/**
 * A rolling record of what the SERVER said, so a command's reply can be read back after the fact.
 *
 * System messages only — `sender === null` is emitted exactly for systemChat while player chat
 * carries a sender (chat.js:130/140), so the filter is mechanical rather than textual. It matters
 * here for the same reason it matters in the join tap: a player who types "Home set!" must not be
 * able to convince the bootstrap that a home exists.
 */
class ServerReplies {
  private readonly lines: { atMs: number; text: string }[] = [];
  private readonly handler: (msg: { toString(): string }, position: string, sender: string | null) => void;

  constructor(private readonly bot: Bot) {
    this.handler = (msg, _position, sender) => {
      if (sender !== null) return;
      this.lines.push({ atMs: Date.now(), text: msg.toString() });
      if (this.lines.length > 200) this.lines.shift();
    };
    bot.on('message', this.handler as never);
  }

  since(atMs: number): string[] {
    return this.lines.filter((l) => l.atMs >= atMs).map((l) => l.text);
  }

  dispose(): void {
    this.bot.off('message', this.handler as never);
  }
}

/**
 * Send a command and hand back whatever the server said in reply.
 *
 * The window is fixed rather than "until something arrives" because silence is a legitimate and
 * informative answer — several of these commands succeed without a word — and a wait that only ends
 * on a message would hang on exactly those.
 */
async function askAndListen(
  bot: Bot,
  cmd: BootstrapCommand,
  replies: ServerReplies,
  log: Logger,
  windowMs = REPLY_WINDOW_MS,
): Promise<string[]> {
  const sentAt = Date.now();
  say(bot, cmd, log);
  await sleep(windowMs);
  return replies.since(sentAt);
}

/* ------------------------------------------------------------------------------------------------
 * Reading the bot.
 * ---------------------------------------------------------------------------------------------- */

/** Horizontal position only. Never logged — it feeds the geometry, and the geometry emits scalars. */
function xz(bot: Bot): Horizontal2 {
  const p = bot.entity?.position;
  return { x: p?.x ?? 0, z: p?.z ?? 0 };
}

function kitView(bot: Bot): KitView {
  const worn = bot.inventory.slots[6]; // torso armour slot
  const carried = bot.inventory.items().filter((i) => i.name === 'elytra');
  const all = worn?.name === 'elytra' ? [worn, ...carried] : carried;
  const best = all.length > 0 ? Math.max(...all.map(remainingDurability)) : null;
  return {
    wearingElytra: worn?.name === 'elytra',
    bestElytraDurability: best,
    rockets: bot.inventory
      .items()
      .filter((i) => i.name === 'firework_rocket')
      .reduce((sum, i) => sum + i.count, 0),
  };
}

/**
 * Wait for the position to jump. The ONLY test for "did the teleport happen".
 *
 * Deliberately not a chat test. We have no captured sample of 6b6t's teleport wording, a position
 * jump cannot be faked by another player, and it stays correct if the server changes what it says.
 */
async function waitForTeleport(bot: Bot, from: Horizontal2, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (looksTeleported(from, xz(bot))) return true;
    await sleep(500);
  }
  return false;
}

/* ------------------------------------------------------------------------------------------------
 * The report.
 * ---------------------------------------------------------------------------------------------- */

export interface BootstrapReport {
  readonly username: string;
  readonly skipLobby: 'accepted' | 'rejected' | 'no-reply';
  readonly route: Route | 'none';
  readonly atSite: boolean;
  /**
   * 'confirmed' means the server said something about a home that was not a refusal. It is a
   * heuristic and the caller says so: the real proof is the next session's /home.
   */
  readonly home: 'confirmed' | 'unconfirmed' | 'not-attempted';
  readonly rosterUpdated: boolean;
  readonly notes: readonly string[];
}

/* ------------------------------------------------------------------------------------------------
 * Phases.
 * ---------------------------------------------------------------------------------------------- */

/**
 * `/skiplobby on` — a server-side account preference that persists, so the lobby stops happening on
 * every future join. Sent first because it is the one step that pays off even if everything after it
 * fails, and because it is idempotent: re-running bootstrap costs nothing here.
 *
 * Sent from the world rather than the lobby. The operator described it as something you run once you
 * are in the lobby, which is where they happened to be, not necessarily a restriction — and if it
 * turns out to be lobby-only the server will say so and this reports it verbatim rather than
 * assuming it worked.
 */
async function enableSkipLobby(
  bot: Bot,
  replies: ServerReplies,
  log: Logger,
): Promise<{ verdict: 'accepted' | 'rejected' | 'no-reply'; notes: string[] }> {
  const lines = await askAndListen(bot, { kind: 'skiplobby' }, replies, log);
  for (const line of lines) {
    log.info(`  server: ${line}`);
  }
  if (lines.some(looksLikeUnknownCommand)) {
    return {
      verdict: 'rejected',
      notes: ['/skiplobby is not a command in the world — it may be lobby-only; the escape ladder stays load-bearing'],
    };
  }
  if (lines.length === 0) {
    // Silence is normal for a preference toggle, and is not evidence either way.
    return { verdict: 'no-reply', notes: ['/skiplobby on drew no reply — sent, but unconfirmed'] };
  }
  return { verdict: 'accepted', notes: [] };
}

/**
 * The free route: the anchor asks the account over.
 *
 * Worth one attempt before anything expensive. 6b6t's rule is that you cannot teleport OUT from
 * within 5,000 blocks of spawn — if the plugin enforces that against the player who typed the
 * command rather than the player who travels, /tpahere from outside the radius sidesteps it, and the
 * kit handover and the 5.5k flight both evaporate. If it enforces against the traveller, which is
 * the likelier reading, this costs about twenty seconds and we fly.
 *
 * Nothing is assumed either way. The position says which happened.
 */
async function attemptPull(
  subject: Session,
  anchor: Session,
  replies: { subject: ServerReplies; anchor: ServerReplies },
  names: { subject: string; anchor: string },
  log: Logger,
): Promise<boolean> {
  const from = xz(subject.bot);
  const sentAt = Date.now();
  log.info(`trying the free route: ${names.anchor} asks ${names.subject} over with /tpahere`);
  say(anchor.bot, { kind: 'tpahere', target: names.subject }, log.child(names.anchor));
  await sleep(ACCEPT_DELAY_MS);
  say(subject.bot, { kind: 'tpy', target: names.anchor }, log.child(names.subject));

  const moved = await waitForTeleport(subject.bot, from, TELEPORT_WAIT_MS);

  /**
   * Log what each side was TOLD, not just where it ended up.
   *
   * The position says whether we moved; only the text says why we did not. "You cannot teleport this
   * close to spawn" and "Unknown command" are the same silence from the position's point of view,
   * and they call for completely different next steps — one is a rule to work around, the other is a
   * command that does not exist. The first live run could not tell them apart.
   */
  if (!moved) {
    for (const line of replies.anchor.since(sentAt)) {
      log.info(`  ${names.anchor} was told: ${line}`);
    }
    for (const line of replies.subject.since(sentAt)) {
      log.info(`  ${names.subject} was told: ${line}`);
    }
  }
  return moved;
}

/**
 * Wait for a human to hand over an elytra and rockets.
 *
 * Reports what is missing and keeps reporting it as it changes, because the person fixing it is
 * standing in the game looking at the bot, not reading this log line by line. The requirement is
 * derived from the distance still to fly rather than being a flat "a stack should do" — a bot that
 * runs dry at 4,800 blocks is stranded exactly where it cannot teleport out of.
 */
async function awaitKit(
  bot: Bot,
  need: KitNeed,
  log: Logger,
  operator: string | null,
): Promise<boolean> {
  const deadline = Date.now() + KIT_WAIT_MS;
  let lastSaid = '';

  log.warn('='.repeat(64));
  log.warn(`  HAND ${bot.username ?? 'this account'} A KIT`);
  log.warn(`    - 1 elytra (more than ${need.elytraDurability} durability)`);
  log.warn(`    - ${need.comfortableRockets} firework rockets (${need.rockets} is the bare minimum)`);
  if (operator) {
    log.warn(`  Send /tpa ${bot.username ?? '<this account>'} and it will accept — it is watching for ${operator}.`);
  }
  log.warn(`  Waiting up to ${Math.round(KIT_WAIT_MS / 60_000)} minutes. It picks up whatever it is handed.`);
  log.warn('='.repeat(64));

  /**
   * Let the operator come to the bot.
   *
   * The bot is standing at spawn with nothing, and the person with the kit is somewhere else — so
   * something has to close that gap, and the bot cannot: teleporting out is the very thing it lacks
   * a kit to do. Teleporting IN from outside the radius is allowed, so the operator comes here.
   *
   * The accept is triggered by the operator's name appearing in a SYSTEM message and nothing else.
   * Player chat carries a sender and is filtered out, so another player cannot type their way into
   * a teleport. The blast radius is small in any case — this only runs while the bot is standing at
   * a public spawn holding nothing, and it stops the moment the kit lands.
   */
  const accepted = operator
    ? watchForOperator(bot, operator, log)
    : { dispose: () => {} };

  try {
    return await waitForKitLoop();
  } finally {
    accepted.dispose();
  }

  async function waitForKitLoop(): Promise<boolean> {
  while (Date.now() < deadline) {
    const readiness = kitReadiness(kitView(bot), need);
    if (readiness.ready) {
      for (const note of readiness.marginal) {
        log.warn(note);
      }
      log.info('kit accepted — ready to fly');
      return true;
    }
    const said = readiness.missing.join('; ');
    if (said !== lastSaid) {
      lastSaid = said;
      log.info(`still waiting on: ${said}`);
    }
    await sleep(2_000);
  }

  log.error(`no kit after ${Math.round(KIT_WAIT_MS / 60_000)} minutes — giving up rather than flying short`);
  return false;
  }
}

/**
 * Accept teleport requests from one named player while it is installed.
 *
 * Rate-limited, not because /tpy has a cooldown — it has none on 6b6t — but because the operator's
 * name shows up in system messages for ordinary reasons (joining, leaving, dying), and firing a
 * command at every one of them is how a bot earns a mute for spam.
 */
function watchForOperator(bot: Bot, operator: string, log: Logger): { dispose(): void } {
  const name = operator.toLowerCase();
  let lastAcceptAt = 0;

  const handler = (msg: { toString(): string }, _position: string, sender: string | null): void => {
    if (sender !== null) return; // Player chat is untrusted; only the server may trigger this.
    if (!msg.toString().toLowerCase().includes(name)) return;
    if (Date.now() - lastAcceptAt < 5_000) return;
    lastAcceptAt = Date.now();
    say(bot, { kind: 'tpy', target: operator }, log);
  };

  bot.on('message', handler as never);
  // One unprompted accept on arrival, in case the request was already sent and sat unanswered while
  // this was being wired up — which is exactly how the first live run went.
  say(bot, { kind: 'tpy', target: operator }, log);

  return { dispose: () => bot.off('message', handler as never) };
}

/**
 * Fly clear of the spawn radius and STAY AIRBORNE.
 *
 * The goal is a threshold, not a place, so the pilot counts down the distance to the radius rather
 * than to a destination. See departureGoal for why the route is axis-aligned, and departUntil for
 * why it does not land.
 */
async function flyClearOfSpawn(subject: Session, config: RuntimeConfig, log: Logger): Promise<boolean> {
  const goal = departureGoal(xz(subject.bot));
  const launchY = subject.bot.entity.position.y;

  /**
   * Climb well above the launch point rather than to a fixed altitude.
   *
   * 6b6t drops most accounts on an obsidian roof at build height. The first attempt cruised at a
   * configured 320, took off from a roof already at that height, concluded it had arrived, pitched
   * down and settled straight back onto the obsidian — three times, five rockets, four seconds. The
   * altitude that matters is the one relative to whatever we are standing on.
   */
  const cruiseY = Math.min(1_400, Math.max(config.elytra.cruiseY, launchY + 150));

  const flyer = new PacketFlyer(subject.bot, log.child('flight'));
  const result = await flyer.fly({
    target: { x: goal.x, y: cruiseY, z: goal.z },
    remaining: (here) => DEPARTURE_TARGET_RADIUS - spawnDistance(here),
    cruiseY,
    timeoutMs: FLIGHT_TIMEOUT_MS,
  });

  if (result.kind === 'aborted') {
    log.warn(`packet flight aborted: ${result.reason} (${result.rocketsUsed} rockets, ${result.corrections} corrections)`);

    /**
     * Fall back to flying as an ordinary client.
     *
     * Packet flight is the better tool when the server accepts it — it is not hostage to
     * mineflayer's physics loop or its item-use latency. But "the server accepts it" is a property
     * of the server, not of our code, and there is no way to establish it except by trying. Having
     * only the fast path would mean a rejected stream costs the whole bootstrap; having only the
     * slow one gives up the speed for nothing. So: try the fast one, prove it, and keep the client
     * path underneath it for the day Grim changes its mind.
     */
    log.info('falling back to client-physics flight');
    const pilot = new ElytraPilot(subject.bot, { ...config.elytra, cruiseY }, log.child('elytra'));
    const fallback = await pilot.departUntil(
      new Vec3(goal.x, cruiseY, goal.z),
      (here) => DEPARTURE_TARGET_RADIUS - spawnDistance(here),
      FLIGHT_TIMEOUT_MS,
    );
    if (fallback.kind === 'aborted') {
      log.error(`fallback flight also aborted: ${fallback.reason} (${fallback.rocketsUsed} rockets used)`);
      return false;
    }
    log.info(`clear of spawn on the fallback after ${Math.round(fallback.flightMs / 1000)}s`);
    return hasDeparted(xz(subject.bot), SPAWN_RADIUS);
  }
  log.info(
    `clear of spawn after ${Math.round(result.flightMs / 1000)}s, ${result.rocketsUsed} rockets, ` +
      `${result.corrections} server corrections`,
  );

  // Checked against the RULE's radius, not the one we aimed at — the margin is there to be spent.
  if (!hasDeparted(xz(subject.bot), SPAWN_RADIUS)) {
    log.error('the flight reported success but the bot is still inside the spawn radius');
    return false;
  }
  return true;
}

/**
 * The paid route: the account requests its own teleport out, and the anchor accepts.
 *
 * Retried, and the retry is cheap — `/tpy` has no cooldown on 6b6t, so a failed cycle costs only the
 * wait. The named accept is preferred because it cannot pick up a stranger's request that happened
 * to land in our window; the bare form is the fallback for the case where the plugin does not take
 * the argument, and the only honest way to tell those apart is that the named form did nothing.
 *
 * This is the last obstacle in the whole procedure, and by the time it runs the account has already
 * spent a kit and a flight to get here. Failing it on one dropped packet would be a poor trade.
 */
const TELEPORT_ATTEMPTS = 3;

async function attemptTeleportOut(
  subject: Session,
  anchor: Session,
  names: { subject: string; anchor: string },
  log: Logger,
): Promise<boolean> {
  const from = xz(subject.bot);

  for (let attempt = 1; attempt <= TELEPORT_ATTEMPTS; attempt += 1) {
    // Named on the first pass, bare afterwards — if the argument was the problem, it stays the
    // problem however many times we send the same line.
    const named = attempt === 1;
    if (attempt > 1) {
      log.warn(`no teleport yet — attempt ${attempt} of ${TELEPORT_ATTEMPTS}${named ? '' : ' with a bare /tpy'}`);
    }
    say(subject.bot, { kind: 'tpa', target: names.anchor }, log.child(names.subject));
    await sleep(ACCEPT_DELAY_MS);
    say(anchor.bot, { kind: 'tpy', target: named ? names.subject : null }, log.child(names.anchor));

    if (await waitForTeleport(subject.bot, from, TELEPORT_WAIT_MS)) {
      return true;
    }
  }
  return false;
}

/** Settle after arriving mid-glide. A teleport zeroes velocity, so this is a short drop, not a flight. */
async function settleAfterArrival(bot: Bot, config: RuntimeConfig, log: Logger): Promise<void> {
  const deadline = Date.now() + LANDING_WAIT_MS;
  while (Date.now() < deadline && !bot.entity.onGround) {
    await sleep(250);
  }
  if (!bot.entity.onGround) {
    log.warn('still not on the ground after arriving — continuing anyway');
  }
  pruneDistantChunks(bot, config.connection.chunkKeepRadius);
}

/**
 * `/sethome`, and an honest reading of whether it took.
 *
 * We have no captured sample of the reply, so this reports what the server actually said and applies
 * a stated heuristic on top: a system line mentioning a home that is not a refusal. Every line in
 * the window is logged either way, which is how the wording gets learned on the first real run.
 */
async function setHome(
  bot: Bot,
  replies: ServerReplies,
  homeName: string,
  log: Logger,
): Promise<'confirmed' | 'unconfirmed'> {
  const lines = await askAndListen(bot, { kind: 'sethome', name: homeName }, replies, log);
  for (const line of lines) {
    log.info(`  server: ${line}`);
  }

  const verdict = readSetHomeResult(lines, looksLikePlayerChat);
  if (verdict === 'confirmed') {
    return 'confirmed';
  }
  log.warn(
    verdict === 'refused'
      ? 'the server REFUSED the command — no home was set, see the reply above'
      : verdict === 'silent'
        ? '/sethome drew no reply at all — cannot confirm a home was set'
        : 'nothing in the reply reads as a home being set — treating it as unconfirmed',
  );
  return 'unconfirmed';
}

/* ------------------------------------------------------------------------------------------------
 * The whole journey.
 * ---------------------------------------------------------------------------------------------- */

export async function bootstrapAccount(
  subject: Session,
  anchor: Session,
  names: { subject: string; anchor: string },
  config: RuntimeConfig,
  log: Logger,
  /** The human's in-game name, so they can teleport to the bot to hand over a kit. */
  operator: string | null = null,
  /** 6b6t requires a name on /sethome, and every account must use the SAME one or /home <name> differs per bot. */
  homeName = 'stash',
): Promise<BootstrapReport> {
  const subjectReplies = new ServerReplies(subject.bot);
  const anchorReplies = new ServerReplies(anchor.bot);
  const notes: string[] = [];

  try {
    // Booleans, not distances — the anchor stands at the site, and its radius from spawn would
    // narrow the site down for anyone reading this log.
    log.info(`anchor ${names.anchor} is clear of the spawn radius: ${hasDeparted(xz(anchor.bot)) ? 'yes' : 'NO'}`);
    if (!hasDeparted(xz(anchor.bot))) {
      notes.push(`${names.anchor} is inside the spawn radius — it cannot be the anchor for a teleport out`);
    }

    const skip = await enableSkipLobby(subject.bot, subjectReplies, log.child('skiplobby'));
    notes.push(...skip.notes);

    let route: Route | 'none' = 'none';
    let atSite = false;

    /**
     * The pull probe is OFF by default now, on evidence.
     *
     * Two live runs answered it: `/tpy bot_1` came back "There is no request to accept from
     * bot_1!", so `/tpahere` creates no request on 6b6t at all — it is not a spawn-rule
     * refusal, the command simply does nothing here. Re-probing costs 28 seconds and two pointless
     * commands on a real account every time, so it stays behind a flag rather than in the path.
     *
     * It is also worthless whenever the account is ALREADY outside the spawn radius, since the only
     * thing it could save is a flight that is not needed.
     */
    const tryPull = process.env['BOOTSTRAP_TRY_PULL'] === '1' && !hasDeparted(xz(subject.bot), SPAWN_RADIUS);
    const decision = planRoute(xz(subject.bot), xz(anchor.bot), tryPull);
    log.info(`route: ${decision.route} — ${decision.reason}`);

    if (decision.route === 'already-onsite') {
      route = 'already-onsite';
      atSite = true;
    } else {
      route = decision.route;
      if (tryPull && (await attemptPull(subject, anchor, { subject: subjectReplies, anchor: anchorReplies }, names, log.child('pull')))) {
        atSite = isColocated(xz(subject.bot), xz(anchor.bot));
        log.info(`the pull worked — no kit and no flight were needed${atSite ? '' : ', but we did not land with the anchor'}`);
        notes.push('/tpahere from outside the spawn radius DOES pull an account out — future bootstraps can skip the flight entirely');
      } else {
        route = 'flight';
        if (tryPull) {
          log.info('the pull did not move the account — flying instead');
          notes.push('/tpahere created no request (re-probed via BOOTSTRAP_TRY_PULL)');
        }

        if (!hasDeparted(xz(subject.bot), SPAWN_RADIUS)) {
          const goal = departureGoal(xz(subject.bot));
          const here = xz(subject.bot);
          const blocks = Math.hypot(goal.x - here.x, goal.z - here.z);
          log.info(`${dist(blocks)} to fly before an outbound teleport is allowed`);

          if (!(await awaitKit(subject.bot, kitNeedFor(blocks), log.child('kit'), operator))) {
            return report(names.subject, skip.verdict, route, false, 'not-attempted', false, [
              ...notes,
              'no kit was handed over inside the wait window',
            ]);
          }
          if (!(await flyClearOfSpawn(subject, config, log.child('flight')))) {
            return report(names.subject, skip.verdict, route, false, 'not-attempted', false, [
              ...notes,
              'the flight out of the spawn radius failed',
            ]);
          }
        } else {
          log.info('already clear of the spawn radius — no flight needed');
        }

        if (await attemptTeleportOut(subject, anchor, names, log.child('tpa'))) {
          atSite = isColocated(xz(subject.bot), xz(anchor.bot));
        } else {
          return report(names.subject, skip.verdict, route, false, 'not-attempted', false, [
            ...notes,
            'the teleport to the anchor was never accepted — is the anchor still standing at the site?',
          ]);
        }
      }
    }

    if (!atSite) {
      // Refusing to /sethome here is the whole point of checking. A home set at the wrong place is
      // worse than no home: every future session teleports confidently to somewhere that is not the
      // build site, and nothing downstream would notice.
      log.error('the bot is not standing with the anchor — refusing to /sethome somewhere unknown');
      return report(names.subject, skip.verdict, route, false, 'not-attempted', false, [
        ...notes,
        'ended up somewhere that is not the anchor, so no home was set',
      ]);
    }

    await settleAfterArrival(subject.bot, config, log);
    const home = await setHome(subject.bot, subjectReplies, homeName, log.child('sethome'));

    let rosterUpdated = false;
    if (home === 'confirmed') {
      rosterUpdated = markBootstrapped(rosterPath(), names.subject);
      log.info(rosterUpdated ? 'roster updated: bootstrapped = true' : 'roster already had this account bootstrapped');
    } else {
      notes.push('roster NOT updated — the home is unconfirmed, so the next run will try again rather than assume');
    }

    return report(names.subject, skip.verdict, route, true, home, rosterUpdated, notes);
  } finally {
    subjectReplies.dispose();
    anchorReplies.dispose();
  }
}

function report(
  username: string,
  skipLobby: BootstrapReport['skipLobby'],
  route: BootstrapReport['route'],
  atSite: boolean,
  home: BootstrapReport['home'],
  rosterUpdated: boolean,
  notes: readonly string[],
): BootstrapReport {
  return { username, skipLobby, route, atSite, home, rosterUpdated, notes };
}

/* ------------------------------------------------------------------------------------------------
 * Entry point.
 * ---------------------------------------------------------------------------------------------- */

export async function runBootstrap(username: string | undefined, operatorArg?: string): Promise<number> {
  const config = loadConfig();
  const log = new Logger('bootstrap', config.logLevel);

  /**
   * The human's in-game name. Optional, but without it the kit handover has no mechanism: the bot is
   * stuck at spawn precisely because it cannot teleport out, so the person carrying the kit has to
   * come to it — and the bot has to be willing to accept that teleport.
   */
  const operator = (operatorArg ?? process.env['OPERATOR_IGN'] ?? '').trim() || null;
  if (operator && !isValidUsername(operator)) {
    log.error(`"${operator}" is not a Minecraft username — refusing to use it as the operator name`);
    return 1;
  }

  /**
   * 6b6t's /sethome takes a name, and every account in the fleet must use the SAME one — otherwise
   * `/home <name>` is a different command per bot and nothing downstream can just say "go home".
   */
  const homeName = (process.env['STASH_HOME_NAME'] ?? 'stash').trim();
  if (!isValidHomeName(homeName)) {
    log.error(`STASH_HOME_NAME "${homeName}" is not a usable home name`);
    return 1;
  }

  if (!username) {
    log.error('usage: npm run bootstrap <username> [your-ign]');
    const roster = loadRoster(rosterPath());
    const pending = roster.accounts.filter((a) => !a.bootstrapped && a.role !== 'anchor');
    log.error(`accounts still needing it: ${pending.map((a) => a.username).join(', ') || 'none'}`);
    return 1;
  }

  const roster = loadRoster(rosterPath());
  const account = findAccount(roster, username);
  const anchor = roster.anchor;

  if (account.username === anchor.username) {
    log.error(`${account.username} IS the anchor — it defines the site rather than travelling to it`);
    return 1;
  }
  if (!anchor.bootstrapped) {
    log.error(`the anchor ${anchor.username} is not marked bootstrapped, so it has no home at the site to hold`);
    return 1;
  }
  if (account.bootstrapped) {
    log.warn(`${account.username} is already marked bootstrapped — re-running is harmless, and will re-set its home`);
  }

  /**
   * The anchor connects FIRST and stays connected for the whole run, including the kit wait and the
   * flight. Reconnecting it just before the teleport would cut its idle exposure at the site, but it
   * would also put a fresh join — and its chance of a verification gate — at the one moment the
   * whole run depends on. Robustness wins; the anchor is a bot whose job is to stand somewhere.
   */
  log.info(`connecting the anchor ${anchor.username}`);
  const anchorSession = await connectWithRetry(connectionForAccount(config, anchor.username, log), log.child(anchor.username));

  let subjectSession: Session | null = null;
  try {
    log.info(`connecting ${account.username}`);
    subjectSession = await connectWithRetry(
      connectionForAccount(config, account.username, log),
      log.child(account.username),
    );

    const outcome = await bootstrapAccount(
      subjectSession,
      anchorSession,
      { subject: account.username, anchor: anchor.username },
      config,
      log,
      operator,
      homeName,
    );

    log.info('--- bootstrap report ---');
    log.info(`account:        ${outcome.username}`);
    log.info(`/skiplobby on:  ${outcome.skipLobby}`);
    log.info(`route:          ${outcome.route}`);
    log.info(`reached site:   ${outcome.atSite ? 'yes' : 'no'}`);
    log.info(`home:           ${outcome.home}`);
    log.info(`roster updated: ${outcome.rosterUpdated ? 'yes' : 'no'}`);
    for (const note of outcome.notes) {
      log.info(`note: ${note}`);
    }
    if (outcome.home === 'confirmed') {
      log.info('the real proof is the next session — connect this account and send /home before trusting it');
      return 0;
    }
    return 2;
  } catch (error) {
    log.fail('bootstrap failed', error);
    return 1;
  } finally {
    subjectSession?.stop('bootstrap complete');
    anchorSession.stop('bootstrap complete');
  }
}
