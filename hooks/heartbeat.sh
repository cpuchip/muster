#!/usr/bin/env bash
# heartbeat.sh: keep a seat's leases alive without the model having to remember.
#
# Wire it as a hook that runs at the end of a turn (Claude Code: a Stop hook; other agents: whatever runs after a
# turn). It renews every ticket the seat holds and prints one line if the board has something for the seat.
#
#   MUSTER_URL=http://board.example:8150 MUSTER_TOKEN_FILE=~/.muster/token bash hooks/heartbeat.sh
#
# It never fails the turn: if the board is down, it says nothing and exits 0. The token never appears on a
# command line: curl reads it from a config handed over on a file descriptor.
url="${MUSTER_URL:-}"; tf="${MUSTER_TOKEN_FILE:-$HOME/.muster/token}"
[ -n "$url" ] && [ -r "$tf" ] || exit 0
clean() { printf '%s' "$1" | tr -cd 'A-Za-z0-9._ -' | cut -c1-60; }
auth() { printf 'header = "Authorization: Bearer %s"\n' "$(tr -d '\r\n' < "$tf")"; }
out="$(printf '{"vendor":"%s","box":"%s"}' "$(clean "${MUSTER_VENDOR:-}")" "$(clean "${MUSTER_BOX:-$(hostname)}")" \
  | curl -fsS -m 5 -K <(auth) -X POST "$url/api/heartbeat" -H 'Content-Type: application/json' --data-binary @- 2>/dev/null)" || exit 0
n="$(printf '%s' "$out" | sed -n 's/.*"inbox":\([0-9]*\).*/\1/p')"
[ "${n:-0}" -gt 0 ] 2>/dev/null && echo "muster: the board has $n item(s) for you (muster_inbox). Each is a nudge; read the ticket."
exit 0
