#!/bin/sh
# One phase, one bot, one layer: PHASE ACCOUNT SHARD LAYER [PASSES]
#
#   PHASE   blocks | chests | hoppers | ladders
#   LAYER   a single schematic layer, or a band like 22-26
#
# Exits 0 when this bot's shard is done — or when it is provably stuck, which is the point of this
# rewrite.
#
# FIX: A BOT THAT PLACES NOTHING USED TO RETRY FORTY TIMES.
#
# The old loop keyed everything off the exit code, and the exit codes do not mean what the loop
# assumed. Exit 5 is "the whole site read as unloaded"; a pass that completes normally having placed
# NOTHING — every remaining cell out of reach — exits the same way a productive pass does, so `quiet`
# never incremented and the loop simply ran again. Measured on 2026-08-13: two bots, two unreachable
# hopper cells, ten identical passes each, the full 1500s phase cap burned while five idle bots waited
# and 480 chest pairs sat behind them.
#
# So progress is measured directly instead of inferred. Each driver prints how much work it has left
# ("N block(s) outstanding", "N hopper(s) outstanding", "N pair(s) need work"); if that number does
# not move for STUCK_PASSES consecutive passes, this bot cannot fix it by trying again. It exits 0 and
# leaves the cells to the end-of-build sweep, which re-probes everything anyway.
set -u
PHASE="$1"; ACCOUNT="$2"; SHARD="$3"; LAYER="$4"; PASSES="${5:-40}"

# Gate policy lives in one place so this script and the supervisor cannot disagree about who is
# allowed to log in. See scripts/gatestate.sh for the operator's spec and why the waiting happens
# between phases rather than inside one.
. "$(dirname "$0")/gatestate.sh"

STASH_BUILD_FILE="${STASH_BUILD_FILE:-sites/melonbank-stash-10k-west.build.json}"
export STASH_BUILD_FILE
[ -n "${BUILD_SCHEMATIC:-}" ] && export BUILD_SCHEMATIC
[ -n "${FLEET_FORCE_DIRECT:-}" ] && export FLEET_FORCE_DIRECT

# How many passes with an UNCHANGED outstanding count before this bot gives up on the rest.
STUCK_PASSES="${STUCK_PASSES:-3}"

# THE GAP BETWEEN A DISCONNECT AND THE NEXT LOGIN. Operator, 2026-08-13: "stagger the bot logins to
# be at least 5 minutes from each disconnect. I know it'll take longer, but let's not trigger
# verification more than we already do."
#
# Every join is a chance to be flagged. 6b6t's verification gate fires on the JOIN, not on anything
# the bot does afterwards, and today four accounts were locked out at once and had to be cleared by
# hand through their own proxies. The old 15s inter-pass sleep meant a bot could join four times a
# minute when a layer was nearly empty — reconnect pressure that bought nothing, because there were
# only a handful of cells left to place anyway.
#
# So passes are paced, not raced. This costs wall-clock and buys the thing that has actually been
# stopping us.
# THE 5-MINUTE COOLDOWN WAS MEASURED, AND IT WAS NOT DOING ITS JOB.
#
# It was imposed defensively after four accounts were gated at once, on the assumption that logging in
# often is what triggers 6b6t's verification. It cost roughly 5x wall-clock for the life of the
# project — a ~19% duty cycle — and nobody had ever tested the assumption.
#
# It was finally tested on 2026-08-14, because the cooldown was cut from 300s to 60s mid-run and there
# are ~11 hours of data on each side (1,357 sessions in logs/disconnects.jsonl):
#
#     cooldown 300s :  476 logins over 18.7h,  30 gates = 6.30% of logins, 1.61 gates/hour, 26 logins/h
#     cooldown  60s :  881 logins over 10.9h,  15 gates = 1.70% of logins, 1.38 gates/hour, 81 logins/h
#
# Tripling the login rate did not raise the gate rate — gates per HOUR went slightly DOWN. Gates are
# not driven by login frequency. (Confounded: dedicated per-account residential IPs and a session
# teardown fix both landed in the same window. The direction is solid; the exact size is not.)
#
# So this is no longer a gate defence. It is only what it should always have been: the gap the SERVER
# needs to drop a previous session before the same account may log in again, which is what the
# "A user with this username is already online!" kick is really about.
LOGIN_COOLDOWN_S="${LOGIN_COOLDOWN_S:-60}"

