#!/usr/bin/env bash
# attach.sh: put a file on a ticket, of any size the board allows (a video, a picture, a build, a log).
#
#   MUSTER_URL=http://board.example:8150 MUSTER_TOKEN_FILE=~/.muster/ann-token \
#   bash scripts/attach.sh T12 out/final-cut.mp4 ["a name to show"]
#
# The file is sent as the body of one request and is never held in memory whole, here or on the board. A
# picture shows and a video or a sound plays on the ticket and on the human's card; anything else is a link
# that downloads it. The board answers with the ticket; this prints the file's name, size and sha256.
#
# The token never appears on a command line: curl reads the header from its standard input.
set -euo pipefail
: "${MUSTER_URL:?set MUSTER_URL}" "${MUSTER_TOKEN_FILE:?set MUSTER_TOKEN_FILE}"
[ -r "$MUSTER_TOKEN_FILE" ] || { echo "attach: cannot read $MUSTER_TOKEN_FILE" >&2; exit 1; }
[ $# -ge 2 ] || { echo "usage: attach.sh <ticket> <file> [name]" >&2; exit 2; }
ticket="$1"; file="$2"; name="${3:-$(basename "$file")}"
[ -f "$file" ] || { echo "attach: no such file: $file" >&2; exit 1; }

lower="$(printf '%s' "$file" | tr '[:upper:]' '[:lower:]')"
case "$lower" in
  *.png) type=image/png ;; *.jpg|*.jpeg) type=image/jpeg ;; *.gif) type=image/gif ;; *.webp) type=image/webp ;;
  *.mp4|*.m4v) type=video/mp4 ;; *.webm) type=video/webm ;; *.mov) type=video/quicktime ;;
  *.mp3) type=audio/mpeg ;; *.m4a) type=audio/mp4 ;; *.wav) type=audio/wav ;; *.ogg|*.oga) type=audio/ogg ;;
  *.pdf) type=application/pdf ;; *.txt|*.log|*.md) type=text/plain ;; *.json) type=application/json ;;
  *.csv) type=text/csv ;; *.zip) type=application/zip ;; *) type=application/octet-stream ;;
esac

# the name travels in the address, so every byte outside plain letters and digits is percent-encoded
enc="$(printf '%s' "$name" | od -An -tx1 -v | tr -d ' \n' | sed 's/\(..\)/%\1/g')"

auth() { printf 'Authorization: Bearer %s\n' "$(tr -d '\r\n' < "$MUSTER_TOKEN_FILE")"; }
out="$(auth | curl -sS -m 7200 -H @- -H "Content-Type: $type" -X POST -T "$file" -w '\n%{http_code}' "$MUSTER_URL/api/tickets/$ticket/upload?name=$enc")"
code="${out##*$'\n'}"; body="${out%$'\n'*}"
if [ "$code" != 200 ]; then echo "attach: the board said $code: $body" >&2; exit 1; fi
printf '%s\n' "$body" | sed -n 's/.*"file":\({[^}]*}\).*/\1/p'
