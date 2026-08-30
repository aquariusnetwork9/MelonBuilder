#!/bin/sh
# Start the 10k west block phase across the fleet.
#
# Sharded by index here, unlike the 40k walkway. That was a chain of one-wide catwalk lines where
# slicing by index handed a bot the middle of a run with nothing under it, so it had to be sharded by
# LEVEL. This is the schematic's own plan — sorted bottom-up across the whole site, floor everywhere
# before any deck — so an index shard just gives each bot a share of each layer in turn.
set -u
cd "$(dirname "$0")/.." || exit 1

STAGGER="${TENK_STAGGER_S:-20}"
BOTS="${TENK_BOTS:-bot_1 bot_2 bot_3 bot_4 bot_5 bot_6 bot_7}"

# bot_6 and bot_7 run on this machine's IP, not their proxies. Both were locked out by
# 6b6t's VPN detection on datacenter egress (ws-2 is Linode): AQB4 was gated purely by the proxy and
# joins clean from here, AQB5 was additionally account-flagged and was cleared by the operator on
# 2026-08-13. Only the names listed here are affected; everyone else keeps their proxy.
FLEET_FORCE_DIRECT="${FLEET_FORCE_DIRECT:-bot_6,bot_7}"
export FLEET_FORCE_DIRECT

n=0
for b in $BOTS; do n=$((n + 1)); done
echo "starting the 10k block phase on $n bot(s): $BOTS"

i=0
for account in $BOTS; do
  i=$((i + 1))
  log="logs/tenk-blocks-${account}.log"
  echo "  shard $i/$n -> $account  ($log)"
  nohup sh scripts/tenk-loop.sh "$account" "$i/$n" 60 > "$log" 2>&1 &
  sleep "$STAGGER"
done
echo "10k block phase started"
