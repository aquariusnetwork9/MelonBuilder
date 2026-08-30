#!/bin/sh
# Build a site ONE LAYER AT A TIME, floor upward: chests, hoppers, blocks, then the ladders that hang
# on that layer's shaft. Ceiling last, by design.
#
# Operator's call, 2026-08-13: "none of this 'build the skeleton' nonsense". Layer by layer a bot is
# always standing on finished ground working at chest height, which is the one arrangement that has
# never stalled. The ceiling is last because roofing before the storage is in is how the 19k ended up
# with 1,264 hoppers sealed beyond reach.
#
# FIX: A PHASE THAT FAILED USED TO REPORT "fleet finished".
#
# `phase()` waited for the per-bot loops to exit and then declared success. But a loop exits for two
# very different reasons: its shard is done, or it gave up. On 2026-08-13 6b6t went unreachable
# mid-build; every loop burned its retry budget on ETIMEDOUT and quit; the supervisor printed
# "chests, layer 3: fleet finished" and moved on. The work was untouched. Nothing in the log said so.
#
# So a phase now RE-PROBES after its loops exit and reports what is actually left. Completion is
# something we verify, not something we infer from processes ending.
set -u
cd "$(dirname "$0")/.." || exit 1

BOTS="${TENK_BOTS:-bot_1 bot_2 bot_3 bot_4 bot_5 bot_6 bot_7}"
BUILD="${STASH_BUILD_FILE:-sites/melonbank-stash-10k-west.build.json}"
export STASH_BUILD_FILE="$BUILD"
export BUILD_SCHEMATIC="${BUILD_SCHEMATIC:-../out/schematics/MelonBank_stash_10k_walkways_LADDERS_cw90.litematic}"
# Every bot now has its own residential egress in fleet.json, so nothing is forced onto this
# machine's IP. Forcing would also put several accounts on one address, which is what 6b6t's per-IP
# concurrent-account limit kicks for.
FLEET_FORCE_DIRECT="${FLEET_FORCE_DIRECT:-none}"
export FLEET_FORCE_DIRECT

PROBE="${LAYER_PROBE_BOT:-bot_1}"
LADDER_BOT="${LADDER_BOT:-bot_1}"
LADDERS_ENABLED="${LADDERS_ENABLED:-1}"
# Sized against the login cooldown in build-phase.sh: a bot now waits LOGIN_COOLDOWN_S (default 300)
# between passes, so a 1500s cap gave it about four. Widened so pacing the logins does not silently
# turn into "every phase hits the cap half-finished".
PHASE_CAP_S="${PHASE_CAP_S:-3600}"
LADDER_CAP_S="${LADDER_CAP_S:-1200}"
# Seconds between starting one bot and the next. Spreads the joins so seven accounts never arrive at
# 6b6t inside the same few seconds — the pattern that gets a fleet flagged.
LAUNCH_STAGGER_S="${LAUNCH_STAGGER_S:-45}"
FIRST="${LAYER_FROM:-0}"
LAST="${LAYER_TO:-21}"
CEILING="${LAYER_CEILING:-22-26}"

. "$(dirname "$0")/gatestate.sh"

# WHO IS ALLOWED TO LOG IN THIS PHASE. Sets $ACTIVE and $n.
#
# Recomputed per phase rather than once at startup, because that is what makes a retry timer work: a
# bot that was cooling down when the last phase started is simply back in the list when the next one
# does, with no scheduler and nothing to wake up.
#
# THE SHARD SPLIT IS OVER $ACTIVE, NOT $BOTS. Sharding over the full roster would hand slice 4/7 to
# an account that never joins, and no other bot would ever look at those cells — the layer would come
# up "INCOMPLETE" every pass with nobody able to say which cells or why. A gated bot is not a bot
# with an empty shard; it is a bot that is not in the fleet right now.
active_roster() {
  ACTIVE=""
  n=0
  for b in $BOTS; do
    st=$(gate_status "$b")
    case "$st" in
      cooling*)
        echo "    $b: gated — sitting out, retries in $(( $(echo "$st" | cut -d' ' -f2) / 60 ))m" ;;
      sidelined*)
        echo "    $b: SIDELINED — verify $(echo "$st" | cut -d' ' -f2-) then: sh scripts/ungate.sh $b" ;;
      *)
        ACTIVE="$ACTIVE $b"; n=$((n + 1)) ;;
    esac
  done
}

# Killing a loop does not kill the bot it started — separate process trees. A survivor from a capped
# phase is still logged in when the next phase starts the same account, and 6b6t resolves that by
# kicking one of them: 22 "already online" disconnects in the log, every one self-inflicted.
kill_stray_bots() {
  powershell -NoProfile -Command \
    "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { \$_.CommandLine -match 'dist/index.js' } | ForEach-Object { Stop-Process -Id \$_.ProcessId -Force -ErrorAction SilentlyContinue }" \
    >/dev/null 2>&1 || true
}

