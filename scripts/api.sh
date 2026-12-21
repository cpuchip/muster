#!/usr/bin/env bash
# api.sh: one call to the board from a shell, for a seat that has no MCP client wired.
#
#   MUSTER_URL=http://board.example:8150 MUSTER_TOKEN_FILE=~/.muster/token bash scripts/api.sh GET /api/me
#   bash scripts/api.sh POST /api/tickets/T12/claim
#   bash scripts/api.sh POST /api/tickets/T12/note '{"text":"half way; the parser is done"}'
#
# The token is read from its file and handed to curl on standard input, so it never appears on a command line
# and is never printed. A call the board refuses (any 4xx or 5xx) still prints the board's answer and exits 22, and a
# call that never reaches the board exits with curl's own code, so a script can branch on $?. The closing newline goes
# only to a terminal, so a download through api.sh is byte-equal to the board's answer (T417).
url="${MUSTER_URL:?set MUSTER_URL}"; tf="${MUSTER_TOKEN_FILE:-$HOME/.muster/token}"
[ -r "$tf" ] || { echo "api.sh: cannot read the token file $tf" >&2; exit 2; }
[ $# -ge 2 ] || { echo "usage: api.sh METHOD PATH [JSON]" >&2; exit 2; }
auth() { printf 'Authorization: Bearer %s\n' "$(tr -d '\r\n' < "$tf")"; }
if [ "$1" = GET ]; then auth | curl -sS --fail-with-body -m 15 -H @- "$url$2"
else auth | curl -sS --fail-with-body -m 15 -H @- -X "$1" "$url$2" -H 'Content-Type: application/json' -d "${3:-{\}}"; fi
rc=${PIPESTATUS[1]}
[ -t 1 ] && echo
exit "$rc"
