#!/bin/sh
# Self-healing WALKING loop: DRIVER ACCOUNT SHARD [PASSES]   (DRIVER = chests | hoppers | blocks)
#
# Why this exists. Both 19k loops reached the point where every remaining cell is unreachable from
# the air, and a flying loop in that state is worse than idle: bot_6 logged in eight times in
# ten minutes to re-classify 524 cells it cannot touch ("out of reach: 524, interior (cramped-only
# spots), left for walking: 524"), and bot_5 ground through 1,597 targets placing zero ("still
# short after: 1572 — flew there and it was still out of reach"). Reconnect churn is not free on
# 6b6t either; it is what trips the account verification gate.
#
# The drivers already name the fix in their own summaries — "left for walking". Walking is slower per
# block and it is the only mode that can finish an interior, so it is what the endgame of a build
# looks like. Same exit-code policy as the flying loops, which has been tuned against this server.
DRIVER="$1"
ACCOUNT="$2"
SHARD="$3"
PASSES="${4:-25}"

case "$DRIVER" in
  chests)  FLY_ENV="CHEST_FLY=0 CHEST_SHARD=$SHARD CHEST_ONLY=missing" ;;
  hoppers) FLY_ENV="HOPPER_FLY=0 HOPPER_SHARD=$SHARD" ;;
  blocks)  FLY_ENV="BLOCK_FLY=0 BLOCK_SHARD=$SHARD" ;;
  *) echo "unknown driver: $DRIVER (want chests, hoppers or blocks)"; exit 2 ;;
esac

i=1
dry=0
fails=0
while [ "$i" -le "$PASSES" ]; do
  echo "=== pass $i of $PASSES ($ACCOUNT, $DRIVER, shard $SHARD, WALKING) ==="
  env $FLY_ENV npm run "$DRIVER" -- "$ACCOUNT"
  code=$?
  echo "=== pass $i exited $code ==="
  case "$code" in
    0) dry=0; fails=0; sleep 30 ;;
    4)
      if [ "$dry" -ge 1 ]; then
        echo "out of material twice in a row — stopping the loop"
        exit 4
      fi
      dry=1
      fails=0
      sleep 120
      ;;
    5|6|7|8) dry=0; fails=0; sleep 45 ;;
    1)
      fails=$((fails + 1))
      if [ "$fails" -ge 40 ]; then
        echo "exited 1 $fails times in a row — giving up"
        exit 1
      fi
      i=$((i - 1))
      sleep 180
      ;;
    *) dry=0; fails=0; sleep 120 ;;
  esac
  i=$((i + 1))
done
