#!/bin/sh
# Keep the 19k loops alive overnight.
#
# Each loop script runs a fixed budget of passes and then exits cleanly. That is correct behaviour
# for an attended run and useless for an unattended night: the bot simply stops at pass 25 and idles
# until morning. This watches for that and starts a fresh budget.
#
# It deliberately does NOT restart a loop that stopped because it ran out of material twice in a row.
# That is the loop telling us the chests are empty, and relaunching into an empty chest burns kit
# trips, hides the real problem, and looks like progress in the logs. Same for a loop the operator
# killed on purpose. Only an exhausted budget earns a relaunch.
cd /c/Users/hellj/StashBuilder || exit 1

# Is the LOOP still alive? Ask about the loop shell, never the node driver.
#
# THIS IS THE BUG THAT SPAWNED THREE LOOPS ON ONE ACCOUNT. The first version looked for the node
# process, but a healthy loop spends its backoff windows (30-180s between passes) with no node
# process at all. Every check landing in a gap read as "the loop died" and started another one, and
# the duplicates then logged each other out — "You logged in from another location" — which looks
# exactly like a crash and provoked yet more restarts.
#
# Matching the interpreter plus the script path also keeps the tool shells that launched or grepped
# for this loop from counting as the loop itself.
running() {
  wmic process get ProcessId,CommandLine 2>/dev/null | grep -qE "sh\.exe\" scripts/$1"
}

# LABEL, MATCH, LOG, SCRIPT, then the script's own arguments as ONE space-separated string.
# ARGS is deliberately left unquoted at the call so the shell splits it back into separate
# arguments — walk-loop.sh takes a driver AND an account, and quoting would hand it one argument
# containing a space, which it would read as a driver named "chests bot_6".
relaunch_if_exhausted() {
  LABEL="$1"; MATCH="$2"; LOG="$3"; SCRIPT="$4"; ARGS="$5"
  running "$MATCH" && return 0
  if tail -n 40 "$LOG" 2>/dev/null | grep -q "out of material twice in a row"; then
    echo "$(date -u +%H:%M:%S) $LABEL stopped OUT OF MATERIAL — leaving it down for the operator"
    return 0
  fi
  echo "$(date -u +%H:%M:%S) $LABEL is down with material left — starting a fresh budget"
  # shellcheck disable=SC2086
  nohup sh "$SCRIPT" $ARGS 25 >> "$LOG" 2>&1 &
  sleep 30
}

while true; do
  # Both 19k jobs are now WALKING passes — everything reachable from the air is already placed.
  relaunch_if_exhausted "bot_6 chests (walking)" "walk-loop\.sh chests bot_6" \
    logs/chest-walk-aq4.log scripts/walk-loop.sh "chests bot_6 2/2"
  # bot_5 is DELIBERATELY NOT SUPERVISED as of 2026-08-11 09:22.
  #
  # Its remaining 1,264 hoppers placed ZERO in both modes: flying reported "still short after: 1572 —
  # flew there and it was still out of reach", and the walking pass walked 250 targets in 10 minutes
  # without a single placement, break, confirm or restock before the stall watchdog killed it. The
  # cells are sealed by the structure already built around them, and no movement mode reaches them.
  # Restarting that is churn dressed as progress. It needs an operator decision, not another loop.
  sleep 120
done
