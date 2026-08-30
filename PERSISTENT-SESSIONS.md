# Persistent sessions — what was built, what was not, and why

**Written 2026-08-14. The fleet is OFF and stayed off for all of this. Nothing here has run against
6b6t.** Everything below was verified offline, against stub worlds and stub servers, with the real code.

This is the throughput work from `POSTMORTEM.md` §3 and §8, implemented after the project was archived.
The operator asked for the fixes to be wired in and verified in simulation, not tested live.

---

## The problem this is fixing, in one paragraph

Measured across 1,357 real sessions: duty cycle **~19%** (40 in-world bot-hours out of ~206
wall-clock), median in-world session **94 seconds**, median **54 seconds** of warmup after spawn before
the first cell is even attempted. Placement itself is about 4 seconds a pair. The builder was never the
slow part — the drivers are one-shot CLIs, so `build-phase.sh` paid the whole login-and-walk bill again
for every single pass. The fix is to keep the session and loop the *work*.

---

## Landed, tested, and proven

Each item below has a verifier in `npm test`, and each verifier was **proven to fail** on the broken
code by deliberately reintroducing the defect. A test that has never been seen to fail is not evidence
— this project shipped seven tests that passed while the thing they checked was broken.

### `src/passloop.ts` — the loop *(new)*

One shared helper the drivers call, rather than three loops. The pass **bodies** genuinely differ (a
chest pair is a two-block transaction with a sneak latch; a hopper and a block are single air
placements), so nothing tries to merge them. What is merged is the policy around them: when to go round
again, what an exit code means, when to stop, and how progress is reported. **The drivers return
counts; this file owns every decision.** That is deliberate — sibling drift between the three drivers
is the single most expensive pattern in this project's history.

The subtle part, and the reason to read the file: **`todo === 0` cannot mean "finished"**. The three
drivers disagree about unloaded chunks — blocks counts them as work, chests and hoppers drop them from
the work list — and both behaviours have a real incident behind them. So neither work list changed.
What changed is the completion test: `unseen` is reported separately, and a slice that reads clear
while part of it was never visible triggers a **re-settle**, never a "done". Without that, a bot that
cannot see half the site logs off and leaves the layer half-built with every log line reading healthy.

`verify-passloop.mjs` — 26 checks. Five mutations proven caught, including that one.

### `src/shard.ts` — the work split *(new)*

`Math.ceil` starved the tail: 8 cells across 7 bots gave `[2,2,2,2,0,0,0]`, so three bots logged in,
drew nothing and logged out — and it bites hardest at the end of a layer, exactly when the fleet should
be converging. `chests.ts` had worked this out the expensive way; **`hoppers.ts` and `blocks.ts` never
got the fix**, and in `blocks.ts` it starved *per layer*, so the same bots idled repeatedly.

All three now call one function. `verify-shard.mjs` checks coverage, contiguity, balance and
no-starvation exhaustively for every `(length 0..60) × (bots 1..9)` pair, rather than at chosen points
— the failure lives entirely in the remainder cases, and a test written from examples picks the
dividing ones by accident.

### `src/damage.ts` — watchers that abort the loop, not the process

Four watchers called `process.exit` directly from inside a `setInterval`. That was *correct* when a
pass was a process — killing it meant "recycle this pass". Under a persistent session it destroys the
very thing the refactor exists to keep, from a timer with no reference to the loop. They now report to
a `FatalReporter` that **defaults to `process.exit`**, so every not-yet-converted caller is byte-for-
byte unchanged. `watchStranded.dispose()` also now removes the `spawn` listener it registers, which it
never did — harmless when the process was about to die, a slow leak when it is not.

`verify-watchers.mjs` waits a real 16.5 seconds for a real tick, because an earlier version disposed
after 50ms and asserted "nothing fired yet" — true of both the fixed and the broken code, so it proved
nothing.

### `verify-limbo-exit.mjs` — the last session-teardown hole *(new)*

`connect()` had a third reject path outside every `try/catch`. **The stated trigger was wrong** and
finding that out took three attempts, all recorded in the file's header:

1. "6b6t drops the bot in chunkless limbo" cannot reach that code at all — `worldstate.ts:335` calls a
   chunkless world `limbo`, and *that* path has always had a teardown. The real trigger is a transfer
   **after** the assessment has already passed.
2. Gating the stub's teleport on the client's own position packets fired at ~40s, because a stationary
   mineflayer bot sends a position update only about once a second.
3. With the stub server inside the child process, the child's own `server.close()` tore the socket down
   for us — so the process exited whether or not `connect()` cleaned up, and **removing the fix still
   passed**. The server has to live in the parent and keep the connection open.

### Shell

- **`PASSES` was not a bound.** The server-unreachable branch does `i=$((i - 1))`, cancelled by the
  `i=$((i + 1))` at the bottom; `fails` is reset by any successful pass, so an alternating
  fail/succeed pattern looped forever. Adversarial review ran it with `PASSES=1` and got 20 passes.
  There is now an absolute `ATTEMPT_CAP` that nothing resets.
