# Verification-gate state, shared by build-phase.sh (which records gates) and build-supervisor.sh
# (which decides who is allowed to launch). Sourced, not executed.
#
# THE POLICY IS THE OPERATOR'S, 2026-08-14:
#
#   "if a bot gets gated, just let it sit, dont let it hang the rest of the system, if its gated, set
#    a 5 minute retry timer, then increase the timing for every failed login by a random amount of
#    minutes, minimum of 3 minutes, max of 5, cummulative, up to a final 4th attempt, then log the
#    failure, and take the bot out of active fleet until I verify or fix the issue."
#
# So: 4 login attempts total, and the waits before attempts 2, 3 and 4 are
#
#   w1 = 300s                      (5 minutes)
#   w2 = w1 + rand(180..300)       (cumulative, so 8-10 min)
#   w3 = w2 + rand(180..300)       (11-15 min)
#
# After the 4th gate the account is SIDELINED and stays out until a human clears it.
#
# WHERE THE WAITING HAPPENS IS THE WHOLE POINT. A gated bot's phase shell exits IMMEDIATELY — it
# never sleeps inside a phase — because the supervisor waits for every shell before it re-probes, so
# a bot sleeping 15 minutes on a retry timer would hold six working bots hostage. That is exactly the
# failure this replaces: on 2026-08-14 one gated account stalled the fleet for 44 minutes. The timer
# instead lives HERE, on disk, and the supervisor consults it when it picks the roster for the next
# phase. The bot "sits" without anything waiting on it.
#
# The cost of that choice, stated plainly: retries ride the phase cadence, so a 5-minute timer really
# means "the first phase boundary at or after 5 minutes". Phases run minutes to an hour. Retrying
# faster would mean either blocking a phase or launching bots mid-phase against a shard split that
# has already been handed out, and neither is worth it for an account that needs a human anyway.

GATE_DIR="${GATE_DIR:-logs/gates}"

# Account names come from $TENK_BOTS and end up in a path. Mojang's charset is [A-Za-z0-9_] and
# nothing here should ever contain a slash or a dot, so anything else is dropped rather than
# escaped — a name that needs escaping is a name we should not be building a filename from.
gate_file() {
  _clean=$(printf '%s' "$1" | tr -cd 'A-Za-z0-9_')
  # A NAME THAT SANITISES TO NOTHING MUST NOT BECOME THE DIRECTORY ITSELF.
  #
  # `gate_file "..."` returned "$GATE_DIR/", so gate_record's redirect hit a directory, the write
  # failed, and it still printed "sitting out 5m 0s" — announcing a schedule it had not set, leaving
  # the account active forever. Silent loss, announced as success, which is the worst shape a failure
  # can have. A name we cannot represent is a name we refuse.
  if [ -z "$_clean" ]; then
    printf '%s/__invalid__' "$GATE_DIR"
    return 1
  fi
  printf '%s/%s' "$GATE_DIR" "$_clean"
}

# READ ONE FIELD, AND ONLY BELIEVE A PLAIN NON-NEGATIVE INTEGER THAT FITS.
#
# Three real corruptions, all confirmed by adversarial review, all of which made gate_status answer
# WRONGLY rather than fail:
#   - a zero-byte file (truncating `>` redirect, or a phase shell SIGTERMed mid-write at the cap) gave
#     _n=0 _after=0, and the "_after -eq 0" sentinel then read it as SIDELINED FOREVER, with an empty
#     URL so the operator had nothing to open;
#   - an all-digit but huge value made `[` abort with "integer expected", and the function fell through
#     to echoing "active" — a gated bot reported as fine;
#   - a file with NO SPACES defeated field extraction entirely, because `cut` without -s echoes the
#     whole line when the delimiter is absent, so every field became the same value.
# Anything that is not a plain integer of sane width is treated as absent, which fails toward "this
# account is usable" for a missing record and is checked explicitly for the empty-file case below.
gate_field() {
  _v=$(cut -s -d' ' -f"$2" < "$1" 2>/dev/null | tr -d '\r')
  case "$_v" in
    ''|*[!0-9]*) echo 0; return 0 ;;
  esac
  if [ "${#_v}" -gt 12 ]; then echo 0; return 0; fi
  echo "$_v"
}

