#!/bin/sh
# Build the 10k west site ONE LAYER AT A TIME, floor upward.
#
# For each layer: lay that layer's blocks, then its chests, then its hoppers, and only then move up.
# Operator's call, 2026-08-13, and it is the right one — "none of this 'build the skeleton' nonsense".
#
# WHY IT BEATS PHASE-FIRST. Building all the quartz across every layer before any storage puts bots at
# deck height with nothing around them but air: the walkway decks at 5/10/15/19 have to be reached and
# stood on before they exist, which is precisely the bootstrap problem that defeated the 40k retrofit
# for a whole night. Layer by layer, a bot is always standing on finished ground working at chest
# height. That arrangement has never failed us; the other one never stopped failing.
#
# It also fixes the converging-bots complaint. The shard is an equal slice of the REMAINING work, so
# as a layer empties the leftovers concentrate and seven equal slices of one cluster put seven bots on
# top of each other. One layer is a much smaller unit of work, so the clustering window is short and
# the fleet moves on instead of grinding over each other.
#
# The ceiling is deliberately last: roofing before the storage goes in is how the 19k ended up with
# 1,264 hoppers and ~389 chest cells sealed beyond reach.
set -u
cd "$(dirname "$0")/.." || exit 1

BOTS="${TENK_BOTS:-bot_1 bot_2 bot_3 bot_4 bot_5 bot_6 bot_7}"
BUILD="${STASH_BUILD_FILE:-sites/melonbank-stash-10k-west.build.json}"
export STASH_BUILD_FILE="$BUILD"
export FLEET_FORCE_DIRECT="${FLEET_FORCE_DIRECT:-bot_6,bot_7}"
# The account used for the one-login "is there work?" probe. Cheap, read-only, never places.
PROBE="${LAYER_PROBE_BOT:-bot_1}"
# Longest a single phase may hold the fleet before the layer moves on. Leftovers go to the sweep.
PHASE_CAP_S="${PHASE_CAP_S:-1500}"
FIRST="${LAYER_FROM:-0}"
LAST="${LAYER_TO:-21}"
CEILING="${LAYER_CEILING:-22-26}"

n=0
for b in $BOTS; do n=$((n + 1)); done

# Is there anything to do? ONE dry login, before committing the fleet.
#
# Without this a finished phase still costs 7 bots x 2 confirming passes to discover it is finished,
# and across 21 layers x 3 phases that is roughly 880 logins spent learning nothing. On a server where
# joining is the expensive and least reliable thing a bot does, that is not a rounding error — it is
# most of the night. One dry pass answers the same question for one login.
has_work() {
  ph="$1"; layer="$2"
  case "$ph" in
    blocks)
      out=$(BLOCK_DRY=1 BLOCK_ANCHOR_UNCHECKED=1 BLOCK_MIN_LAYER="${layer%%-*}" BLOCK_MAX_LAYER="${layer##*-}" \
        STASH_BUILD_FILE="$BUILD" timeout 240 npm run blocks -- "$PROBE" 2>&1) ;;
    chests)
      out=$(CHEST_DRY=1 CHEST_LAYERS="$layer" \
        STASH_BUILD_FILE="$BUILD" timeout 240 npm run chests -- "$PROBE" 2>&1) ;;
    hoppers)
      out=$(HOPPER_DRY=1 HOPPER_LAYERS="$layer" \
        STASH_BUILD_FILE="$BUILD" timeout 240 npm run hoppers -- "$PROBE" 2>&1) ;;
  esac
  # Each driver words this differently, so match the LAYER-BANDED line each one prints last:
  #   blocks : "N block(s) outstanding for this bot"
  #   hoppers: "N hopper(s) outstanding for this bot"
  #   chests : "N pair(s) need work."
  # The unbanded "missing:" total is deliberately NOT used — it counts the whole site, so a finished
  # layer would still look like work and the skip would never fire.
  left=$(echo "$out" | grep -oE "[0-9]+ (block|hopper)\(s\) outstanding" | tail -1 | grep -oE "^[0-9]+")
  [ -z "$left" ] && left=$(echo "$out" | grep -oE "[0-9]+ pair\(s\) need work" | tail -1 | grep -oE "^[0-9]+")
  [ -z "$left" ] && echo "$out" | grep -q "nothing to do" && left=0
  echo "    probe: $ph layer $layer -> ${left:-unknown} outstanding"
  [ "${left:-1}" -gt 0 ] 2>/dev/null
}

# Run one phase for one layer across the whole fleet, and wait for every bot to report it is done.
phase() {
  ph="$1"; layer="$2"
  if ! has_work "$ph" "$layer"; then
    echo "--- $ph, layer $layer: nothing outstanding, skipping the fleet ---"
    return 0
  fi
  echo "--- $ph, layer $layer, $n bot(s) ---"
  i=0
  pids=""
  for account in $BOTS; do
    i=$((i + 1))
    nohup sh scripts/tenk-phase-loop.sh "$ph" "$account" "$i/$n" "$layer" 40 \
      > "logs/tenk-$ph-L$layer-$account.log" 2>&1 &
    pids="$pids $!"
    sleep 5
  done

  # DO NOT LET ONE STRAGGLER HOLD THE LAYER. A plain `wait` blocks until the SLOWEST bot certifies
  # itself finished, and on the first run that meant six bots idle and 480 chest pairs waiting while
  # two bots chased fifteen stray quartz blocks for seven minutes. The fleet is only as quick as its
  # unluckiest member, and on this server there is always an unlucky member.
  #
  # So cap it. Whatever is unfinished when the cap expires is left for the sweep at the end, which
  # re-probes every layer and picks up exactly these leftovers.
  # Track the loops by the PIDs this shell started. `ps -W` cannot see them under Git bash on Windows
  # — it reports 0 for a running loop — and a detector that always says "none left" would skip every
  # phase instantly, which is a far worse failure than waiting too long. `kill -0` asks the kernel.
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
  else
    echo "--- $ph, layer $layer: fleet finished ---"
  fi
}

# STORAGE FIRST, DECK LAST, within each layer.
#
# Chests and hoppers at layer N occupy different cells from the quartz at layer N, so they do not
# depend on it — but layer N+1 DOES, because the walkway decks at 5/10/15/19 are what the fleet stands
# on to work the layers above. So the dependency is between layers, not inside one, and putting the
# blocks last means the visible work (960 storage cells a layer) starts immediately instead of queueing
# behind a handful of stair blocks. On the first run that ordering had 480 chest pairs waiting seven
# minutes on fifteen quartz.
for layer in $(seq "$FIRST" "$LAST"); do
  echo "================ LAYER $layer ================"
  phase chests "$layer"
  phase hoppers "$layer"
  phase blocks "$layer"
  echo "================ LAYER $layer COMPLETE ================"
done

# SWEEP. Every phase runs under a time cap, so a layer can be left with leftovers when a bot was
# having a bad night. This re-probes the whole build and picks them up; the probe makes it cheap when
# there is nothing to find.
echo "================ SWEEP: catching anything the caps left behind ================"
for layer in $(seq "$FIRST" "$LAST"); do
  phase chests "$layer"
  phase hoppers "$layer"
  phase blocks "$layer"
done

echo "================ CEILING $CEILING (last, by design) ================"
phase blocks "$CEILING"
echo "================ 10k WEST COMPLETE ================"