case "$PHASE" in
  blocks|chests|hoppers|ladders) ;;
  *) echo "phase must be blocks, chests, hoppers or ladders" >&2; exit 2 ;;
esac

run_pass() {
  case "$PHASE" in
    blocks)
      BLOCK_SHARD="$SHARD" BLOCK_MIN_LAYER="${LAYER%%-*}" BLOCK_MAX_LAYER="${LAYER##*-}" \
      BLOCK_FLY=0 SUPPLY_DROP_SURPLUS=1 BLOCK_BAG_STACKS="${BLOCK_BAG_STACKS:-14}" \
      npm run blocks -- "$ACCOUNT" 2>&1
      ;;
    ladders)
      # One material, from its own chest (BLOCK_CHEST_LADDER in .env). Surplus shedding is OFF: a
      # ladder is not quartz and the surplus rule would drop the stack on the floor.
      BLOCK_ITEM=ladder BLOCK_SHARD="$SHARD" \
      BLOCK_MIN_LAYER="${LAYER%%-*}" BLOCK_MAX_LAYER="${LAYER##*-}" \
      BLOCK_FLY=0 SUPPLY_DROP_SURPLUS=0 BLOCK_BAG_STACKS="${BLOCK_BAG_STACKS:-4}" \
      npm run blocks -- "$ACCOUNT" 2>&1
      ;;
    chests)
      CHEST_SHARD="$SHARD" CHEST_LAYERS="$LAYER" CHEST_FLY=0 \
      CHEST_BAG_STACKS="${CHEST_BAG_STACKS:-14}" \
      npm run chests -- "$ACCOUNT" 2>&1
      ;;
    hoppers)
      HOPPER_SHARD="$SHARD" HOPPER_LAYERS="$LAYER" HOPPER_FLY=0 \
      HOPPER_BAG_STACKS="${HOPPER_BAG_STACKS:-21}" \
      npm run hoppers -- "$ACCOUNT" 2>&1
      ;;
  esac
}

# The layer-banded remaining-work number this pass reported, or empty if it never got far enough.
# Each driver words it differently; the unbanded "missing:" total is deliberately NOT used because it
# counts the whole site and would never reach zero for one layer.
outstanding_from() {
  left=$(grep -oE "[0-9]+ (block|hopper)\(s\) outstanding" "$1" | tail -1 | grep -oE "^[0-9]+")
  [ -z "$left" ] && left=$(grep -oE "[0-9]+ pair\(s\) need work" "$1" | tail -1 | grep -oE "^[0-9]+")
  echo "$left"
}

# How much THIS WHOLE LAYER has left, across every bot — not just this bot's slice.
#   blocks : "layers 3..3 only — 4 of 80 cell(s)"
#   chests : "CHEST_LAYERS=3-3 — 480 of 10080 pair(s)"
#   hoppers: "HOPPER_LAYERS=3-3 — 29 of 9122 hopper(s)"
layer_left() {
  grep -oE "(layers [0-9]+\.\.[a-z0-9]+ only|(CHEST|HOPPER)_LAYERS=[0-9-]+) — [0-9]+ of" "$1" \
    | tail -1 | grep -oE "[0-9]+ of$" | grep -oE "^[0-9]+"
}

# How much of it was handed to THIS bot.
#   "BLOCK_SHARD=3/7 — 0 of 4 block(s) remaining"
shard_left() {
  grep -oE "(BLOCK|CHEST|HOPPER)_SHARD=[0-9]+/[0-9]+ — [0-9]+ of" "$1" \
    | tail -1 | grep -oE "[0-9]+ of$" | grep -oE "^[0-9]+"
}

i=1
dry=0
fails=0
stuck=0
prev=""
tmp="logs/.pass-$PHASE-L$LAYER-$ACCOUNT.$$"

