#!/bin/sh
# One phase, one bot, one layer, on the 10k west site: PHASE ACCOUNT SHARD LAYER [PASSES]
#
#   PHASE   blocks | chests | hoppers
#   LAYER   a single schematic layer, or a band like 22-26
#
# Exits 0 once the bot has completed two passes in a row with nothing left to do, which is what lets
# the layer supervisor above it know a phase is finished and move on.
set -u
PHASE="$1"; ACCOUNT="$2"; SHARD="$3"; LAYER="$4"; PASSES="${5:-40}"

STASH_BUILD_FILE="${STASH_BUILD_FILE:-sites/melonbank-stash-10k-west.build.json}"
export STASH_BUILD_FILE
FLEET_FORCE_DIRECT="${FLEET_FORCE_DIRECT:-bot_6,bot_7}"
export FLEET_FORCE_DIRECT

case "$PHASE" in
  blocks|chests|hoppers) ;;
  *) echo "phase must be blocks, chests or hoppers" >&2; exit 2 ;;
esac

i=1
dry=0
fails=0
quiet=0
while [ "$i" -le "$PASSES" ]; do
  echo "=== $PHASE L$LAYER pass $i/$PASSES ($ACCOUNT shard $SHARD) ==="
  case "$PHASE" in
    blocks)
      BLOCK_SHARD="$SHARD" BLOCK_MIN_LAYER="${LAYER%%-*}" BLOCK_MAX_LAYER="${LAYER##*-}" \
      BLOCK_FLY=0 SUPPLY_DROP_SURPLUS=1 BLOCK_BAG_STACKS="${BLOCK_BAG_STACKS:-14}" \
      npm run blocks -- "$ACCOUNT"
      ;;
    chests)
      CHEST_SHARD="$SHARD" CHEST_LAYERS="$LAYER" CHEST_FLY=0 \
      CHEST_BAG_STACKS="${CHEST_BAG_STACKS:-14}" \
      npm run chests -- "$ACCOUNT"
      ;;
    hoppers)
      HOPPER_SHARD="$SHARD" HOPPER_LAYERS="$LAYER" HOPPER_FLY=0 \
      HOPPER_BAG_STACKS="${HOPPER_BAG_STACKS:-21}" \
      npm run hoppers -- "$ACCOUNT"
      ;;
  esac
  code=$?
  echo "=== $PHASE L$LAYER pass $i exited $code ==="
  case "$code" in
    0)
      quiet=$((quiet + 1))
      if [ "$quiet" -ge 2 ]; then
        echo "$PHASE L$LAYER: nothing left for shard $SHARD"
        exit 0
      fi
      dry=0; fails=0; sleep 15
      ;;
    4)
      if [ "$dry" -ge 1 ]; then
        echo "$PHASE L$LAYER: out of material twice — stopping"
        exit 4
      fi
      dry=1; fails=0; quiet=0; sleep 120
      ;;
    2) dry=0; fails=0; quiet=0; sleep 420 ;;
    5|6|7|8) dry=0; fails=0; quiet=0; sleep 45 ;;
    1)
      fails=$((fails + 1)); quiet=0
      if [ "$fails" -ge 20 ]; then
        echo "$PHASE L$LAYER: exited 1 twenty times — giving up"
        exit 1
      fi
      i=$((i - 1)); sleep 120
      ;;
    *) dry=0; fails=0; quiet=0; sleep 60 ;;
  esac
  i=$((i + 1))
done
