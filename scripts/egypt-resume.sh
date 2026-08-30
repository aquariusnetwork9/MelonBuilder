#!/bin/sh
# Finish the Egypt rehomes, then put all six bots on the floor with even shards.
#
# Written to survive a context compaction: everything below is what the fleet needs to keep building
# without anyone watching. Homes go AT THE SUPPLY CHEST (never the beds — bots wedge in them and the
# restock walk across the ledge fails), the pass is bounded to layer 0 so the ceiling cannot seal the
# tower interior, and BLOCK_FLY defaults to 'auto' so bots walk unless the work leaves the ground.
cd /c/Users/hellj/StashBuilder || exit 1
SITE=sites/melonbank-stash-40k-a.build.json

# 1. Wait out bot_2's rehome (it is grinding a teleport cooldown), then rehome bot_6.
while wmic process where "name='node.exe'" get CommandLine 2>/dev/null | grep -q "errand-walk-rehome"; do sleep 20; done
echo "$(date -u +%H:%M:%S) TTR rehome finished"
STASH_BUILD_FILE=$SITE WALK_MS=240000 node scripts/errand-walk-rehome.mjs bot_6 >> logs/rehome-aq4-egypt.log 2>&1
echo "$(date -u +%H:%M:%S) bot_6 rehome finished"

# 2. Clear any stragglers, then launch all six on even shards.
for p in $(wmic process get ProcessId,CommandLine 2>/dev/null | grep -E 'sh\.exe" scripts/block-loop\.sh' | grep -oE '[0-9]+ *$'); do taskkill //PID "$p" //F >/dev/null 2>&1; done
sleep 3
for p in $(wmic process where "name='node.exe'" get ProcessId,CommandLine 2>/dev/null | grep "index.js blocks" | grep -oE '[0-9]+ *$'); do taskkill //PID "$p" //F >/dev/null 2>&1; done
sleep 5

i=1
for acct in bot_7 bot_6 bot_5 bot_2 bot_1 bot_4; do
  STASH_BUILD_FILE=$SITE BLOCK_ANCHOR_UNCHECKED=1 BLOCK_MAX_LAYER=0 \
    nohup sh scripts/block-loop.sh "$acct" "$i/6" 40 >> "logs/egypt-six-$acct.log" 2>&1 &
  echo "$(date -u +%H:%M:%S) $acct -> shard $i/6, floor only, walk-first"
  i=$((i + 1))
  sleep 5
done
echo "$(date -u +%H:%M:%S) all six launched"