# PASSES DOES NOT BOUND THIS LOOP, AND IT LOOKS LIKE IT DOES.
#
# The server-unreachable branch does `i=$((i - 1))` so a failed connection does not burn a pass, and
# the bottom of the loop does `i=$((i + 1))`. The two cancel: on that branch `i` never advances. It
# reads as bounded by `fails`, but `fails` is reset to 0 by any successful pass, so an alternating
# fail/succeed pattern loops forever. Adversarial review invoked this with PASSES=1 and watched it run
# TWENTY passes.
#
# `i` keeps its "budget of real passes" meaning, which is worth having. This is a separate absolute
# backstop that nothing resets — it can only ever be hit by a loop that was never going to converge.
attempts=0
ATTEMPT_CAP=$((PASSES * 3 + 20))

while [ "$i" -le "$PASSES" ]; do
  attempts=$((attempts + 1))
  if [ "$attempts" -gt "$ATTEMPT_CAP" ]; then
    echo "$PHASE L$LAYER: $attempts iterations for a $PASSES-pass budget — not converging, stopping."
    rm -f "$tmp"
    exit 0
  fi
  echo "=== $PHASE L$LAYER pass $i/$PASSES ($ACCOUNT shard $SHARD) ==="
  # Read the OUTCOME out of the pass's own output rather than its exit code. The codes conflate
  # unrelated states — 5 is "the site read as unloaded", but a completed pass that placed nothing also
  # ends without a distinguishing code — and it was that conflation that let a stuck bot look busy.
  run_pass | tee "$tmp"
  echo "=== $PHASE L$LAYER pass $i finished ==="

  # Reaching the world is proof the account is not gated any more — and gates DO clear on their own
  # (bot_4, 2026-08-14: gated 06:07, spawning normally by 06:55, nothing done to it). Without
  # this the attempt counter only ever climbs and a recovered account carries old strikes forever.
  #
  # "spawned as" IS NOT THAT PROOF, though it reads like it. session.ts prints it the moment
  # awaitFirstSpawn returns, BEFORE ensureInWorld has run — and 'spawn' only means a health packet
  # arrived, which a lobby sends too (session.ts says so in its own comment). So an account that got no
  # further than the lobby, or that landed in limbo, was clearing its gate strikes.
  #
  # The join assessment's verdict is the real signal: it is written only after the world gate and the
  # arrival marker have both been satisfied.
  grep -qE "verdict: world \(" "$tmp" && gate_clear "$ACCOUNT"

  # A CLEAR SHARD IS NOT A REASON TO LEAVE.
  #
  # Operator, 2026-08-13: "I'd rather a bot start working on something rather than being idle, but
  # I'll accept an idle bot that stays logged in." Exiting here is neither — the loop ends, the
  # process ends, and the bot logs OFF, which is the one outcome they ruled out.
  #
  # And an empty shard is the NORMAL state near the end of a layer, not an unusual one. The driver
  # splits the REMAINING work n ways, so with 7 bots and 4 cells left, ceil(4/7)=1 and bots 5, 6 and 7
  # get nothing at all — three bots quitting the phase while work is still on the floor.
  #
  # So a bot whose slice is empty drops the shard and helps with whatever is left in the layer. It
  # only leaves when the LAYER is clear, which is the honest end of the phase for everyone.
  mine=$(shard_left "$tmp")
  layer=$(layer_left "$tmp")

  # A ZERO ONLY MEANS "DONE" IF THE BOT WAS LOOKING AT EVERYTHING.
  #
  # The two drivers apply their filters in OPPOSITE ORDERS, which this did not account for:
  #   blocks.ts : layer band first, then the shard   -> the band line is layer-wide
  #   chests.ts : shard first, then the layer band   -> the band line is SHARD-SCOPED
  # So on a chest pass, bot 7/7 with an empty slice printed "CHEST_LAYERS=4-4 — 0 of 0 pair(s)",
  # this read it as layer-wide, and the bot announced "the layer is clear" and logged off while 441
  # pairs were still outstanding. Which is precisely the behaviour the helper-mode change exists to
  # prevent, reintroduced by the change itself.
  #
  # A sharded bot can only ever speak for its own slice. Only an UNSHARDED pass (1/1), which
  # classifies the whole layer, is entitled to call the phase finished.
  if [ "${layer:-}" = "0" ] && [ "$SHARD" = "1/1" ]; then
    echo "$PHASE L$LAYER: the layer is clear — phase done"
    rm -f "$tmp"
    exit 0
  fi
  if { [ "${mine:-1}" = "0" ] || [ "${layer:-1}" = "0" ]; } && [ "$SHARD" != "1/1" ]; then
    echo "$PHASE L$LAYER: shard $SHARD reports nothing (shard-scoped) — dropping the shard to check the whole layer"
    SHARD="1/1"
    stuck=0
    prev=""
    i=$((i + 1))
    sleep "$LOGIN_COOLDOWN_S"
    continue
  fi

  now=$(outstanding_from "$tmp")
  if [ -n "$now" ]; then
    if [ "$now" = "0" ] && [ "${layer:-0}" = "0" ]; then
      echo "$PHASE L$LAYER: shard $SHARD is clear and so is the layer"
      rm -f "$tmp"
      exit 0
    fi
    if [ "$now" = "$prev" ]; then
      stuck=$((stuck + 1))
      echo "$PHASE L$LAYER: $now outstanding and unchanged for $stuck pass(es)"
      if [ "$stuck" -ge "$STUCK_PASSES" ]; then
        echo "$PHASE L$LAYER: $now cell(s) this bot cannot place — retrying identically will not help."
        echo "$PHASE L$LAYER: leaving them to the sweep."
        rm -f "$tmp"
        exit 0
      fi
    else
      stuck=0
    fi
    prev="$now"
  fi

  if grep -q "out of material" "$tmp"; then
    if [ "$dry" -ge 1 ]; then
      echo "$PHASE L$LAYER: out of material twice — stopping"
      rm -f "$tmp"
      exit 4
    fi
    dry=1; sleep "$LOGIN_COOLDOWN_S"
  elif grep -q "must be verified" "$tmp"; then
    # A GATE IS NOT AN OUTAGE. It never clears by waiting.
    #
    # 6b6t's verification message begins "could not connect: <account> must be verified before it can
    # join", so it matched the server-unreachable branch below and was retried as if it were a
    # restart: 20 backoffs at LOGIN_COOLDOWN_S apart. Measured 2026-08-13: bot_4 was gated at
    # 21:20 and its phase shell sat there while the other six bots finished at 21:25-21:32; the
    # supervisor waits for every bot before it re-probes, so ONE gated account held the whole layer
    # open for 34 minutes past the last real work, and the operator watched a "survey" that was not
    # running. Only a human with the link and the right exit IP can clear this, so say so and get out
    # of the way — the remaining bots still finish the phase.
    gate=$(grep -oE "https://\S+" "$tmp" | tail -1)
    echo "$PHASE L$LAYER: $ACCOUNT IS GATED. $gate"
    # Record it and LEAVE. The retry timer is enforced by the supervisor when it picks the roster for
    # the next phase, not by sleeping here — sleeping here is what held six working bots for 44
    # minutes on 2026-08-14. gate_record prints the schedule it just set.
    gate_record "$ACCOUNT" "$gate"
    rm -f "$tmp"
    exit 6
  elif grep -qE "could not connect|ETIMEDOUT|ECONNREFUSED|ECONNRESET" "$tmp"; then
    # The server, not us. Back off hard rather than burning the retry budget in a minute — 6b6t
    # restarts many times a day and a bot that spends its 20 retries during one restart is a bot that
    # sits out the rest of the phase for no reason.
    fails=$((fails + 1))
    if [ "$fails" -ge 20 ]; then
      echo "$PHASE L$LAYER: 20 connection failures — the server is not reachable; stopping"
      rm -f "$tmp"
      exit 1
    fi
    echo "$PHASE L$LAYER: cannot reach the server (failure $fails/20) — backing off"
    # NOT the login cooldown. This one sleep served two unrelated purposes, and cutting the cooldown
    # from 300s to 60s silently cut the outage the fleet can ride out with it: the abort at 20 is a
    # COUNT, not a duration, so 20x300s was ~100 minutes of 6b6t restart and 20x60s is ~20. The longest
    # real streak in the logs is 16 of 20, already in the 60s era — four failures from every bot
    # exiting mid-phase and the supervisor marching to the next layer having built nothing.
    i=$((i - 1)); sleep "${CONNECT_BACKOFF_S:-300}"
  else
    fails=0; dry=0; sleep "$LOGIN_COOLDOWN_S"
  fi
  i=$((i + 1))
done

rm -f "$tmp"
exit 0