# Seconds to add to the previous wait: 180..300, inclusive-ish. $$ mixed into the seed because awk's
# bare srand() is seeded from the clock at 1-second resolution, and two shells gating in the same
# second would otherwise pick the same "random" number.
gate_jitter() {
  awk -v s="$$" 'BEGIN { srand(s + systime()); print int(180 + rand() * 121) }'
}

# Record a gate for an account. Echoes one human-readable line describing what happens next.
# Fields on disk, space separated: attempts last_wait retry_after url
gate_record() {
  _acct="$1"; _url="${2:-none}"
  mkdir -p "$GATE_DIR" 2>/dev/null || true
  if ! _f=$(gate_file "$_acct"); then
    # Say so instead of announcing a schedule we did not set. See gate_file.
    echo "GATED $_acct: CANNOT RECORD — the account name has no usable characters, so the retry policy is not running for it."
    return 1
  fi
  _prev_n=0
  _prev_w=0
  if [ -s "$_f" ]; then
    _prev_n=$(gate_field "$_f" 1)
    _prev_w=$(gate_field "$_f" 2)
  fi

  _n=$((_prev_n + 1))
  if [ "$_n" -ge "${GATE_MAX_ATTEMPTS:-4}" ]; then
    # retry_after 0 is the sentinel for "never, until a human says so".
    printf '%s 0 0 %s\n' "$_n" "$_url" > "$_f"
    echo "GATED $_acct: attempt $_n of ${GATE_MAX_ATTEMPTS:-4} — SIDELINED, out of the active fleet until verified."
    echo "GATED $_acct: verify at $_url from the account's own exit IP, then: sh scripts/ungate.sh $_acct"
    return 0
  fi

  if [ "$_prev_w" -eq 0 ]; then
    _w="${GATE_FIRST_WAIT_S:-300}"
  else
    _w=$((_prev_w + $(gate_jitter)))
  fi
  _after=$(( $(date +%s) + _w ))
  printf '%s %s %s %s\n' "$_n" "$_w" "$_after" "$_url" > "$_f"
  echo "GATED $_acct: attempt $_n of ${GATE_MAX_ATTEMPTS:-4} — sitting out $((_w / 60))m $((_w % 60))s, then it retries on its own."
}

# 'active' | 'cooling <seconds-left>' | 'sidelined <url>'
gate_status() {
  _f=$(gate_file "$1") || { echo active; return 0; }
  [ -f "$_f" ] || { echo active; return 0; }
  # An UNREADABLE record is not a sidelined account. A zero-byte or garbled file says nothing about
  # this account, and treating "I cannot read this" as "banned until a human intervenes" quietly
  # removed working bots from the fleet with no URL to act on. Drop it and let the account run; if it
  # really is gated, the next login says so and writes a clean record.
  if [ ! -s "$_f" ] || [ "$(gate_field "$_f" 1)" -eq 0 ]; then
    rm -f "$_f"
    echo active
    return 0
  fi
  _n=$(gate_field "$_f" 1)
  _after=$(gate_field "$_f" 3)
  _url=$(cut -s -d' ' -f4 "$_f" 2>/dev/null | tr -d '\r')
  if [ "$_n" -ge "${GATE_MAX_ATTEMPTS:-4}" ] || [ "$_after" -eq 0 ]; then
    echo "sidelined ${_url:-none}"
    return 0
  fi
  _now=$(date +%s)
  if [ "$_now" -lt "$_after" ]; then
    echo "cooling $((_after - _now))"
    return 0
  fi
  echo active
}

# A SUCCESSFUL LOGIN IS THE ONLY HONEST PROOF A GATE IS GONE.
#
# Gates do clear by themselves — bot_4 was gated at 06:07 on 2026-08-14 and was spawning
# normally by 06:55 with nothing done to it. Without this the attempt counter would only ever climb,
# and an account that recovered on its own would still be sidelined on its next unlucky gate because
# it was already three strikes deep from hours earlier. Only called when a pass actually spawned, so
# it cannot be fooled by a pass that failed some other way.
gate_clear() {
  _f=$(gate_file "$1")
  [ -f "$_f" ] || return 0
  rm -f "$_f"
  echo "$1: previously gated, logged in fine — gate state cleared."
}
