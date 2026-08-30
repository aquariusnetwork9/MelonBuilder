/**
 * ONE LOGIN, MANY PASSES.
 *
 * This is the change the throughput data asked for. Measured across 1,357 real sessions: duty cycle
 * ~19% (40 in-world bot-hours out of ~206 wall-clock), median in-world session 94 seconds, and a
 * median 54 seconds of warmup after spawn before the first cell is even attempted. Placement itself is
 * about 4 seconds a pair. The fleet was not slow at building; it spent its life logging in, escaping
 * the lobby, /home-ing, waiting for chunks, walking to the site, and logging out — and then paid the
 * whole bill again for the next pass, because each pass was a separate process.
 *
 * So the drivers keep the session and loop the WORK instead.
 *
 * WHY THIS IS A SHARED HELPER AND NOT THREE LOOPS. The three drivers are siblings that have drifted
 * apart repeatedly, and every time it cost days: the standing-spot fix went into chests and not its
 * two siblings; the even shard split went into chests and not its two siblings; the same regex trap
 * was fixed three times. The pass BODIES genuinely differ — a chest pair is a two-block transaction
 * with a sneak latch, a hopper and a block are single air placements — so this does not try to merge
 * them. What it merges is everything around the body: when to go round again, what an exit code means,
 * when to stop, and how progress is reported. The drivers return counts; this file owns the policy.
 * There is exactly one place to change it, so there is exactly one thing to keep correct.
 */
import type { Bot } from 'mineflayer';

import type { Logger } from './logger.js';
import type { Session } from './session.js';

/**
 * What a pass achieved, and what is left. Counts, not an exit code — deciding what a number MEANS is
 * this file's job, and handing that decision back to three drivers is how they drifted before.
 */
export interface PassCounts {
  /** Went into the world this pass. The stuck rule keys on this — see below. */
  readonly placed: number;
  readonly broken: number;
  /**
   * Outstanding in THIS BOT'S slice, re-observed AFTER the work loop, not predicted before it.
   *
   * Not a progress signal on its own: shards are re-dealt from the live remaining work every pass, so
   * this can fall because another bot placed the cells, and it can hold steady while this bot is
   * productively replacing wrong blocks. That is why `placed` is what the stuck rule looks at.
   */
  readonly todo: number;
  /**
   * In the slice, but the chunk was not loaded — neither done nor attempted.
   *
   * SEPARATE FROM `todo` ON PURPOSE, and it is the subtlest thing here. The three drivers disagree
   * about unloaded cells: blocks counts them as work, chests and hoppers drop them from the work list.
   * Both behaviours have a real incident behind them, so neither work list is changed. What changes is
   * the COMPLETION test: `todo === 0` cannot mean "finished" while `unseen > 0`, because a bot that
   * cannot see half the site would otherwise declare the layer done and log off. It re-settles instead.
   */
  readonly unseen: number;
  /** Outstanding across the whole band, all bots. -1 when the driver did not measure it. */
  readonly bandLeft: number;
}

export interface PassOutcome {
  readonly code: number;
  readonly counts: PassCounts;
}

export const NO_COUNTS: PassCounts = { placed: 0, broken: 0, todo: -1, unseen: 0, bandLeft: -1 };

/**
 * THE ONE TABLE. A pass that ends 0 ("done what it could") or 5 ("the site read as unloaded") is an
 * event the loop can absorb; anything else is a reason to end the session and let the shell decide.
 *
 * This existing outside the drivers is the point. build-phase.sh's header records what happened when
 * exit codes were interpreted ad hoc: a pass that completed having placed NOTHING exited exactly like
 * a productive one, so a stuck bot looked busy and burned the phase cap.
 */
export function continuesLoop(code: number): boolean {
  return code === 0 || code === 5;
}

/** Session-scoped state the loop reads. Built once, immediately after connect. */
export interface SessionCtx {
  readonly session: Session;
  readonly bot: Bot;
  /** False once the session has ended, for any reason. */
  alive(): boolean;
  /** Set when a fatal watcher fires. Ends the loop and becomes the process's exit code. */
  fatal(): number | null;
  /** Lets a watcher report a fatal condition instead of calling process.exit from a timer. */
  readonly reportFatal: (code: number) => void;
  /**
   * Last time real progress happened. The stall watchdog reads it, so it must be stamped before a
   * long classify — a full-site sweep is tens of thousands of blockAt calls and would otherwise look
   * like a stalled bot.
   */
  readonly progressClock: { at: number };
}

export function attach(session: Session, progressClock: { at: number } = { at: Date.now() }): SessionCtx {
  let dead = false;
  let fatalCode: number | null = null;
  /**
   * `closed` resolves with undefined, so the VALUE says nothing — only the fact that it settled does.
   * Nothing in the drivers read this before: the first thing that noticed a dead session was
   * `bot.entity.position` throwing deep in a placement loop, or nothing at all for ten minutes until
   * the stall watchdog fired. A loop that keeps working against a world that stopped updating is the
   * documented failure this guards.
   */
  void session.closed.then(() => {
    dead = true;
  });
  return {
    session,
    bot: session.bot,
    alive: () => !dead,
    fatal: () => fatalCode,
    reportFatal: (code: number) => {
      if (fatalCode === null) fatalCode = code;
    },
    progressClock,
  };
}