- **`gate_clear` fired on a lobby spawn.** It grepped `"spawned as"`, which `session.ts` prints the
  moment `awaitFirstSpawn` returns — *before* `ensureInWorld`, and a lobby sends the same health
  packet. It now keys on the join assessment's `verdict: world (`.
- **Gate-file corruption**, three cases, all of which made `gate_status` answer *wrongly* rather than
  fail: a zero-byte file read as **sidelined forever with no URL**; an all-digit-but-huge value made
  `[` abort so a gated bot reported as fine; a spaceless file defeated field extraction because `cut`
  without `-s` echoes the whole line into every field. All four fixes have tests, all proven.
- **`LOGIN_COOLDOWN_S` default 300 → 60**, with the measurement written into the file so nobody
  reinstates it on the old assumption. See `POSTMORTEM.md` §3: tripling the login rate did not raise
  the gate rate.

---

## What adversarial review found, and it was worth running

Five adversaries plus a refutation pass, all reproducing by running code. **Seven real defects, most of
them mine, and two were introduced by this very refactor.** All are fixed; the numbers below are the
adversary's own measurements.

**The two the refactor caused.** Both come from the same root: `process.exit` never returns, so code
after it was unreachable *by construction*. Handing that decision to the caller made it live.

- **The watchers fell through into the recovery they had just given up on.** Simulated over one hour:
  `watchWater` called `onFatal(5)` **596 times** and sent **596 `/home` chats after the first fatal**;
  `watchStranded` called `onFatal(6)` **755 times** and sent 29 `/home` commands *inside limbo* — a
  dimension its own comment says `/home` cannot escape. At ~10 chat commands a minute that is a mute
  on 6b6t, plus ~800 error lines an hour in the log exactly when it most needs reading. Every fatal
  branch now stops its interval and returns.
- **A hung pass became unbounded.** Every guard in the loop — `alive()`, `fatal()`, the deadline,
  `maxPasses` — is read *above* the `await pass()`. Previously `watchStall` killed the process at ten
  minutes and the shell recycled it; afterwards the watchdog set its code and nothing consumed it,
  because the pass never returns. `build-phase.sh` pipes the pass with no `timeout`, so the bot would
  go silent until `PHASE_CAP_S` at an hour. The await now races an abort signal.

**Three more in code I wrote today.**

- `??` catches only `undefined`, so `PASS_BUDGET_S=45m` became NaN, every bound stopped firing at once,
  and the loop hot-spun **200,000 times in 1.5 seconds**. `PASS_MAX=` (empty) gave 0 and ran *zero*
  passes while logging "stopping cleanly". Now validated as a positive finite number.
- **The event-loop yield was conditional**, and `PASS_GAP_S=0` is the obvious throughput setting. At
  gap 0, 200 passes fired **no** timers, immediates or IO callbacks — meaning `session.closed` could
  never resolve and `ctx.alive()` was *structurally* incapable of noticing a dead session, which is
  the exact thing `attach()` exists to do. The yield is now unconditional.
- **The cooldown change had a second role I missed.** `LOGIN_COOLDOWN_S` also paces the
  connection-failure backoff, and the abort is a *count* (20), not a duration — so 300→60 quietly cut
  the 6b6t restart the fleet can ride out from ~100 minutes to ~20. The longest real streak in the
  logs is 16 of 20, already in the 60s era: four failures from every bot exiting mid-phase. The
  backoff is now its own `CONNECT_BACKOFF_S`, defaulting to 300.

**Two in the tests, which is the pattern this project keeps repeating.**

- **`verify-connect-exit.mjs` passed 8/8 with no server at all.** Closing the stub right after
  `listen()` still gave "all checks passed", because the child reports its rejection from a bare
  `catch` and any throw satisfies it — including `ECONNREFUSED`. This is precisely the failure that
  file's own header describes having suffered once and believed fixed. It now asserts a TCP connection
  actually arrived.
- **The completion policy was not pinned.** Relaxing `todo === 0` to `todo <= 0` — the kind of edit
  that looks like tidying — passed the entire suite, while turning every *unknown* count (`NO_COUNTS`
  uses `-1`) into "this slice is clear, log off". Three assertions now cover `-1`, `NaN`, and a driver
  that omits the field.

One claim was **downgraded rather than fixed**: three reviewers filed "the drivers do not call
`runPasses`" as their top finding. That is a documented deliberate stop, not a defect — see below.

---

## NOT shipped, deliberately

### Chest spot-batching — the single highest-value change, and it is blocked on a measurement

Today `standingSpotsFor` is called **per pair**, then `moveTo` — one walk per chest pair, 3,007 walk
events in the chest logs alone. Batching (choose a standing spot, place everything reachable from it)
was modelled at **2.03×**.

It is not shipped, and this is the right call:

- **The 2.03× is a model, not a measurement.** It is a bound on walk events under an assumed
  "frontier" world model, not a replay of the real world.
