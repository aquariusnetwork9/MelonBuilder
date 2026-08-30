#!/bin/sh
# When Egypt's sea lanterns are done, hand the bot straight to the quartz platform.
#
# Without this the night ends early: the lantern loop finishes all 968, then spends its remaining
# passes classifying a finished job and sleeping 30s at a time while 53,966 quartz go unplaced.
#
# "Done" is a pass that classifies NOTHING missing — not a placement count, which can't tell the
# difference between finished and stalled. The lantern loop is stopped shell-first, then node, so the
# loop cannot relaunch a pass in the gap between the two kills.
cd /c/Users/hellj/StashBuilder || exit 1
LANTERN_LOG=logs/lantern-loop-aq5.log

# A DEADLINE, because "missing: 0" may never arrive.
#
# If even a handful of lantern cells turn out unreachable, the count sticks above zero forever: each
# pass re-classifies, places nothing, exits, and sleeps. Waiting on perfection would burn the whole
# night on a job that is already 90% done while 53,966 quartz sit unplaced. The platform is the
# bigger prize, and leftover lanterns can be swept up in a later pass.
DEADLINE=$(( $(date +%s) + 100 * 60 ))
echo "$(date -u +%H:%M:%S) waiting for the lantern pass to classify nothing missing (or 100 min)"
while ! grep -qE "missing: +0$" "$LANTERN_LOG"; do
  if [ "$(date +%s)" -ge "$DEADLINE" ]; then
    echo "$(date -u +%H:%M:%S) DEADLINE HIT — lanterns not finished, handing the bot to quartz anyway"
    echo "$(date -u +%H:%M:%S) last progress: $(grep -oE '[0-9]+/968 placed \([0-9]+%\)' "$LANTERN_LOG" | tail -1)"
    break
  fi
  sleep 30
done
echo "$(date -u +%H:%M:%S) stopping the lantern loop"

# Shell first: otherwise it starts another pass the moment we kill the node process.
#
# Both kills match on the ACCOUNT NAME, never on "block-loop" alone — bot_2 runs its own
# block loop at the 19k site, and a broad match would take that down with this one.
# Match the INTERPRETER invoking the script, not the string anywhere in a command line: the tool
# shells that launched and grepped for this loop carry the same text and must not be killed.
for pid in $(wmic process get ProcessId,CommandLine 2>/dev/null \
    | grep -E 'sh\.exe" scripts/block-loop\.sh bot_7' | grep -oE '[0-9]+ *$'); do
  taskkill //PID "$pid" //F >/dev/null 2>&1
done
for pid in $(wmic process where "name='node.exe'" get ProcessId,CommandLine 2>/dev/null \
    | grep "blocks bot_7" | grep -oE '[0-9]+ *$'); do
  taskkill //PID "$pid" //F >/dev/null 2>&1
done
sleep 15

echo "$(date -u +%H:%M:%S) starting the quartz platform pass"
STASH_BUILD_FILE=sites/melonbank-stash-40k-a.build.json BLOCK_ITEM=quartz_block \
  nohup sh scripts/block-loop.sh bot_7 1/1 25 >> logs/quartz-loop-aq5.log 2>&1 &
echo "$(date -u +%H:%M:%S) quartz loop launched"
