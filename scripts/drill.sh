#!/usr/bin/env bash
# drill.sh: run on the machine that keeps the second copy (cron, once a day).
#
#   MUSTER_URL=http://board.example:8150 MUSTER_TOKEN_FILE=~/.muster/reporter-token \
#   MUSTER_BACKUPS=~/muster-backups bash scripts/drill.sh
#
# It pulls the whole record from the board with a reporter token, keeps it as today's file, proves the file is
# whole by replaying it (muster verify: every fingerprint must match, and every attached file it names must be
# here with the right bytes), tells the board whether that passed, and
# prunes old copies (14 daily, then one per week for 8 weeks; MUSTER_KEEP_DAILY sets the 14). A copy that was never
# replayed is not a backup.
#
# MUSTER_EVERY_HOURS (default 24) is how often this machine runs it, and the board is told, so a copy that stops is
# named on the board and pages the human even while another copy still reports. Under 24, each run keeps its own
# file, hourly/muster-<day>T<hour>.jsonl, and the last MUSTER_KEEP_HOURLY (default 48) are kept. A daily run and an
# hourly one may share MUSTER_BACKUPS: they share the attached files and prune only their own copies.
#
# The token never appears on a command line (where any user of the box could read it in the process list): curl
# reads the header from its standard input.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
: "${MUSTER_URL:?set MUSTER_URL}" "${MUSTER_TOKEN_FILE:?set MUSTER_TOKEN_FILE}"
[ -r "$MUSTER_TOKEN_FILE" ] || { echo "drill: cannot read $MUSTER_TOKEN_FILE" >&2; exit 1; }
dir="${MUSTER_BACKUPS:-$HOME/muster-backups}"
mkdir -p "$dir"; chmod 700 "$dir"
every="${MUSTER_EVERY_HOURS:-24}"; keep="${MUSTER_KEEP_HOURLY:-48}"; keepd="${MUSTER_KEEP_DAILY:-14}"
case "$every$keep$keepd" in *[!0-9]*|'') echo "drill: MUSTER_EVERY_HOURS, MUSTER_KEEP_HOURLY and MUSTER_KEEP_DAILY are whole numbers" >&2; exit 1 ;; esac
[ "$every" -ge 1 ] && [ "$every" -le 168 ] && [ "$keep" -ge 1 ] && [ "$keepd" -ge 1 ] || { echo "drill: MUSTER_EVERY_HOURS is 1 to 168, MUSTER_KEEP_HOURLY and MUSTER_KEEP_DAILY at least 1" >&2; exit 1; }
day="$(date -u +%Y-%m-%d)"
if [ "$every" -lt 24 ]; then
  mkdir -p "$dir/hourly"; chmod 700 "$dir/hourly"
  file="$dir/hourly/muster-$(date -u +%Y-%m-%dT%H).jsonl"
else
  file="$dir/muster-$day.jsonl"
fi

auth() { printf 'Authorization: Bearer %s\n' "$(tr -d '\r\n' < "$MUSTER_TOKEN_FILE")"; }

report() { # pass(true|false) detail-json
  auth | curl -fsS -m 20 -H @- -X POST "$MUSTER_URL/api/drills" -H 'Content-Type: application/json' \
    -d "{\"kind\":\"restore\",\"pass\":$1,\"every\":$every,\"detail\":$2}" >/dev/null || echo "drill: could not report to the board" >&2
}

# A board that is down cannot say so itself. If the record cannot be fetched, this machine pages the human
# directly (optional: MUSTER_NTFY_URL is the full topic address, MUSTER_NTFY_TOKEN_FILE its token).
page() {
  [ -n "${MUSTER_NTFY_URL:-}" ] || return 0
  if [ -r "${MUSTER_NTFY_TOKEN_FILE:-}" ]; then
    printf 'Authorization: Bearer %s\n' "$(tr -d '\r\n' < "$MUSTER_NTFY_TOKEN_FILE")" \
      | curl -fsS -m 15 -H @- -H "Title: $1" -H 'Priority: 4' -H 'Tags: warning' -d "$2" "$MUSTER_NTFY_URL" >/dev/null
  else
    curl -fsS -m 15 -H "Title: $1" -H 'Priority: 4' -H 'Tags: warning' -d "$2" "$MUSTER_NTFY_URL" >/dev/null
  fi || echo "drill: could not page" >&2
}

if ! auth | curl -fsS -m 120 -H @- "$MUSTER_URL/api/backup" -o "$file.tmp"; then
  report false '{"error":"could not fetch the backup"}'; rm -f "$file.tmp"
  page 'The agent board cannot be reached' 'The backup machine could not fetch the record today. The board may be down.'
  exit 1
fi
mv "$file.tmp" "$file"; chmod 600 "$file"

# the attached files: kept once each by sha256, so only the ones this machine lacks are fetched. They are never
# pruned here (any kept backup may name them), so put MUSTER_BACKUPS on a disk with room: the verify line this
# script reports says how many files a backup names and how many bytes they are.
mkdir -p "$dir/files"; chmod 700 "$dir/files"
if list="$(auth | curl -fsS -m 60 -H @- "$MUSTER_URL/api/backup/files")"; then
  for sha in $(printf '%s' "$list" | grep -o '"sha256":"[0-9a-f]\{64\}"' | cut -d'"' -f4); do
    # a kept copy is trusted by its bytes, not its name: one that no longer hashes to its name is fetched again
    if [ -s "$dir/files/$sha" ] && [ "$(sha256sum < "$dir/files/$sha" | cut -d' ' -f1)" = "$sha" ]; then continue; fi
    # a file may be a video of a gigabyte: two hours, and a stalled transfer gives up after a minute of nothing
    # the temporary name carries this run's pid, so a daily and an hourly run fetching one file never collide
    auth | curl -fsS -m 7200 --speed-limit 1024 --speed-time 60 -H @- "$MUSTER_URL/api/backup/files/$sha" -o "$dir/files/$sha.tmp.$$" && mv "$dir/files/$sha.tmp.$$" "$dir/files/$sha" || rm -f "$dir/files/$sha.tmp.$$"
  done
fi

if out="$(node --disable-warning=ExperimentalWarning "$here/bin/muster.mjs" verify "$file" --files "$dir/files")"; then
  report true "$out"
else
  case "$out" in '{'*) report false "$out" ;; *) report false '{"error":"verify failed"}' ;; esac
  exit 1
fi

if [ "$every" -lt 24 ]; then
  # keep the last $keep of this machine's more-than-daily copies
  ls "$dir"/hourly/muster-*.jsonl 2>/dev/null | sort -r | awk -v k="$keep" 'NR>k' | while read -r f; do rm -f "$f"; done
else
  # keep $keepd daily copies (14 unless set), then Sundays for 8 weeks
  ls "$dir"/muster-*.jsonl 2>/dev/null | sort -r | awk -v k="$keepd" 'NR>k' | while read -r f; do
    d="$(basename "$f" .jsonl)"; d="${d#muster-}"
    age=$(( ( $(date -u +%s) - $(date -u -d "$d" +%s) ) / 86400 ))
    if [ "$(date -u -d "$d" +%u)" != 7 ] || [ "$age" -gt 70 ]; then rm -f "$f"; fi
  done
fi
echo "drill ok: $file"
