#!/usr/bin/env bash
# drill.sh: run on the machine that keeps the second copy (cron, once a day).
#
#   MUSTER_URL=http://board.example:8150 MUSTER_TOKEN_FILE=~/.muster/reporter-token \
#   MUSTER_BACKUPS=~/muster-backups bash scripts/drill.sh
#
# It pulls the whole record from the board with a reporter token, keeps it as today's file, proves the file is
# whole by replaying it (muster verify: every fingerprint must match), tells the board whether that passed, and
# prunes old copies (14 daily, then one per week for 8 weeks). A copy that was never replayed is not a backup.
#
# The token never appears on a command line (where any user of the box could read it in the process list): curl
# reads it from a config handed over on a file descriptor.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
: "${MUSTER_URL:?set MUSTER_URL}" "${MUSTER_TOKEN_FILE:?set MUSTER_TOKEN_FILE}"
[ -r "$MUSTER_TOKEN_FILE" ] || { echo "drill: cannot read $MUSTER_TOKEN_FILE" >&2; exit 1; }
dir="${MUSTER_BACKUPS:-$HOME/muster-backups}"
mkdir -p "$dir"; chmod 700 "$dir"
day="$(date -u +%Y-%m-%d)"
file="$dir/muster-$day.jsonl"

auth() { printf 'header = "Authorization: Bearer %s"\n' "$(tr -d '\r\n' < "$MUSTER_TOKEN_FILE")"; }

report() { # pass(true|false) detail-json
  printf '{"kind":"restore","pass":%s,"detail":%s}' "$1" "$2" \
    | curl -fsS -m 20 -K <(auth) -X POST "$MUSTER_URL/api/drills" -H 'Content-Type: application/json' --data-binary @- >/dev/null \
    || echo "drill: could not report to the board" >&2
}

if ! curl -fsS -m 120 -K <(auth) "$MUSTER_URL/api/backup" -o "$file.tmp"; then
  report false '{"error":"could not fetch the backup"}'; rm -f "$file.tmp"; exit 1
fi
mv "$file.tmp" "$file"; chmod 600 "$file"

if out="$(node --disable-warning=ExperimentalWarning "$here/bin/muster.mjs" verify "$file")"; then
  report true "$out"
else
  case "$out" in '{'*) report false "$out" ;; *) report false '{"error":"verify failed"}' ;; esac
  exit 1
fi

# keep 14 daily copies, then Sundays for 8 weeks
ls "$dir"/muster-*.jsonl 2>/dev/null | sort -r | awk 'NR>14' | while read -r f; do
  d="$(basename "$f" .jsonl)"; d="${d#muster-}"
  age=$(( ( $(date -u +%s) - $(date -u -d "$d" +%s) ) / 86400 ))
  if [ "$(date -u -d "$d" +%u)" != 7 ] || [ "$age" -gt 70 ]; then rm -f "$f"; fi
done
echo "drill ok: $file"
