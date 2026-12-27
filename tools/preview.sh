#!/usr/bin/env bash
# Start the current checkout's static preview independently of the assistant proxy.
set -euo pipefail
cd "$(dirname "$0")/.."

PORT="${PORT:-4173}"
if ! [[ "$PORT" =~ ^[0-9]+$ ]] || [ "$PORT" -lt 1024 ] || [ "$PORT" -gt 65535 ]; then
  echo "PORT must be between 1024 and 65535." >&2
  exit 1
fi
URL="http://127.0.0.1:${PORT}/index.html"
LOG="${TMPDIR:-/tmp}/locus-preview-${PORT}.log"

preview_matches() {
  curl --fail --silent --max-time 3 "$URL" | cmp -s index.html -
}

if preview_matches; then
  echo "Preview ready: $URL"
  exit 0
fi
if [ "${1:-}" = "--check" ]; then
  echo "Current checkout is unavailable at $URL" >&2
  exit 1
fi
if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "Port $PORT belongs to another service. Leave it running and use PORT=4174 bash tools/preview.sh." >&2
  exit 1
fi

SERVER_PID=""
if [ "$(uname -s)" = "Darwin" ]; then
  # launchd keeps the preview alive when the invoking terminal is cleaned up.
  launchctl submit -l "com.locus.preview.${PORT}" -o "$LOG" -e "$LOG" -- \
    "$(command -v python3)" -m http.server "$PORT" --bind 127.0.0.1 --directory "$PWD"
else
  nohup python3 -m http.server "$PORT" --bind 127.0.0.1 --directory "$PWD" >"$LOG" 2>&1 < /dev/null &
  SERVER_PID=$!
fi
for attempt in {1..20}; do
  if preview_matches; then
    echo "Preview ready: $URL"
    echo "Log: $LOG"
    exit 0
  fi
  if [ -n "$SERVER_PID" ] && ! kill -0 "$SERVER_PID" 2>/dev/null; then
    break
  fi
  sleep 0.25
done
echo "Preview failed to start. See $LOG" >&2
exit 1