- It **decouples the pair loop's `index` from seven load-bearing uses** — the work limit, four
  "remaining" calculations, the `% 25` prune/gear cadence and the `% 5` elytra check — and turns
  per-pair supply, health and displacement guards into per-batch ones.
- It needs a reverse spot→pairs index that does not exist.
- **There is no offline test that would catch it being subtly wrong**, and the operator cannot test
  live. A batching bug does not crash; it silently places fewer chests and looks healthy.

**What unblocks it:** dump the real `classified` array (cell → verdict) to JSON at the end of one live
pass, replay the batching geometry against that snapshot offline, and confirm the real coverage number.
Then it is a measured change with a fixture behind it.

### Driver conversion to `runPasses` — foundation landed, wiring not done

`passloop.ts`, `shard.ts` and the watcher changes are the foundation, and they are green. **The three
drivers do not call `runPasses` yet.** Converting them means restructuring 1,000–2,000-line functions
to split per-process setup from per-pass work, and the plan (below) lists the specific traps. I stopped
here rather than leave a half-converted driver that cannot be tested live.

**This means there is no throughput gain yet.** The foundation is proven; the wiring is the remaining
work, and it is ordered and documented below.

### Also deliberately not done, each for a stated reason

- **Do not delete the hopper flight block.** It is already dead in production (`HOPPER_FLY=0`; zero of
  49 hopper logs contain "placed from a hover"), so deleting it buys nothing and costs the ferry and
  the airborne escape, which are worth keeping as session-scoped rescues.
- **Do not unify the 0.4 / 0.5 reach allowances.** They are not drift. A chest placer picks its own
  reference face; a hopper's face is dictated by the schematic. A helper taking `reach` instead of a
  net `budget` would have to know each caller's allowance — which is precisely the number that drifts.
- **Do not reconnect inside the loop.** Coming back is a fresh process's job. A reconnect path inside
  the loop is the one path exercised only after a failure.
- **Do not re-read env per pass.** A process's environment cannot change under it. One process, one
  phase, one band.
- **Do not reword the supervisor's `probe()` greps** until the `PASS` line has been live for a phase —
  they parse the same dry-run phrasings, and changing both at once makes every phase report UNVERIFIED.

---

## The remaining work, in order

Each lands green before the next. Full detail is in the scout plan (see "Where the plan is" below).

1. **`hoppers.ts` → `runPasses`.** Convert this one first: it is the least drifted driver and its
   flight path is inert in production, so the conversion touches the fewest live code paths. Setup is
   already cleanly separated (`:147–232`); the pass body is `:235–907`. `beforePass` must reset
   `forgiveSealedHome()`, `gearState = newGearState()`, `rehomedThisPass`, and the per-pass tallies —
   while keeping `recoveries`/`displacements` **session**-scoped.
2. **`src/spots.ts`** — move `standingSpotsFor` out of `chests.ts`, generalised to a cell list, and
   have hoppers adopt it. This fixes the **70 stragglers** (32 at L4, 19 at L7, 19 at L8) that all log
   *"flew there and it was still out of reach"* — hoppers is flight-only and never got the walking
   spot search that took chest layer 4 from 0/8 to 8/8. **Repoint `verify-spotrank.mjs` and
   `verify-spotsearch.mjs` in the same commit**, or both pass vacuously — which is the exact failure
   `verify-spotrank.mjs`'s own header documents.
3. **`blocks.ts` → `runPasses`.** One thing must not move: the band filter splices `planned` **in
   place**. Re-running it per pass over a hoisted array narrows the work list every iteration until it
   is empty, and the pass then reports "this band is done" and returns success. The fleet goes quiet
   and every log line reads healthy.
4. **`chests.ts` → `runPasses`** — riskiest, last. It needs setup *moved up* (the death handler, the
   `HoverPilot`, the gear state and the `ChestPlacer` are currently constructed mid-function, so a loop
   would leak a listener and build N pilots per session), a **mandatory `placer.invalidate()` at the
   top of every pass** (a lost sneak latch silently produces singles instead of doubles — the one
   defect this subsystem exists to prevent), and the min-loaded chunk gate it has never had.
5. **Then** the batching measurement above.

---

## Where the plan is

The full scout plan — five parallel readers over each driver, the shell and the risk surface, then a
synthesis — is at:

```
C:\Users\hellj\AppData\Local\Temp\claude\C--Users-hellj\536c190b-1fbc-447a-902b-65689850e5fd\tasks\wjx2xq6vj.output
```

It carries exact line ranges, what goes stale across iterations, every `return` and what it means,
reader disagreements with a resolution for each, and the claims that are still inferred rather than
verified. That temp directory is not permanent — copy it into the repo if this work is picked up.

---

## State

```
StashBuilder bots            0
supervisor / phase shells    0
scheduled tasks / services   none
recurring watch jobs         none
MelonBank                    4 processes, untouched throughout
npm test                     passing (exit 0), 28 verifiers, 1,234 checks
src/ and dist/               in sync, typecheck clean
git                          still not a repository — nothing published, by design
```

Nothing in this session connected to 6b6t.
