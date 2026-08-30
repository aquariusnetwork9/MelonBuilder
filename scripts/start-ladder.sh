#!/bin/sh
# Start the whole walkway ladder, one bot per level.
#
# LEVELS ARE THE SHARD UNIT, not BLOCK_SHARD. A scaffold plan is a chain of one-wide lines where each
# block is placed from the one before it, so slicing one level by index hands a bot the middle of a
# catwalk with nothing under it. Each level re-climbs its own staircase from the floor, so it is
# independently buildable — N bots on N levels is the only parallel form that works here.
#
# The ladder is 5,10,15,19 as of 2026-08-13 — four decks, 18,173 blocks, down from six decks and
# 27,236. Both reductions came from fixing the VERIFIER, not the bots: it measured reach from the
# feet and assumed a symmetric envelope, while inReach() has always measured from the eye (feet+1.62)
# with a 0.5 margin. Reach is 4.5 on 6b6t. See the note on `levels` in blocks.ts.
set -u
cd "$(dirname "$0")/.." || exit 1

WAIT="${LADDER_WAIT_S:-300}"   # let dropped blocks despawn first — bots that hoover up strays
                               # arrive at the supply chest with a full bag and deadlock the restock
STAGGER="${LADDER_STAGGER_S:-30}"

if [ "$WAIT" -gt 0 ]; then
  echo "waiting ${WAIT}s for dropped blocks to despawn before joining anyone"
  sleep "$WAIT"
fi

# level:account
PAIRS="${LADDER_PAIRS:-5:bot_2 10:bot_3 15:bot_4 19:bot_5}"

for pair in $PAIRS; do
  level=${pair%%:*}
  account=${pair#*:}
  log="logs/ladder-L${level}-${account}.log"
  echo "starting level ${level} on ${account} -> ${log}"
  nohup sh scripts/scaffold-loop.sh "$account" "$level" 60 > "$log" 2>&1 &
  sleep "$STAGGER"
done

echo "ladder started: $PAIRS"
