#!/bin/sh
# Container entrypoint for the video-host image.
#
# Headless is the default and starts no display: the container behaves as before.
#
# WEB_DL_HEADLESS=false starts Xvfb on XVFB_DISPLAY (default :99) and exports DISPLAY, so the app and the Camoufox
# browser it starts see a real display. If Xvfb cannot start, DISPLAY stays unset and the downloader reports
# "A headed browser needs a display: ..." in the admin test page instead of pretending headed mode works.
#
# The Turnstile token service (scripts/ezsolver/, MIT) starts here too, unless WEB_DL_SOLVER=off. It runs its own Chrome
# and needs a display of its own: the Xvfb below when the browser is headed, else its own Xvfb on :99. This script waits
# for GET /health before the app starts, and starts the app anyway when the service never comes up: a dead service must
# never keep Rift down, it only means a stuck challenge waits for the owner's own click.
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
solver_pid=""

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

# ---- The Turnstile token service (EzSolver) --------------------------------------------------------------------------
#
# One long-running service next to the app: it keeps one Chrome open and answers a token for a sitekey. It listens on the
# loopback only (`EZ_SOLVER_PORT`, default 8191) and is never published, so it has no port in EXPOSE and no compose port.
#
# The wait is bounded: the app must start even when the service never answers. A row that needs a token then says the
# service is not there and asks for the owner's own click.
solver_port="${EZ_SOLVER_PORT:-8191}"
solver_ready="${EZ_SOLVER_READY_S:-90}"
# A value that is not a whole number would make the wait below endless: fall back to 90 s.
case "$solver_ready" in
  '' | *[!0-9]*) solver_ready=90 ;;
esac
case "$solver_port" in
  '' | *[!0-9]*) solver_port=8191 ;;
esac

solver_wanted() {
  case "$(lower "${WEB_DL_SOLVER:-on}")" in
    off | 0 | false | no) return 1 ;;
    *) return 0 ;;
  esac
}

stop_solver() {
  if [ -n "$solver_pid" ]; then
    kill -TERM "$solver_pid" 2>/dev/null || true
    wait "$solver_pid" 2>/dev/null || true
    solver_pid=""
  fi
}

start_solver() {
  if ! solver_wanted; then
    echo "solver: off (WEB_DL_SOLVER=off): a challenge that needs a token waits for your click"
    return 0
  fi
  if [ ! -f /app/scripts/ezsolver/supervise.py ]; then
    echo "solver: not installed (/app/scripts/ezsolver/supervise.py is missing): the token path is off"
    return 0
  fi
  # The service needs `nodriver`, which lives in the Camoufox virtualenv, not in the system python.
  solver_python="/opt/camoufox/bin/python"
  if [ ! -x "$solver_python" ]; then
    solver_python="python3"
  fi
  # service.py reads PORT, the rest reads EZ_SOLVER_PORT: both are passed so they cannot disagree.
  PORT="$solver_port" EZ_SOLVER_PORT="$solver_port" "$solver_python" /app/scripts/ezsolver/supervise.py &
  solver_pid=$!

  i=0
  while :; do
    if curl -fsS -m 2 "http://127.0.0.1:${solver_port}/health" >/dev/null 2>&1; then
      echo "solver: ready after ${i} s"
      return 0
    fi
    if [ "$i" -ge "$solver_ready" ]; then
      break
    fi
    # A supervisor that already gave up (the restart cap) will never answer: say so at once, not after 90 s.
    if ! kill -0 "$solver_pid" 2>/dev/null; then
      break
    fi
    i=$((i + 1))
    sleep 1
  done
  echo "solver: not ready after ${i} s (the token path is off; a row will ask for your click)"
}

# Name the Rust Cloudflare solver (`cfsolve`) in every container log. Even a missing binary prints a `cfsolve:` line:
# the owner can tell at once which image is running and whether the source `/l` call will try it first.
log_cfsolve() {
  cfsolve_bin="${CFSOLVE_BIN:-/usr/local/bin/cfsolve}"
  if [ ! -x "$cfsolve_bin" ]; then
    echo "cfsolve: not installed ($cfsolve_bin is missing)"
    return 0
  fi
  cfsolve_commit="${CFSOLVE_COMMIT:-}"
  if [ -z "$cfsolve_commit" ] && [ -r /opt/cfsolve/COMMIT ]; then
    cfsolve_commit=$(cat /opt/cfsolve/COMMIT 2>/dev/null || true)
  fi
  cfsolve_profile="${CFSOLVE_PROFILE:-/opt/cfsolve/profiles/safari-26-ios.json}"
  if [ -r "$cfsolve_profile" ]; then
    echo "cfsolve: installed ($cfsolve_bin, commit ${cfsolve_commit:-unknown}, profile safari-26-ios.json)"
  else
    echo "cfsolve: installed ($cfsolve_bin, commit ${cfsolve_commit:-unknown}; profile $cfsolve_profile is missing)"
  fi
}

start_solver
log_cfsolve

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
  stop_solver
  stop_vnc
  stop_xvfb
}
trap stop TERM INT

# A background command in a plain shell gets /dev/null as stdin; keep the real one on fd 3.
exec 3<&0
"$@" <&3 &
app=$!
wait "$app" && status=0 || status=$?

stop_solver
stop_vnc
stop_xvfb
exit "$status"
