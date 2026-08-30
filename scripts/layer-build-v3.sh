#!/bin/sh
# Build the 10k west site ONE LAYER AT A TIME, floor upward — the LADDER geometry.
#
# Same supervisor as layer-build.sh, with two changes and nothing else:
#
#   1. BUILD_SCHEMATIC points every driver at the ladder schematic. The site file is untouched, so
#      the anchor and the supply coordinates — the only real world positions in this tree — are never
#      opened, let alone rewritten. Reverting is deleting one line here.
#
#   2. A `ladders` phase runs after each layer's blocks, with ONE bot. Operator: "if we get ONE bot to
#      build the ladders, that MIGHT be okay". It is four cells a layer, so one bot is not a
#      bottleneck, and it removes the whole class of two-bots-in-one-cell failure at the one place in
#      the build where every bot converges.
#
# WHY THE LADDERS GO LAYER BY LAYER TOO, rather than in one pass at the end: a ladder hangs on the
# quartz column beside it, and that column is built by the layer it belongs to. A ladder at y=6 cannot
# exist before layer 6. Running it per layer keeps the climb reaching exactly as high as the build
# does, which is the point — the fleet needs the way up at layer 5, not after layer 21.
#
# This is a NEW FILE, not an edit. `sh` seeks by byte offset through a script it is running, so
# editing layer-build.sh while it drives seven bots resumes the running copy at the wrong place.
set -u
cd "$(dirname "$0")/.." || exit 1

BOTS="${TENK_BOTS:-bot_1 bot_2 bot_3 bot_4 bot_5 bot_6 bot_7}"
BUILD="${STASH_BUILD_FILE:-sites/melonbank-stash-10k-west.build.json}"
export STASH_BUILD_FILE="$BUILD"
export FLEET_FORCE_DIRECT="${FLEET_FORCE_DIRECT:-bot_6,bot_7}"
export BUILD_SCHEMATIC="${BUILD_SCHEMATIC:-../out/schematics/MelonBank_stash_10k_walkways_LADDERS_cw90.litematic}"
PROBE="${LAYER_PROBE_BOT:-bot_1}"
# The one bot that owns the shafts. Never more than one — see the header.
LADDER_BOT="${LADDER_BOT:-bot_1}"
PHASE_CAP_S="${PHASE_CAP_S:-1500}"
LADDER_CAP_S="${LADDER_CAP_S:-420}"
FIRST="${LAYER_FROM:-0}"
LAST="${LAYER_TO:-21}"
CEILING="${LAYER_CEILING:-22-26}"

n=0
for b in $BOTS; do n=$((n + 1)); done

# KILLING A LOOP DOES NOT KILL THE BOT IT STARTED, and that has been quietly costing us passes.
#
# When the phase cap fires the supervisor kills the loop PIDs — but the loop's `npm run` child is a
# separate process tree, so the bot keeps playing. Caught live: a `blocks bot_7` from layer 2
# was still logged in during layer 3, alongside a `chests bot_7` the next phase had started.
# One account, two sessions, and the server resolves that by kicking one of them — so the account
# looks cursed and the pass looks like a login failure, which is exactly how it has been reading.
#
# Between phases nothing should be connected, so the clean slate is enforced rather than hoped for.
# It matches on this project's own entry point, so it cannot touch anything else on the machine.
kill_stray_bots() {
  powershell -NoProfile -Command \
    "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { \$_.CommandLine -match 'dist/index.js' } | ForEach-Object { Stop-Process -Id \$_.ProcessId -Force -ErrorAction SilentlyContinue }" \
    >/dev/null 2>&1 || true
}

has_work() {
  ph="$1"; layer="$2"
  case "$ph" in
    blocks)
      out=$(BLOCK_DRY=1 BLOCK_ANCHOR_UNCHECKED=1 BLOCK_MIN_LAYER="${layer%%-*}" BLOCK_MAX_LAYER="${layer##*-}" \
        STASH_BUILD_FILE="$BUILD" timeout 240 npm run blocks -- "$PROBE" 2>&1) ;;
    ladders)
      out=$(BLOCK_DRY=1 BLOCK_ANCHOR_UNCHECKED=1 BLOCK_ITEM=ladder \
        BLOCK_MIN_LAYER="${layer%%-*}" BLOCK_MAX_LAYER="${layer##*-}" \
        STASH_BUILD_FILE="$BUILD" timeout 240 npm run blocks -- "$PROBE" 2>&1) ;;
    chests)
      out=$(CHEST_DRY=1 CHEST_LAYERS="$layer" \
        STASH_BUILD_FILE="$BUILD" timeout 240 npm run chests -- "$PROBE" 2>&1) ;;
    hoppers)
      out=$(HOPPER_DRY=1 HOPPER_LAYERS="$layer" \
        STASH_BUILD_FILE="$BUILD" timeout 240 npm run hoppers -- "$PROBE" 2>&1) ;;
  esac
  left=$(echo "$out" | grep -oE "[0-9]+ (block|hopper)\(s\) outstanding" | tail -1 | grep -oE "^[0-9]+")
  [ -z "$left" ] && left=$(echo "$out" | grep -oE "[0-9]+ pair\(s\) need work" | tail -1 | grep -oE "^[0-9]+")
  [ -z "$left" ] && echo "$out" | grep -q "nothing to do" && left=0
  echo "    probe: $ph layer $layer -> ${left:-unknown} outstanding"
  [ "${left:-1}" -gt 0 ] 2>/dev/null
}

