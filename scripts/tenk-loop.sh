#!/bin/sh
# 10k west site, block phase: ACCOUNT SHARD [PASSES]
#
# WHY THIS SITE IS DIFFERENT FROM THE 40k. The walkway is IN the schematic, not bolted on afterwards,
# so this is a plain bottom-up block pass: floor at y=0, then the decks at 5/10/15/19 with their
# staircases, each deck placed while standing on the one below it. There is no level to bootstrap out
# of thin air, which is the thing that defeated the 40k retrofit all through 2026-08-12.
#
# CEILING IS EXCLUDED ON PURPOSE. Layers 22-26 are the roof. Laying it now would seal the tower
# interiors before a single chest or hopper goes in — exactly how the 19k ended up with 1,264 hoppers
# and ~389 chest cells walled in beyond reach. Roof LAST, after storage.
#
# Flight is off: every target is reachable from ground the pass has already laid, and takeoff was the
# single largest source of failure on the previous site.
set -u
ACCOUNT="$1"
SHARD="$2"
PASSES="${3:-60}"

STASH_BUILD_FILE="${STASH_BUILD_FILE:-sites/melonbank-stash-10k-west.build.json}"
export STASH_BUILD_FILE

if [ -z "$ACCOUNT" ] || [ -z "$SHARD" ]; then
  echo "usage: tenk-loop.sh ACCOUNT SHARD [PASSES]" >&2
  exit 2
fi
if [ ! -f "$STASH_BUILD_FILE" ]; then
  echo "no build file at $STASH_BUILD_FILE" >&2
  exit 2
fi

i=1
dry=0
fails=0
quiet=0
while [ "$i" -le "$PASSES" ]; do
  echo "=== pass $i of $PASSES ($ACCOUNT, 10k blocks, shard $SHARD) ==="
  BLOCK_SHARD="$SHARD" \
  BLOCK_MIN_LAYER=0 \
  BLOCK_MAX_LAYER=21 \
  BLOCK_FLY=0 \
  SUPPLY_DROP_SURPLUS=1 \
  BLOCK_BAG_STACKS="${BLOCK_BAG_STACKS:-14}" \
  npm run blocks -- "$ACCOUNT"
  code=$?
  echo "=== pass $i exited $code ==="
  case "$code" in
    0)
      quiet=$((quiet + 1))
      if [ "$quiet" -ge 2 ]; then
        echo "shard $SHARD finished two passes in a row with nothing left — stopping"
        exit 0
      fi
      dry=0; fails=0; sleep 30
      ;;
    4)
      if [ "$dry" -ge 1 ]; then
        echo "out of material twice in a row — stopping the loop"
        exit 4
      fi
      dry=1; fails=0; quiet=0; sleep 120
      ;;
    2)
      # Could not get onto the build — /home is on its ~10 minute cooldown. Retrying sooner just
      # burns logins against a teleport that cannot fire yet.
      dry=0; fails=0; quiet=0; sleep 420
      ;;
    5|6|7|8) dry=0; fails=0; quiet=0; sleep 45 ;;
    1)
      fails=$((fails + 1))
      quiet=0
      if [ "$fails" -ge 40 ]; then
        echo "exited 1 $fails times in a row — giving up"
        exit 1
      fi
      i=$((i - 1))
      sleep 180
      ;;
    *) dry=0; fails=0; quiet=0; sleep 120 ;;
  esac
  i=$((i + 1))
done
