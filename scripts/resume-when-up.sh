#!/bin/sh
# Wait for 6b6t to come back, hold the reconnect quarantine, then bring the fleet up staggered.
#
# WHY THIS EXISTS. 6b6t restarts many times a day (operator: "it restarts like 75 times a day it
# seems like"). Left alone through a restart the fleet does the worst possible thing: seven accounts
# retry a dead endpoint, burn their retry budgets, and then all reconnect within the same few seconds
# the moment it returns. Every one of those joins is a chance to be flagged — on 2026-08-13 four
# accounts were gated at once and had to be cleared by hand, one at a time, through their own proxies.
#
# THREE RULES, all from the operator:
#   1. Do not connect while the server is down. Poll it instead; a TCP handshake costs nothing and
#      does not touch an account.
#   2. At least QUARANTINE_S from a disconnect before that account logs in again. The whole fleet just
#      disconnected, so the clock starts now — not when the server returns.
#   3. Stagger the joins. Seven accounts arriving together is the pattern that gets a fleet noticed.
set -u
cd "$(dirname "$0")/.." || exit 1

HOST="${MC_PROBE_HOST:-play.6b6t.org}"
PORT="${MC_PROBE_PORT:-25565}"
QUARANTINE_S="${QUARANTINE_S:-300}"
STAGGER_S="${LAUNCH_STAGGER_S:-90}"
POLL_S="${POLL_S:-30}"
STABLE_CHECKS="${STABLE_CHECKS:-3}"

# The quarantine clock starts at the DISCONNECT, not at this script's launch. Restarting the watcher
# must not re-punish accounts that have already been off for an hour. Default to the newest record in
# the disconnect log, falling back to now when there is none.
now=$(date +%s)
started="${DISCONNECT_EPOCH:-}"
if [ -z "$started" ]; then
  started=$(node scripts/last-disconnect-epoch.mjs 2>/dev/null)
fi
# Any parse failure falls back to now, which is the SAFE direction: it waits the full quarantine
# rather than assuming an old disconnect and logging in early.
case "$started" in ''|*[!0-9]*) started="$now" ;; esac
# A clock skew or a doctored log must not push the wait into the future either.
[ "$started" -gt "$now" ] && started="$now"

echo "$(date -u +%H:%M:%SZ) fleet is down; quarantine ${QUARANTINE_S}s from last disconnect ($(( now - started ))s ago), polling ${HOST}:${PORT} every ${POLL_S}s"

# 1. Wait for the server, and require it to stay up — a restarting server answers once and drops.
#
#    The probe is a Minecraft status ping, NOT a TCP connect: play.6b6t.org is an SRV-only name with
#    no A record, so net.connect() to it fails with ENOTFOUND forever whether the server is up or
#    down. See scripts/probe-server.mjs. On 2026-08-13 that mistake idled the fleet 45 minutes while
#    the server was up with 318 players.
#
#    Failures are logged too, with the reason. A watcher that only logs success is indistinguishable
#    from a watcher that has died or is asking an impossible question — which is precisely how the
#    ENOTFOUND bug stayed invisible. Quiet polls are summarised rather than printed every 30s.
ok=0
fails=0
while [ "$ok" -lt "$STABLE_CHECKS" ]; do
  # `if status=$(...)` rather than a bare assignment followed by `[ $? -eq 0 ]`: same behaviour in
  # POSIX sh, but it cannot be broken later by inserting a line between the two.
  if status=$(MC_PROBE_HOST="$HOST" MC_PROBE_PORT="$PORT" node scripts/probe-server.mjs 2>&1); then
    ok=$((ok + 1))
    [ "$fails" -gt 0 ] && echo "$(date -u +%H:%M:%SZ) ...after $fails failed poll(s)"
    fails=0
    echo "$(date -u +%H:%M:%SZ) reachable ($ok/$STABLE_CHECKS) — $status"
  else
    [ "$ok" -gt 0 ] && echo "$(date -u +%H:%M:%SZ) dropped again — restarting the stability count"
    ok=0
    fails=$((fails + 1))
    # First failure, then every 10th (~5 min at the default poll) so the log proves it is alive.
    if [ "$fails" -eq 1 ] || [ $((fails % 10)) -eq 0 ]; then
      echo "$(date -u +%H:%M:%SZ) still waiting (poll $fails) — $status"
    fi
  fi
  [ "$ok" -lt "$STABLE_CHECKS" ] && sleep "$POLL_S"
done
echo "$(date -u +%H:%M:%SZ) server is up and stable"

# 2. Hold the quarantine, measured from the disconnect rather than from the server returning.
elapsed=$(( $(date +%s) - started ))
if [ "$elapsed" -lt "$QUARANTINE_S" ]; then
  wait_s=$(( QUARANTINE_S - elapsed ))
  echo "$(date -u +%H:%M:%SZ) holding ${wait_s}s more so no account rejoins within ${QUARANTINE_S}s of its disconnect"
  sleep "$wait_s"
fi

# 3. Bring it up staggered. The supervisor spaces its own launches by LAUNCH_STAGGER_S, and each bot
#    then waits LOGIN_COOLDOWN_S between its own passes.
echo "$(date -u +%H:%M:%SZ) starting the fleet: ${STAGGER_S}s between bots"
LAUNCH_STAGGER_S="$STAGGER_S" LAYER_FROM="${LAYER_FROM:-4}" \
  exec sh scripts/build-supervisor.sh
