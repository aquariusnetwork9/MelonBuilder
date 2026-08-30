#!/bin/sh
# Walkway loop: ACCOUNT LEVEL [PASSES]
#
# Builds the staircase and one walkway deck. SHARD BY LEVEL, not by BLOCK_SHARD — a scaffold plan is
# a chain of one-wide lines where each block is placed from the one before it, so slicing it by index
# hands a bot the middle of a catwalk with nothing under it. Each level is independently buildable
# (it re-climbs the staircase from the floor), so N bots on N levels is the parallel form.
#
# Flight is FORBIDDEN here on purpose: every cell in the plan is adjacent to one already placed, so
# walking always has a route, and takeoff was ~80% of the block pass's failures.
ACCOUNT="$1"
LEVEL="$2"
PASSES="${3:-25}"

# NAME THE SITE HERE. `.env` pins STASH_BUILD_FILE to the OLD 19k site, and a loop that does not
# override it will happily plan a scaffold for the wrong build — caught on the first canary launch,
# which loaded "melonbank-stash-19k" and reported a 14-band geometry for a 22-band site. Env set on
# the command line beats .env, so this line is the whole fix.
STASH_BUILD_FILE="${STASH_BUILD_FILE:-sites/melonbank-stash-40k-a.build.json}"
export STASH_BUILD_FILE

if [ -z "$ACCOUNT" ] || [ -z "$LEVEL" ]; then
  echo "usage: scaffold-loop.sh ACCOUNT LEVEL [PASSES]" >&2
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
  echo "=== pass $i of $PASSES ($ACCOUNT, scaffold, level $LEVEL) ==="
  # SUPPLY_DROP_SURPLUS: operator, 2026-08-12 — "I accept the loss of material and gear". The bots
  # came off the morning's storage passes carrying ~20 stacks of chests and hoppers each, and the
  # material chest is too full of shulkers to take them back, so every restock deadlocked on a full
  # bag and the pass behind it died. Dropping the leftovers clears that without the kill/respawn the
  # operator offered, which would also have cost the armour, elytra and totem a bot needs to work.
  SCAFFOLD=1 \
  SCAFFOLD_LEVELS="$LEVEL" \
  BLOCK_FLY=0 \
  SUPPLY_DROP_SURPLUS=1 \
  BLOCK_BAG_STACKS="${BLOCK_BAG_STACKS:-14}" \
  npm run blocks -- "$ACCOUNT"
  code=$?
  echo "=== pass $i exited $code ==="
  case "$code" in
    0)
      # A completed pass walked its whole plan. Two in a row means the deck is finished and every
      # further pass is a login that places nothing — the failure that had bots relogging all night.
      quiet=$((quiet + 1))
      if [ "$quiet" -ge 2 ]; then
        echo "level $LEVEL completed two passes in a row with nothing left — stopping"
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
    5|6|7|8) dry=0; fails=0; quiet=0; sleep 45 ;;
    2)
      # COULD NOT GET ONTO THE BUILD. In practice that means the bot is stranded under the platform
      # and `/home` — the only way back up, since there is nothing to climb over open water — is on
      # its ~10 minute cooldown. Retrying in two minutes just burns logins against a teleport that
      # physically cannot fire yet, which is what bot_3 did on 2026-08-13: "21 blocks below the
      # build on arrival" then "the anchor chunk never loaded within 45s", twice in one pass.
      # Wait the cooldown out instead.
      dry=0; fails=0; quiet=0; sleep 420 ;;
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
