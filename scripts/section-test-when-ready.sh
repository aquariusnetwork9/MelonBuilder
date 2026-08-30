#!/bin/sh
# WAIT FOR THE WALKWAY, THEN ASK IT THE QUESTION.
#
# The section test on 2026-08-13 could not answer "do walkways fix chest/hopper placement?" because
# the walkway did not exist yet: L3 was 41% built, so the bot hit "stopped closing ground" on 5 of 6
# travel attempts and never got close enough for reach to be tested at all. The reach geometry was
# never in doubt — `out of reach: 0` across the whole run — so the only thing missing is a surface.
#
# So: poll until L3 is actually finished, then run the same test. Layers 6-7 is the band that is both
# (a) still missing — everything below layer 6 was finished from the floor, only 2 hoppers in the
# entire 40k are outstanding down there — and (b) inside the reach of a walkway at level 3.
#
# FLY=0 throughout is the whole point of the exercise. If the bot is allowed to fly, a good hit rate
# says nothing about walkways.
set -u
cd "$(dirname "$0")/.." || exit 1

LOG=logs/egypt-L3-travelfix.log
CAP_MIN="${SECTION_TEST_CAP_MIN:-75}"
THRESHOLD="${SECTION_TEST_THRESHOLD:-92}"   # percent of L3 complete before testing
deadline=$(($(date +%s) + CAP_MIN * 60))

echo "waiting for L3 to reach ${THRESHOLD}% (or ${CAP_MIN} min), then running the section test"

while :; do
  last=$(grep -oE "[0-9]+/[0-9]+ targets" "$LOG" 2>/dev/null | tail -1)
  now=$(date +%s)
  if [ -n "$last" ]; then
    n=${last%%/*}
    rest=${last#*/}
    m=${rest%% *}
    if [ "${m:-0}" -gt 0 ]; then
      pct=$((n * 100 / m))
      if [ "$pct" -ge "$THRESHOLD" ]; then
        echo "L3 reached ${pct}% (${n}/${m}) — starting the section test"
        break
      fi
    fi
  fi
  if [ "$now" -ge "$deadline" ]; then
    echo "hit the ${CAP_MIN} min cap at ${pct:-0}% — testing anyway so the result is not lost"
    break
  fi
  sleep 60
done

echo "=== L3 walkway, final state ==="
grep -E "targets \(" "$LOG" | tail -1
grep -cE "blocks below the build" "$LOG" | sed 's/^/  falls: /'
grep -cE "stall no placement" "$LOG" | sed 's/^/  stalls: /'

run () {
  what=$1; shift
  echo "=== section test: $what (layers 6-7, one shard, WALKING ONLY) ==="
  STASH_BUILD_FILE=sites/melonbank-stash-40k-a.build.json "$@" > "logs/section-final-$what.log" 2>&1
  echo "  exit=$?"
  grep -E "LAYERS|SHARD|placed:|out of reach:|skipped|pairs placed" "logs/section-final-$what.log" | tail -6
  printf '  stopped closing ground: %s\n' "$(grep -c 'stopped closing ground' "logs/section-final-$what.log")"
  printf '  fell off the build:     %s\n' "$(grep -c 'blocks below the build' "logs/section-final-$what.log")"
}

run hoppers env HOPPER_LAYERS=6-7 HOPPER_SHARD=1/11 HOPPER_FLY=0 HOPPER_LIMIT=150 \
  npm run hoppers -- bot_4

run chests env CHEST_LAYERS=6-7 CHEST_SHARD=1/11 CHEST_FLY=0 CHEST_LIMIT=150 \
  npm run chests -- bot_4

echo "=== VERDICT INPUTS ==="
echo "out of reach > 0        -> walkway geometry is wrong (reach/spacing)"
echo "stopped closing ground  -> walkway is not connected (routing), not a reach problem"
echo "both near zero + placed -> walkways work; fan out to 9/12/15/18"