# How much work is left, as one cheap dry login. Sets $LEFT ('' when the probe could not tell).
# A GATED PROBER READS AS A DEAD SERVER.
#
# Every phase decision hangs off one dry login by $PROBE. If that one account is gated, the probe
# fails to connect, `LEFT` comes back "unreachable", and the supervisor concludes 6b6t is down and
# waits 120s — per phase, per layer, forever, with six perfectly healthy bots idle. So the prober is
# whoever is actually able to log in. Falls back to $PROBE when everything is gated, so the failure
# is reported honestly rather than papered over.
prober() {
  case "$(gate_status "$PROBE")" in
    active) echo "$PROBE"; return 0 ;;
  esac
  for b in $BOTS; do
    case "$(gate_status "$b")" in
      active) echo "$b"; return 0 ;;
    esac
  done
  echo "$PROBE"
}

probe() {
  ph="$1"; layer="$2"
  tries=0
  while :; do
  tries=$((tries + 1))
  PROBE_AS=$(prober)
  [ "$PROBE_AS" = "$PROBE" ] || echo "    (probing as $PROBE_AS — $PROBE is gated)"
  case "$ph" in
    blocks)
      out=$(BLOCK_DRY=1 BLOCK_ANCHOR_UNCHECKED=1 BLOCK_MIN_LAYER="${layer%%-*}" BLOCK_MAX_LAYER="${layer##*-}" \
        timeout 240 npm run blocks -- "$PROBE_AS" 2>&1) ;;
    ladders)
      out=$(BLOCK_DRY=1 BLOCK_ANCHOR_UNCHECKED=1 BLOCK_ITEM=ladder \
        BLOCK_MIN_LAYER="${layer%%-*}" BLOCK_MAX_LAYER="${layer##*-}" \
        timeout 240 npm run blocks -- "$PROBE_AS" 2>&1) ;;
    chests)
      out=$(CHEST_DRY=1 CHEST_LAYERS="$layer" timeout 240 npm run chests -- "$PROBE_AS" 2>&1) ;;
    hoppers)
      out=$(HOPPER_DRY=1 HOPPER_LAYERS="$layer" timeout 240 npm run hoppers -- "$PROBE_AS" 2>&1) ;;
  esac
  # A GATED PROBER MUST RECORD ITS OWN GATE, OR THE POLICY NEVER SEES IT.
  #
  # This was a total-fleet stall, found by adversarial review before it fired. gate_record is only
  # called from build-phase.sh — and when the PROBER is gated, no phase ever launches, so no
  # build-phase.sh ever runs, so the gate is never recorded, so gate_status stays 'active', so
  # prober() hands back the same gated account next time. Meanwhile the gate message matches the
  # "could not connect" branch below and reads as SERVER UNREACHABLE: 120s, return, no fleet. That is
  # every phase of every layer, forever, six healthy bots idle, and a log that blames 6b6t.
  #
  # $PROBE and $LADDER_BOT default to the SAME account, so one gate took out both.
  if echo "$out" | grep -q "must be verified"; then
    gate_record "$PROBE_AS" "$(echo "$out" | grep -oE 'https://\S+' | tail -1)"
    # Now that it is on record, prober() will pick someone else. Bounded by the roster size so a
    # fleet that is gated end to end reports it instead of spinning.
    if [ "$tries" -lt 8 ]; then
      continue
    fi
    LEFT="unreachable"
    break
  fi

  LEFT=$(echo "$out" | grep -oE "[0-9]+ (block|hopper)\(s\) outstanding" | tail -1 | grep -oE "^[0-9]+")
  [ -z "$LEFT" ] && LEFT=$(echo "$out" | grep -oE "[0-9]+ pair\(s\) need work" | tail -1 | grep -oE "^[0-9]+")
  [ -z "$LEFT" ] && echo "$out" | grep -q "nothing to do" && LEFT=0
  # An unreachable server must not read as "no work" — that is how a whole layer gets skipped.
  if [ -z "$LEFT" ] && echo "$out" | grep -qE "ETIMEDOUT|could not connect|ECONNREFUSED"; then
    LEFT="unreachable"
  fi

  # A ZERO FROM A BOT THAT COULD NOT SEE THE SITE IS NOT A ZERO.
  #
  # The three drivers disagree about unloaded chunks: blocks counts them as work, but chests and
  # hoppers drop them from the work list entirely ("they are not in the work list" / "not in this
  # run's work"). So a probe run by an account whose chunks have not arrived reports a SMALLER number,
  # and a 0 makes phase() skip the layer with no bot ever looking at it. prober() substituting a
  # different account made this materially more likely — the substitute stands wherever its own /home
  # put it. Treat an unloaded-tainted zero as "go and check", which costs one pass and cannot lose a
  # layer. Anything non-zero already launches the fleet, so only the zero needs guarding.
  if [ "${LEFT:-}" = "0" ] && echo "$out" | grep -qE "not loaded: +[1-9]|[1-9][0-9]* pair\(s\) are in unloaded chunks"; then
    echo "    (probe read 0 but could not see part of the site — not trusting it)"
    LEFT="uncertain"
  fi
  break
  done
}