phase() {
  ph="$1"; layer="$2"
  if ! has_work "$ph" "$layer"; then
    echo "--- $ph, layer $layer: nothing outstanding, skipping the fleet ---"
    return 0
  fi

  # The ladder phase is deliberately ONE bot, and gets its own shorter cap: four cells cannot justify
  # holding the whole layer, and if one bot cannot hang four ladders in seven minutes the sweep will.
  if [ "$ph" = "ladders" ]; then
    echo "--- ladders, layer $layer, 1 bot ($LADDER_BOT) ---"
    nohup sh scripts/tenk-phase-loop2.sh ladders "$LADDER_BOT" "1/1" "$layer" 12 \
      > "logs/tenk-ladders-L$layer-$LADDER_BOT.log" 2>&1 &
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
    else
      echo "--- ladders, layer $layer: done ---"
    fi
    return 0
  fi

  echo "--- $ph, layer $layer, $n bot(s) ---"
  i=0
  pids=""
  for account in $BOTS; do
    i=$((i + 1))
    nohup sh scripts/tenk-phase-loop2.sh "$ph" "$account" "$i/$n" "$layer" 40 \
      > "logs/tenk-$ph-L$layer-$account.log" 2>&1 &
    pids="$pids $!"
    sleep 5
  done

  waited=0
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
    echo "--- $ph, layer $layer: ${alive} bot(s) still going at the ${PHASE_CAP_S}s cap — moving on, leftovers go to the sweep ---"
    for p in $pids; do kill "$p" 2>/dev/null || true; done
    sleep 5
    kill_stray_bots
  else
    echo "--- $ph, layer $layer: fleet finished ---"
  fi
}

# Storage first, deck last, ladders after the deck they hang beside.
for layer in $(seq "$FIRST" "$LAST"); do
  echo "================ LAYER $layer ================"
  phase chests "$layer"
  phase hoppers "$layer"
  phase blocks "$layer"
  # LADDERS ARE OFF. Two reasons, both measured rather than suspected:
  #   1. The gaze that decides a ladder's facing never reaches the server before the placement packet
  #      (mineflayer's bot.look(force:true) writes NO packet — see src/placement.ts:219 for the
  #      in-repo fix pattern this path is missing). Harmless on the 64 unambiguous shaft cells, wrong
  #      on the 16 at deck levels — the only ones a bot ever steps off at.
  #   2. It is a ONE-bot phase inside a serial supervisor, so it idles the other six every layer.
  # The shafts' quartz is ordinary blocks and still gets built by the blocks phase above; the ladders
  # hang on it in a single pass afterwards, once the facing is fixed and reviewed.
  [ "${LADDERS_ENABLED:-0}" = "1" ] && phase ladders "$layer"
  echo "================ LAYER $layer COMPLETE ================"
done

echo "================ SWEEP: catching anything the caps left behind ================"
for layer in $(seq "$FIRST" "$LAST"); do
  phase chests "$layer"
  phase hoppers "$layer"
  phase blocks "$layer"
  # LADDERS ARE OFF. Two reasons, both measured rather than suspected:
  #   1. The gaze that decides a ladder's facing never reaches the server before the placement packet
  #      (mineflayer's bot.look(force:true) writes NO packet — see src/placement.ts:219 for the
  #      in-repo fix pattern this path is missing). Harmless on the 64 unambiguous shaft cells, wrong
  #      on the 16 at deck levels — the only ones a bot ever steps off at.
  #   2. It is a ONE-bot phase inside a serial supervisor, so it idles the other six every layer.
  # The shafts' quartz is ordinary blocks and still gets built by the blocks phase above; the ladders
  # hang on it in a single pass afterwards, once the facing is fixed and reviewed.
  [ "${LADDERS_ENABLED:-0}" = "1" ] && phase ladders "$layer"
done

echo "================ CEILING $CEILING (last, by design) ================"
phase blocks "$CEILING"
echo "================ 10k WEST COMPLETE ================"