export interface PassLoopOptions {
  readonly log: Logger;
  readonly phase: string;
  /** "4/7" — for the PASS line only. */
  readonly slot: string;
  /** "10-10" — for the PASS line only. */
  readonly band: string;
  /** Wall-clock ceiling for the whole session. Keep it UNDER the supervisor's PHASE_CAP_S. */
  readonly budgetMs: number;
  readonly maxPasses: number;
  /** In-world settle between passes. Nothing like a login cooldown — the bot never leaves. */
  readonly gapMs: number;
  /** Consecutive passes placing nothing before giving the rest to the sweep. */
  readonly stuckPasses: number;
  /** Re-settle attempts when the slice reads clear but part of it was never visible. */
  readonly unseenRetries: number;
  /** 0 disables. Ends the loop CLEANLY rather than being OOM-killed mid-placement. */
  readonly heapCeilingMb: number;
  /** Reset per-pass state. Called before EVERY pass, including the first. */
  readonly beforePass: (n: number) => Promise<void>;
  /** Re-settle chunks and re-observe, when the slice reads clear but `unseen > 0`. */
  readonly resettle: () => Promise<void>;
}

/**
 * `??` ONLY CATCHES undefined, WHICH IS NOT HOW ENV VARS GO WRONG.
 *
 * `PASS_BUDGET_S=45m` is a plausible thing to type next to `PHASE_CAP_S=3600`, and with `??` it
 * becomes `Number('45m') * 1000` = NaN. Every comparison against NaN is false, so the deadline check,
 * the pass cap and the stuck rule all stop firing at once and the loop runs forever — adversarial
 * review measured over 200,000 iterations in 1.5 seconds. An empty value is worse in the other
 * direction: `PASS_MAX=` gives 0, and the loop exits before running a single pass while cheerfully
 * logging "stopping cleanly".
 *
 * None of these knobs are in .env or .env.example, so the first person to set one sets it by hand,
 * which is exactly when a typo happens. A value that is not a positive finite number is not a
 * configuration, it is a mistake, and the default is the safer reading of it.
 */
const num = (key: string, fallback: number): number => {
  const raw = process.env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

export const DEFAULT_LOOP: Omit<PassLoopOptions, 'log' | 'phase' | 'slot' | 'band' | 'beforePass' | 'resettle'> = {
  budgetMs: num('PASS_BUDGET_S', 2_700) * 1_000,
  maxPasses: num('PASS_MAX', 200),
  gapMs: num('PASS_GAP_S', 3) * 1_000,
  stuckPasses: num('PASS_STUCK', 3),
  unseenRetries: num('PASS_UNSEEN_RETRIES', 3),
  // The one knob where 0 is a real setting rather than a typo, so it is read directly and documented.
  heapCeilingMb: Number(process.env['PASS_HEAP_MB'] ?? 0) || 0,
};

const heapMb = (): number => Math.round(process.memoryUsage().heapUsed / (1024 * 1024));

/**
 * THE YIELD IS NOT OPTIONAL, EVEN AT gapMs 0.
 *
 * It used to be `if (options.gapMs > 0)`, and `PASS_GAP_S=0` is the obvious thing to set when chasing
 * throughput — it is also what nearly every check in verify-passloop.mjs uses. Adversarial review ran
 * 200 passes at gapMs 0 with a setTimeout, a setImmediate and an fs callback all pending: NONE of them
 * fired. A loop that never returns to the event loop cannot receive a socket event, which means
 * `session.closed` can never resolve, which means `ctx.alive()` is STRUCTURALLY unable to notice a
 * dead session — the precise failure attach()'s comment claims to prevent.
 *
 * So there is always a turn of the loop, and `gapMs` only decides how long it is.
 */
const yieldToEventLoop = (gapMs: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, gapMs > 0 ? gapMs : 0));

/** How often the abort signal re-checks. Cheap, unref'd, and never the reason the process is alive. */
const ABORT_POLL_MS = 5_000;

/**
 * Resolves when a watcher has called fatal, the session has died, or the budget is spent.
 *
 * Polled rather than event-driven because `fatal()` is a value a timer sets, with no notification to
 * hang a listener on, and adding one would mean every watcher knowing about this loop. The timer is
 * unref'd so a resolved race never keeps the process alive on its own.
 */
function abortSignal(ctx: SessionCtx, deadline: number): Promise<PassOutcome> {
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      const fatal = ctx.fatal();
      if (fatal !== null) {
        clearInterval(timer);
        resolve({ code: fatal, counts: NO_COUNTS });
        return;
      }
      if (!ctx.alive()) {
        clearInterval(timer);
        resolve({ code: 9, counts: NO_COUNTS });
        return;
      }
      if (Date.now() > deadline) {
        clearInterval(timer);
        // 0, not an error: the budget expiring is a clean stop the supervisor re-probes after.
        resolve({ code: 0, counts: NO_COUNTS });
      }
    }, ABORT_POLL_MS);
    timer.unref();
  });
}