phase() {
  ph="$1"; layer="$2"
  probe "$ph" "$layer"
  echo "    probe: $ph layer $layer -> ${LEFT:-unknown} outstanding"
  if [ "${LEFT:-1}" = "unreachable" ]; then
    echo "--- $ph, layer $layer: SERVER UNREACHABLE — not committing the fleet, waiting 120s ---"
    sleep 120
    return 0
  fi
  if [ "${LEFT:-1}" = "0" ]; then
    echo "--- $ph, layer $layer: nothing outstanding, skipping the fleet ---"
    return 0
  fi

  if [ "$ph" = "ladders" ]; then
    # The ladder phase is one named bot, so its gate is the whole phase's gate.
    case "$(gate_status "$LADDER_BOT")" in
      active) : ;;
      *) echo "--- ladders, layer $layer: $LADDER_BOT is gated — skipping, the sweep will pick it up ---"
         return 0 ;;
    esac
    echo "--- ladders, layer $layer, 1 bot ($LADDER_BOT) ---"
    nohup sh scripts/build-phase.sh ladders "$LADDER_BOT" "1/1" "$layer" 12 \
      > "logs/ph-ladders-L$layer-$LADDER_BOT.log" 2>&1 &
    lp=$!
    waited=0
    while [ "$waited" -lt "$LADDER_CAP_S" ]; do
      kill -0 "$lp" 2>/dev/null || break
      sleep 15
      waited=$((waited + 15))
    done
    if kill -0 "$lp" 2>/dev/null; then
      echo "--- ladders, layer $layer: still going at the ${LADDER_CAP_S}s cap — moving on ---"
      kill "$lp" 2>/dev/null || true
      sleep 5
      kill_stray_bots
    fi
  else
    active_roster
    if [ "$n" -eq 0 ]; then
      # Not "complete" and not silent. Every account is gated, so no amount of waiting inside this
      # phase helps — but marching on through the layers placing nothing would look like progress.
      echo "--- $ph, layer $layer: EVERY ACCOUNT IS GATED OR SIDELINED — nothing can run, holding 300s ---"
      sleep 300
      return 0
    fi
    echo "--- $ph, layer $layer, $n bot(s) ---"
    i=0
    pids=""
    for account in $ACTIVE; do
      i=$((i + 1))
      nohup sh scripts/build-phase.sh "$ph" "$account" "$i/$n" "$layer" 40 \
        > "logs/ph-$ph-L$layer-$account.log" 2>&1 &
      pids="$pids $!"
      sleep "$LAUNCH_STAGGER_S"
    done

    # `ps -W` cannot see these under Git bash — it reports 0 for a running loop, and a detector that
    # always says "none left" skips every phase instantly. kill -0 asks the kernel.
    waited=0
    alive=0
    while [ "$waited" -lt "$PHASE_CAP_S" ]; do
      alive=0
      for p in $pids; do
        kill -0 "$p" 2>/dev/null && alive=$((alive + 1))
      done
      [ "$alive" -eq 0 ] && break
      sleep 20
      waited=$((waited + 20))
    done

    if [ "$alive" -gt 0 ]; then
      echo "--- $ph, layer $layer: ${alive} bot(s) still going at the ${PHASE_CAP_S}s cap ---"
      for p in $pids; do kill "$p" 2>/dev/null || true; done
      sleep 5
      kill_stray_bots
    fi
  fi

  # VERIFY, DO NOT INFER. The loops have exited; that says nothing about whether the work is done.
  probe "$ph" "$layer"
  case "${LEFT:-unknown}" in
    0)           echo "--- $ph, layer $layer: VERIFIED COMPLETE ---" ;;
    unreachable) echo "--- $ph, layer $layer: UNVERIFIED — server unreachable at the re-probe ---" ;;
    unknown)     echo "--- $ph, layer $layer: UNVERIFIED — the probe could not read the site ---" ;;
    uncertain)   echo "--- $ph, layer $layer: UNVERIFIED — the probe read 0 but could not see the whole site ---" ;;
    *)           echo "--- $ph, layer $layer: INCOMPLETE — $LEFT still outstanding, left for the sweep ---" ;;
  esac
}

for layer in $(seq "$FIRST" "$LAST"); do
  echo "================ LAYER $layer ================"
  phase chests "$layer"
  phase hoppers "$layer"
  phase blocks "$layer"
  [ "$LADDERS_ENABLED" = "1" ] && phase ladders "$layer"
  echo "================ LAYER $layer DONE ================"
done

echo "================ SWEEP: anything the caps left behind ================"
for layer in $(seq "$FIRST" "$LAST"); do
  phase chests "$layer"
  phase hoppers "$layer"
  phase blocks "$layer"
  [ "$LADDERS_ENABLED" = "1" ] && phase ladders "$layer"
done

echo "================ CEILING $CEILING (last, by design) ================"
phase blocks "$CEILING"
echo "================ SITE COMPLETE ================"
