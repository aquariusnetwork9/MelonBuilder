# StashBuilder — Post-mortem and archive

**Archived 2026-08-14 by operator decision.** Not a git repository, never published, not going to GitHub.
The accounts have been released to the MelonBank chunk-loader project (see `HANDOVER.md`).

**The operator's verdict, verbatim:**

> "we built a working stash building system in the sense that it DOES place chests, hoppers, a floor
> and will move around a large stash area. We did validate packet control fly to some degree, although
> we never solved the near-block damage or rubberbanding (I suspect tick timing issues) My largest
> complaint on this, and the more important detail in my opinion: It isn't fast enough."

That verdict is correct, and the numbers below support it. What the numbers also show is that the
throughput ceiling was **not** where anyone thought it was — including in the previous draft of this
document. Section 3 is the part worth reading if this is ever picked up again.

---

## 1. What was delivered

**Built and verified in the world** (verified = the supervisor's own independent re-probe, never a
bot's own claim):

| layers | state |
|---|---|
| 0–3 | complete |
| 4 | complete except 32 hoppers |
| 5, 6 | complete |
| 7 | complete except 19 hoppers |
| 8 | complete except 19 hoppers |
| 9 | chests 169 of 478 pairs, hoppers untouched |
| 10–21 | untouched |
| 22–26 (ceiling) | untouched, last by design |

Roughly **9 of 22 storage layers**, about **50% of the site by placement count** — 13,000-odd of
26,478 chest and hopper placements, plus floors, walkways and ladders.

**The software worked.** It places chests, hoppers, floors and ladders; it walks a large stash;
it restocks from shulkers; it climbs the operator's ladder spines to catwalks and places from them.
Layer 8 went 478 pairs → VERIFIED COMPLETE in a single unattended stretch. The failure is throughput,
not capability.

---

## 2. The measured numbers

From `logs/disconnects.jsonl` — 1,357 real session records over **29.5 hours** of recorded operation.

```
sessions                        1,357
reached the world                 934  (69%)
total in-world time            40.0 bot-hours
median in-world session            94 s
median warmup, spawn -> first cell attempt   54 s

why sessions ended
  our own clean stop            1,006  (74%)
  network / server drop           229  (17%)
  "already online" (self-inflicted) 49   (4%)
  verification gate                45   (3%)
  other kick                       28   (2%)
```

**Duty cycle: about 19%.** Seven bots across 29.5 hours is ~206 bot-hours of wall clock; 40 of those
were spent standing in the world. The rest was logging in, escaping the lobby, `/home`, waiting for
chunks, walking to the site, logging out, and waiting out the login cooldown.

**Final measured rate: 282 placements/hour** (2,219 placements between 07:57Z and 15:50Z on
2026-08-14, counted only from unambiguous before→after supervisor probes). At that rate a full
26,478-placement site is **3.9 days of continuous, unattended, trouble-free running** — and the upper
layers are harder than the ones that produced this rate.

The 74% clean-stop figure settles an argument that ran for two days: **the code was not the source of
the instability.** Only 17% of sessions died to the network or the server, and only 4% to a kick we
caused ourselves.

---

## 3. The finding that matters, and it contradicts the previous post-mortem

The previous draft of this document said:

> "`LOGIN_COOLDOWN_S=300` means each bot places for 60–90s and then waits 5 minutes … Nobody ever
> measured whether a shorter cooldown would actually have triggered more gates — that assumption went
> unexamined for the whole project and it is the single largest lever on delivery time."

It has now been measured, because the cooldown was cut from 300s to 60s at 04:55:45Z on 2026-08-14
and there are 10.9 hours of data on each side:

```
                logins   over    gates   % of logins   gates/hour   logins/hour
cooldown 300s      476   18.7h      30       6.30%         1.61          26
cooldown  60s      881   10.9h      15       1.70%         1.38          81
```

**Tripling the login rate did not increase the gate rate.** Gates per hour went slightly *down*
(1.61 → 1.38) and gates per login fell by 73%. Verification gates on 6b6t are not driven by how often
an account logs in.

The 5-minute cooldown was the single largest constraint on delivery time. It was imposed defensively
after four accounts were gated at once, it cost roughly 5x wall-clock for the life of the project, and
the measurement says it was buying nothing.

**Caveat, stated plainly so nobody over-reads this:** the two windows are not a controlled experiment.
Dedicated per-account residential egress was rolled out during this period, and the 60s window is also
the window in which the pre-spawn teardown bug was fixed. Either could have suppressed gates
independently. What the data does establish is the *direction*: at 3.1x the login rate, gates per hour
did not rise. Nothing supports the cooldown as a gate-prevention mechanism.

**The corollary is the real lesson.** With a 19% duty cycle, a 94-second median session and a
54-second warmup before the first cell is even attempted, the bottleneck was never placement speed —
placement is about 4s per pair. The architecture spent most of its life logging in and walking to
work. **The fix, if this is ever revisited, is persistent sessions**: stay connected, keep building,
and stop paying the login-and-walk tax hundreds of times an hour. That is a change to the session
model, not to the builder, and the builder is the part that already works.

---

## 4. Why it took as long as it did

The bots were rarely the problem. **The failure was diagnostic: a high error rate in working out *why*
something was broken**, which turned single-day problems into multi-day ones. All five patterns are
evidenced.

### 4.1 Inference presented as measurement

The most expensive pattern. A number was read, a causal story built on it, and the story reported with
confidence before checking what the number meant.

- `placerDistance` is a **pre-walk** distance; it was read as post-walk. An entire theory was built,
  reported, and was wrong. The data that killed it had already been collected.
- The placer's threshold is **4.5**, measured eye → clicked solution; it was quoted as 4.0 for hours,
  including in a written issue log. 4.0 is the diagnostic's own conservative number.
- `nearestUsable` is an object; it was tested with `typeof x === 'number'`, so 155 records that all had
  the field were reported as "absent".
- 45 minutes of watcher silence was read as "waiting". It meant the probe could never succeed.
- Bot counts were reported as zero twice, because `ps -ef | grep` under Git Bash cannot see
  Windows-native node processes.

### 4.2 Tests that passed while the thing they checked was broken

Seven instances. That is systemic, not bad luck. **A test that confirms the author's design is not a
test.**

- `verify-ladders` exercised a pure function while the delivery path was broken.
- A race-detection regex could not span nested parentheses — **three times**, including after it was
  written into a memory file.
- Invariant 7 modelled an idealised standing spot and certified a layer that then failed 100%.
- `verify-spotrank.mjs` located its target with `indexOf('function standingSpotFor')`. A rename made
  that return −1 and the suite reported **three passes against an empty string**.
- The proof that a test "fails on the broken code" was itself void: the revert script was Python,
  Python is not installed here, the revert silently never ran, and the *fixed* code was re-tested and
  reported as the failing case.
- `verify-gatepolicy.mjs` claimed to guard the shard denominator and the launch loop. Adversarial
  review mutated both and **5 of 12 mutations passed clean**.
- `verify-connect-exit.mjs` scored a *crashing* child as a pass, and its first stub server hung up on
  the client — which made the bug it was written for undetectable.

### 4.3 Hand-rolling what already existed

- The resume watcher probed `play.6b6t.org:25565` with a raw `net.connect`. That host is **SRV-only**,
  so the probe returned `ENOTFOUND` unconditionally and polled for 45 minutes while the server was up
  with 318 players. `src/fleet/target.ts` already existed to solve exactly this, with a comment saying so.
- A diagnostic run without `STASH_BUILD_FILE` loaded the **19k** site instead of the 10k, reported
  "kicked to limbo", and burned two logins on a false alarm. Then the same mistake again with
  `CHEST_LAYERS` omitted.
- A whole second verification-gate store (`logs/gates/`) was built without noticing
  `src/fleet/authgate.ts` and `.auth-gates.json` already existed. Third occurrence of this pattern.

### 4.4 Fixes that were worse than the bug

- The first standing-spot fix ranked purely by reach margin, which selects a spot on the already-built
  layer that nothing can walk to. It converted "walk succeeds, placer refuses" into "walk cannot
  path" — still zero placed, now costing 4s of A* plus a 45s walk deadline per cell. Caught by
  adversarial review, not by the author, and only *after* the author had measured the change and
  believed it, because the measurement exercised a different code path.
- "Ruthless" tuning (`CHEST_THINK_MS=20000`, 6 attempts, 90s deadline) turned 24-second failures into
  9-minute grinds.
- The pre-spawn teardown fix was shipped, tested, and **incomplete** — it removed an unbounded strand
  and left a 30-second one. Only found because the test was written before the fix was believed.

### 4.5 Sibling code paths

Fixing one driver and not its two siblings recurred throughout. `hoppers.ts` still has none of the
standing-spot work at archive time — it flies, and its remaining cells log "flew there and it was still
out of reach". `blocks.ts` and `hoppers.ts` still shard with `ceil()` so tail shards get nothing, which
`chests.ts` was fixed for and they were not.

---

## 5. Technical findings worth keeping

Verified, and the expensive part to rediscover.

1. **6b6t placement reach is 4.5**, measured eye → *clicked solution*, not block centre.
2. **A standing-spot search measured from the target must be deep enough to see the ground.** Sweeping
   `dy -2..+2` around the chest misses the floor from layer 4 up. Measured 1% → 59% hit rate.
3. **Rank standing spots by reach margin, not distance to the bot** — distance-to-bot always picks the
   zero-margin spot at the edge of the envelope, and `GoalNear(spot, 1)` is satisfied on *entering* the
   radius, giving back up to a block. Measured 0/8 → 8/8.
4. **Margin alone is not enough** — filter by what a bot on foot can actually reach, with a fallback so
   the filter can only reorder, never subtract.
5. **`ladder` has `boundingBox: 'block'`** on 1.20.1. Any flood using solidity as "wall" reads ladder
   shafts as solid columns and rungs as floors. mineflayer-pathfinder models it correctly; vine is
   deliberately excluded from its climbables — do not add it.
6. **A route flood must use the caller's own drop bound**, or it declares a bot on a finished bank
   stranded and silently disables the route filter.
7. **`play.6b6t.org` is SRV-only.** Resolve `_minecraft._tcp.` first.
8. **A verification gate is not an outage.** Its message begins "could not connect: … must be
   verified", so it matches the server-unreachable retry branch. One gated account held a layer open
   for 34 minutes.
9. **The LADDERS schematic is not additive** — it *removes* 523 quartz and 15 sea lanterns to carve the
   shafts. Repointing the site file mid-build would orphan 538 placed blocks as strays.
10. **Flight is not a usable fallback on 6b6t** — constant rubberbanding, never solved, suspected tick
    timing. Walking is the only viable mode, which makes ladder and catwalk access load-bearing.
11. **A pre-spawn kick leaks the whole mineflayer client.** `connect()` rejects, the driver returns an
    exit code, and the socket stays open with nothing to close it — node never drains. One gated
    account idled the fleet 44 minutes. Also: `Client.end()` arms a **30s ref'd timer**
    (`client.js:205`), so even `bot.quit()` pins the loop; and when the socket does not exist yet — the
    SOCKS window, which is 6 of 7 accounts — `end()` arms nothing, the teardown no-ops, and the tunnel
    later attaches a live socket to a dead client that nothing will ever close.
12. **Verification gates are not rate-driven.** See §3.

---

## 6. What worked

- **Adversarial review.** The only reliable error-catcher in the project, start to finish. It killed a
  fix the author had measured and believed, by reconstructing the world from the schematic and
  replaying the real selection code — reproducing a recorded `placerDistance` of 5.0049 to three
  decimals. In the final round two agents produced 14 confirmed defects with running repros, including
  two fleet-stoppers in code shipped an hour earlier, and correctly downgraded several of their own
  claims.
- **Structured blocker instrumentation.** Once every refusal logged a coordinate, the six faces, every
  candidate spot with its failing test, and whether a route existed, diagnosis went from guesswork to
  reading. It should have existed on day one.
- **Independent re-probes.** The supervisor re-probing after each phase, rather than trusting a bot's
  "phase done", is what made VERIFIED COMPLETE mean anything.
- **Disconnect attribution.** One JSON line per disconnect for every bot ended a two-day argument about
  whether the code caused the instability. It did not.

---

## 7. Open and unresolved at archive

- **428 cells unreachable at layers 10 and 15** (16.5% each) per `verify-buildorder.mjs`; also 432 at
  L22, 624 at L25, 720 at L26. Identical at reach 4.0 and 4.5 and unchanged by the LADDERS schematic,
  so explained by neither. The run reached layer 10 but was archived before it could answer this.
- **`hoppers.ts` is flight-only** — none of the standing-spot work. Its stragglers (32 at L4, 19 at L7,
  19 at L8) all report "flew there and it was still out of reach".
- **Stuck detection is dead code.** `outstanding_from()` can never match a *live* pass, because the
  drivers only print "N outstanding" in dry mode. `prev` is never set, `stuck` never increments, and a
  bot that cannot place burns the whole `PHASE_CAP_S`.
- **`PASSES` is not a bound** — `i=$((i - 1))` in the connection-failure branch is cancelled by the
  increment at the bottom of the loop. Invoked with `PASSES=1`, it ran 20 passes.
- **The gate retry timer is inert when phases run long.** The schedule matches the operator's spec
  exactly (4 attempts, 3 cumulative waits, 180–300s jitter), but a gated bot rejoins at the next *phase
  boundary*, and phases run to an hour. Sidelining after 4 works regardless.
- **`gate_clear` fires on `"spawned as"`**, which is printed before `ensureInWorld` — so a lobby or
  limbo spawn clears strikes it should not.
- **D1 has no test.** The post-join reject path (`waitForTicks`) is fixed but guarded only by review;
  testing it needs a stub server that completes login and then goes quiet.
- **40k site leftovers**: 680 strays on levels 8/12/16, 84 on level 1.
- **Near-block damage and rubberbanding under packet flight** — never solved. Operator suspects tick
  timing.

---

## 8. If this is ever picked up again

**Fix the session model before anything else.** 19% duty cycle, 94-second sessions, 54-second warmup.
Persistent connections that stay in the world and keep building would be worth more than every
placement optimisation in this repo combined. The cooldown that forced this pattern has now been
measured and does not do what it was there for (§3).

**Do not rewrite it in Python.** There is no equivalent of mineflayer + prismarine + pathfinder; that
means writing the physics and the pathfinder, which are the parts that were never broken.

**The credible alternative is AquariusProxy** (`C:\Users\hellj\ZenithProxy`, a ZenithProxy fork): a
headless protocol-level client with a `ChunkCache` and a full Baritone port at
`com.aquarius.feature.pathfinder`, ~512Mi per bot against 1.5–2.5GB for Baritone-in-a-client, and it
already has a `LitematicaBuilder`. **That module is an untested first cut** — treat a migration as
"port, then rediscover every trap in §5", not "adopt a working builder". The hard part that carries
over is the field knowledge, not the code.

**Keep the adversarial review.** It was the only thing that reliably caught bad work, including work
that had been measured and believed.

---

## 9. State at archive

```
StashBuilder bots            0
supervisor / phase shells    0
scheduled tasks / services   none
recurring watch job          cancelled
MelonBank                    4 processes, untouched throughout
npm test                     passing (exit 0)
src/ and dist/               in sync, typecheck clean
git                          not a repository — nothing to publish, by design
```

Work in the world is intact. Nothing was rolled back or removed.

The final day's fixes are in the tree: margin-ranked spot selection with routability filtering and
retry, the ladder-aware route flood, the SRV-aware server probe, the gate-vs-outage split, the
verification-gate retry and sideline policy, and the session teardown work. Six verifiers were added;
`verify-routable.mjs`, `verify-gatepolicy.mjs` and `verify-connect-exit.mjs` are the behavioural ones —
they call the real code against stub worlds with controls that fail. They are the model the rest of
the suite should have followed.