/**
 * Loop `pass` until the work is done, the budget is spent, or the session dies.
 *
 * Returns the process exit code. The caller keeps `session.stop()` in its own `finally`, OUTSIDE this
 * function — a teardown that runs per pass would reconnect every pass and the refactor would achieve
 * nothing while every log line still read healthy.
 */
export async function runPasses(
  ctx: SessionCtx,
  options: PassLoopOptions,
  pass: (n: number) => Promise<PassOutcome>,
): Promise<number> {
  const { log } = options;
  const deadline = Date.now() + options.budgetMs;
  let passN = 0;
  let stuck = 0;
  let unseenTries = 0;

  for (;;) {
    if (!ctx.alive()) {
      log.warn(`session ended after ${passN} pass(es) — leaving the rest to the next login`);
      return 9;
    }
    const fatal = ctx.fatal();
    if (fatal !== null) {
      log.warn(`a watcher called this session unusable (${fatal}) after ${passN} pass(es)`);
      return fatal;
    }
    if (Date.now() > deadline) {
      log.info(`pass budget spent after ${passN} pass(es) — stopping cleanly so the supervisor can re-probe`);
      return 0;
    }
    if (passN >= options.maxPasses) {
      log.info(`hit PASS_MAX (${options.maxPasses}) — stopping cleanly`);
      return 0;
    }

    passN += 1;
    await options.beforePass(passN);
    // Stamped BEFORE the pass: classify walks the whole slice with blockAt, which on this site is
    // tens of thousands of reads, and the stall watchdog would otherwise count that as no progress.
    ctx.progressClock.at = Date.now();

    /**
     * Seeded with the "it threw" outcome so the PASS line below can be emitted from a `finally` —
     * exactly once, whether the pass returned or blew up. This line is the whole reason the
     * supervisor can detect a stuck bot at all: the legacy progress counts were printed only on DRY
     * runs, so an armed pass reported nothing, `prev` was never set, the stuck rule never fired, and a
     * bot that could not place anything burned the entire phase cap.
     */
    /**
     * A HUNG PASS USED TO BE BOUNDED, AND MOVING THE WATCHERS OFF process.exit UNBOUNDED IT.
     *
     * Every guard in this loop — alive(), fatal(), the deadline, maxPasses — is read ABOVE this await.
     * Before, a pass that awaited a promise that never settled (the documented pathfinder/placeBlock
     * hang) was killed by watchStall's process.exit at ten minutes and the shell recycled it. Now
     * watchStall reports instead, and nothing consumes that report until the pass returns — which it
     * never does. Adversarial review measured it: the watchdog set 8, the loop sat there, and
     * build-phase.sh runs the pass through a pipe with no timeout, so the bot goes silent until
     * PHASE_CAP_S at an hour.
     *
     * So the await races a signal that fires when a watcher calls fatal or the budget expires. The
     * losing pass is abandoned rather than cancelled — there is no way to cancel it — which is safe
     * only because the session is torn down straight afterwards by the caller's finally.
     */
    let outcome: PassOutcome = { code: 9, counts: NO_COUNTS };
    try {
      outcome = await Promise.race([pass(passN), abortSignal(ctx, deadline)]);
    } finally {
      const c = outcome.counts;
      log.info(
        `PASS phase=${options.phase} slot=${options.slot} band=${options.band} pass=${passN} ` +
          `placed=${c.placed} broken=${c.broken} todo=${c.todo} unseen=${c.unseen} ` +
          `bandleft=${c.bandLeft} heap=${heapMb()}MB`,
      );
    }

    const c = outcome.counts;

    if (options.heapCeilingMb > 0 && heapMb() > options.heapCeilingMb) {
      log.warn(`heap ${heapMb()}MB over the ${options.heapCeilingMb}MB ceiling — stopping cleanly rather than being killed`);
      return 0;
    }

    if (!continuesLoop(outcome.code)) return outcome.code;

    if (c.todo === 0 && c.unseen === 0) {
      log.info(`this bot's slice is clear after ${passN} pass(es)`);
      return 0;
    }

    if (c.todo === 0 && c.unseen > 0) {
      unseenTries += 1;
      if (unseenTries > options.unseenRetries) {
        log.warn(`${c.unseen} cell(s) never became visible in ${options.unseenRetries} attempts — leaving them to the sweep`);
        return 0;
      }
      log.info(`slice reads clear but ${c.unseen} cell(s) were never loaded — re-settling rather than calling it done`);
      await options.resettle();
      await yieldToEventLoop(options.gapMs);
      continue;
    }
    unseenTries = 0;

    stuck = c.placed === 0 ? stuck + 1 : 0;
    if (stuck >= options.stuckPasses) {
      log.warn(`${stuck} pass(es) placed nothing and ${c.todo} remain — this bot cannot fix that by retrying, leaving them to the sweep`);
      return 0;
    }

    await yieldToEventLoop(options.gapMs);
  }
}
