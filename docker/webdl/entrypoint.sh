#!/bin/sh
# Container entrypoint for the video-host image.
#
# Headless is the default and starts nothing extra: the container behaves exactly as before.
#
# WEB_DL_HEADLESS=false starts Xvfb on XVFB_DISPLAY (default :99) and exports DISPLAY, so the app and the Camoufox
# browser it starts see a real display. If Xvfb cannot start, DISPLAY stays unset and the downloader reports
# "A headed browser needs a display: ..." in the admin test page instead of pretending headed mode works.
set -eu

want_headed() {
  case "$(printf '%s' "${WEB_DL_HEADLESS:-true}" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')" in
    false) return 0 ;;
    *) return 1 ;;
  esac
}

if ! want_headed; then
  exec "$@"
fi

display="${XVFB_DISPLAY:-:99}"
num="${display#:}"
socket="/tmp/.X11-unix/X${num}"

# A previous run in a restarted container can leave the socket and the lock file behind; Xvfb then refuses to start.
rm -f "/tmp/.X${num}-lock" "$socket" 2>/dev/null || true

Xvfb "$display" -screen 0 "${XVFB_SCREEN:-1280x800x24}" -nolisten tcp &
xvfb_pid=$!

# Wait for the socket rather than a fixed sleep, and give up after 10 s.
i=0
while [ ! -S "$socket" ]; do
  if ! kill -0 "$xvfb_pid" 2>/dev/null; then
    break
  fi
  i=$((i + 1))
  if [ "$i" -ge 50 ]; then
    break
  fi
  sleep 0.2
done

if [ -S "$socket" ]; then
  DISPLAY="$display"
  export DISPLAY
  echo "headed mode: Xvfb on $display (${XVFB_SCREEN:-1280x800x24})"
else
  echo "headed mode: Xvfb could not start on $display; the browser will report that no display is available" >&2
  kill "$xvfb_pid" 2>/dev/null || true
  wait "$xvfb_pid" 2>/dev/null || true
  exec "$@"
fi

# Keep this script as the parent so Xvfb never outlives the app, and pass a stop signal on to both.
# Stop Xvfb and never wait on it for more than about 5 s (a stuck server must not hold the container open).
stop_xvfb() {
  kill "$xvfb_pid" 2>/dev/null || true
  i=0
  while kill -0 "$xvfb_pid" 2>/dev/null; do
    i=$((i + 1))
    if [ "$i" -ge 25 ]; then break; fi
    sleep 0.2
  done
  kill -9 "$xvfb_pid" 2>/dev/null || true
  wait "$xvfb_pid" 2>/dev/null || true
}

app=""
stop() {
  if [ -n "$app" ]; then kill -TERM "$app" 2>/dev/null || true; fi
  stop_xvfb
}
trap stop TERM INT

# A background command in a plain shell gets /dev/null as stdin; keep the real one on fd 3.
exec 3<&0
"$@" <&3 &
app=$!
wait "$app" && status=0 || status=$?

stop_xvfb
exit "$status"
