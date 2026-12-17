#!/bin/sh
# Container entrypoint for the video-host image.
#
# Headless is the default and starts no display: the container behaves as before.
#
# WEB_DL_HEADLESS=false starts Xvfb on XVFB_DISPLAY (default :99) and exports DISPLAY, so the app and the Chromium
# browser it starts see a real display. If Xvfb cannot start, DISPLAY stays unset and the downloader reports
# "A headed browser needs a display: ..." in the admin test page instead of pretending headed mode works.
#
# There is no solver service any more: Cloudflare Turnstile and interstitial challenges are cleared in the page by
# playwright-captcha's ClickSolver inside the same Chromium browser. WEB_DL_SOLVER=off turns that automatic click off,
# and a challenge then waits for the owner's saved click or his own click over VNC.
set -eu

lower() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]'
}

want_headed() {
  case "$(lower "${WEB_DL_HEADLESS:-true}")" in
    false) return 0 ;;
    *) return 1 ;;
  esac
}

display=""
xvfb_pid=""
vnc_pid=""
ws_pid=""

if want_headed; then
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
    xvfb_pid=""
    display=""
  fi
fi

# ---- Screen sharing: only in headed mode, and only with a password ----------------------------------------------------
#
# A challenge that no automatic path clears needs a person. With this the owner opens the real browser in his own
# browser and clicks the tick box himself, and that click is a real click on the page. No password means no VNC: an open
# screen is a remote keyboard on the container, so there is no default one.
vnc_password="${WEB_DL_VNC_PASSWORD:-}"
vnc_port="${WEB_DL_VNC_PORT:-6080}"

stop_vnc() {
  if [ -n "$ws_pid" ]; then kill "$ws_pid" 2>/dev/null || true; fi
  if [ -n "$vnc_pid" ]; then kill "$vnc_pid" 2>/dev/null || true; fi
  if [ -n "$ws_pid" ]; then wait "$ws_pid" 2>/dev/null || true; fi
  if [ -n "$vnc_pid" ]; then wait "$vnc_pid" 2>/dev/null || true; fi
  ws_pid=""
  vnc_pid=""
}

start_vnc() {
  pass_file="/tmp/.rift-vnc-pass"
  if ! x11vnc -storepasswd "$vnc_password" "$pass_file" >/dev/null 2>&1; then
    echo "screen sharing: off (x11vnc could not write its password file)" >&2
    return 0
  fi
  # `-localhost` keeps the raw VNC server on the loopback: only websockify reaches it, and it still asks for the password.
  x11vnc -display "$display" -rfbauth "$pass_file" -rfbport 5900 -localhost -forever -shared -noxdamage -quiet &
  vnc_pid=$!
  sleep 0.5
  if ! kill -0 "$vnc_pid" 2>/dev/null; then
    echo "screen sharing: off (x11vnc exited: the display $display did not accept it)" >&2
    vnc_pid=""
    return 0
  fi
  websockify --web /usr/share/novnc "$vnc_port" 127.0.0.1:5900 &
  ws_pid=$!
  sleep 0.3
  if ! kill -0 "$ws_pid" 2>/dev/null; then
    echo "screen sharing: off (websockify exited: is port $vnc_port in use?)" >&2
    stop_vnc
    return 0
  fi
  echo "screen sharing: display $display on port $vnc_port (open /vnc.html on that port; the password is WEB_DL_VNC_PASSWORD)"
}

if [ -n "$vnc_password" ]; then
  if [ -n "$display" ]; then
    start_vnc
  else
    echo "screen sharing: off (it needs a headed browser: WEB_DL_HEADLESS=false)"
  fi
else
  echo "screen sharing: off (WEB_DL_VNC_PASSWORD is not set)"
fi

# Name the browser stack in every container log, so the owner can tell at once which image is running. A missing path is
# only a line here: the downloader itself reports the missing interpreter or browser stack in the admin test page.
browser_python="${WEB_DL_PYTHON:-/opt/webdl/bin/python}"
browser_script="${WEB_DL_SCRIPT:-/app/scripts/browser/capture.py}"
if [ -x "$browser_python" ] && [ -r "$browser_script" ]; then
  echo "browser: Chromium via Patchright (Playwright fallback) + playwright-captcha; python $browser_python; script $browser_script"
else
  echo "browser: missing interpreter or capture script (python $browser_python, script $browser_script)"
fi
solver_off=no
case "$(lower "${WEB_DL_SOLVER:-on}")" in
  off | 0 | false | no) solver_off=yes ;;
esac
case "$(lower "${WEB_DL_CFSOLVE:-}")" in
  off | 0 | false | no) solver_off=yes ;;
esac
if [ "$solver_off" = yes ]; then
  echo "solver: off: a challenge waits for your saved or manual click"
else
  echo "solver: on (playwright-captcha ClickSolver in the page)"
fi

# Keep this script as the parent so nothing outlives the app, and pass a stop signal on to every child.
# Stop Xvfb and never wait on it for more than about 5 s (a stuck server must not hold the container open).
stop_xvfb() {
  if [ -z "$xvfb_pid" ]; then return 0; fi
  kill "$xvfb_pid" 2>/dev/null || true
  i=0
  while kill -0 "$xvfb_pid" 2>/dev/null; do
    i=$((i + 1))
    if [ "$i" -ge 25 ]; then break; fi
    sleep 0.2
  done
  kill -9 "$xvfb_pid" 2>/dev/null || true
  wait "$xvfb_pid" 2>/dev/null || true
  xvfb_pid=""
}

app=""
stop() {
  if [ -n "$app" ]; then kill -TERM "$app" 2>/dev/null || true; fi
  stop_vnc
  stop_xvfb
}
trap stop TERM INT

# A background command in a plain shell gets /dev/null as stdin; keep the real one on fd 3.
exec 3<&0
"$@" <&3 &
app=$!
wait "$app" && status=0 || status=$?

stop_vnc
stop_xvfb
exit "$status"
