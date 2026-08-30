#!/bin/sh
# Self-healing hopper loop: ACCOUNT SHARD [PASSES]
# Each pass re-execs node, so a rebuild is picked up on the next pass without a restart.
# Exit codes 6 (death) and 7 (low health) are recoverable — the next pass reconnects and
# teleports home, which is the same idempotent path every pass takes.
ACCOUNT="$1"
SHARD="$2"
PASSES="${3:-25}"

i=1
dry=0
fails=0
while [ "$i" -le "$PASSES" ]; do
  echo "=== pass $i of $PASSES ($ACCOUNT, shard $SHARD) ==="
  HOPPER_SHARD="$SHARD" npm run hoppers -- "$ACCOUNT"
  code=$?
  echo "=== pass $i exited $code ==="
  # 0: clean. 5: some unreachable — worth another pass. 6/7: death/low-health — reconnect.
  # Anything else: connection or config trouble; wait longer so we do not hammer the server.
  case "$code" in
    0) dry=0; fails=0; sleep 30 ;;
    4)
      # "Out of material" has lied before: a bot that cannot find floor space to unpack a box
      # reports an empty chest while the chest holds thousands. One retry after a long pause
      # separates a hiccup from the real thing; two in a row is believed.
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
      # A pass that never connected did no work and should not spend the budget — the server
      # restarts for minutes at a time and the loop must outlast it. Capped so a build that
      # crashes on startup still terminates instead of knocking on the door all night.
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
