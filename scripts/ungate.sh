#!/bin/sh
# Put a sidelined account back in the fleet: sh scripts/ungate.sh ACCOUNT [ACCOUNT...]
#
# Run this AFTER clearing the verification at the link the gate log printed, through that account's
# own proxy. With no arguments it lists what is currently gated and what it is waiting on.
set -u
cd "$(dirname "$0")/.." || exit 1
. "$(dirname "$0")/gatestate.sh"

BOTS="${TENK_BOTS:-bot_1 bot_2 bot_3 bot_4 bot_5 bot_6 bot_7}"

if [ "$#" -eq 0 ]; then
  any=0
  for b in $BOTS; do
    st=$(gate_status "$b")
    case "$st" in
      active) ;;
      cooling*) any=1; echo "$b: cooling down, retries on its own in $(( $(echo "$st" | cut -d' ' -f2) / 60 ))m" ;;
      sidelined*) any=1; echo "$b: SIDELINED — verify $(echo "$st" | cut -d' ' -f2-), then: sh scripts/ungate.sh $b" ;;
    esac
  done
  [ "$any" -eq 0 ] && echo "nothing is gated — all $(echo "$BOTS" | wc -w | tr -d ' ') accounts are in the fleet"
  exit 0
fi

for a in "$@"; do
  f=$(gate_file "$a")
  if [ -f "$f" ]; then
    rm -f "$f"
    echo "$a: back in the active fleet (it joins at the next phase boundary)"
  else
    echo "$a: was not gated, nothing to do"
  fi

  # THERE ARE TWO GATE STORES AND THEY MUST NOT DISAGREE.
  #
  # src/fleet/authgate.ts keeps .auth-gates.json — the rendezvous the BOTS write and the PANEL reads,
  # so a human can see the code to type. logs/gates/ is the SCHEDULER: attempts, backoff, sidelining.
  # Different jobs, both legitimate, but clearing only one leaves the panel showing a pending gate
  # that nothing is waiting on. Right now .auth-gates.json holds six of seven accounts, several of
  # them building normally at this moment.
  node -e '
    const { clearGate } = await import("./dist/fleet/authgate.js");
    clearGate(process.argv[1]);
  ' --input-type=module "$a" 2>/dev/null \
    && echo "$a: also cleared from .auth-gates.json (the panel banner)" \
    || true
done
