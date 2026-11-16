#!/usr/bin/env bash
# heartbeat.sh: keep a seat's leases alive without the model having to remember.
#
# Wire it as a hook that runs at the end of a turn (Claude Code: a Stop hook; other agents: whatever runs after a
# turn). It renews every ticket the seat holds and prints one line if the board has something for the seat.
#
#   MUSTER_URL=http://board.example:8150 MUSTER_TOKEN_FILE=~/.muster/token bash hooks/heartbeat.sh
#
# It never fails the turn: if the board is down, it says nothing and exits 0.
url="${MUSTER_URL:-}"; tf="${MUSTER_TOKEN_FILE:-$HOME/.muster/token}"
[ -n "$url" ] && [ -r "$tf" ] || exit 0
out="$(curl -fsS -m 5 -X POST "$url/api/heartbeat" -H "Authorization: Bearer $(cat "$tf")" -H 'Content-Type: application/json' \
  -d "{\"vendor\":\"${MUSTER_VENDOR:-}\",\"box\":\"${MUSTER_BOX:-$(hostname)}\"}" 2>/dev/null)" || exit 0
n="$(printf '%s' "$out" | sed -n 's/.*"inbox":\([0-9]*\).*/\1/p')"
[ "${n:-0}" -gt 0 ] 2>/dev/null && echo "muster: the board has $n item(s) for you (muster_inbox)."
exit 0
