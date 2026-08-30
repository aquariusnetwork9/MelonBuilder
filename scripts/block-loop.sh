#!/bin/sh
# Self-healing block loop: ACCOUNT SHARD [PASSES]
# Same shape as the hopper loop — each pass re-execs node, so a rebuild is picked up on the next
# pass without a restart. BLOCK_ITEM defaults to quartz_block in the driver.
ACCOUNT="$1"
SHARD="$2"
PASSES="${3:-25}"

i=1
dry=0
fails=0
while [ "$i" -le "$PASSES" ]; do
  echo "=== pass $i of $PASSES ($ACCOUNT, blocks, shard $SHARD) ==="
  BLOCK_SHARD="$SHARD" npm run blocks -- "$ACCOUNT"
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
