"""Checks for Rift's EzSolver client and its supervisor. No browser, no network, no Chrome.

Every case runs against a small HTTP server on 127.0.0.1, or against a closed port, so it proves the five answers the
downloader must survive:

  1. the service is healthy and gives a token;
  2. the service answers HTTP 500 and its own error text reaches the caller;
  3. the service is not running at all;
  4. the service accepts the request and never answers (a timeout, not a hang);
  5. the restart cap: a service that keeps dying is restarted N times and then left alone.

    python3 scripts/ezsolver/test_solver.py
"""

from __future__ import annotations

import json
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))

import rift_solver as client  # noqa: E402
import supervise  # noqa: E402

MODE = {"value": "ok"}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):  # noqa: ANN001 - silence the test server
        pass

    def _send(self, code: int, body: dict) -> None:
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):  # noqa: N802 - http.server's own name
        if self.path == "/health":
            self._send(200, {"status": "ok", "active": 0, "queued": 0})
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):  # noqa: N802 - http.server's own name
        length = int(self.headers.get("Content-Length", 0))
        self.rfile.read(length)
        mode = MODE["value"]
        if mode == "slow":
            time.sleep(5.0)
            self._send(200, {"token": "late-token", "elapsed": 3.0})
            return
        if mode == "fail":
            self._send(500, {"error": "Cloudflare Turnstile error 110200: Domain not authorized for this sitekey"})
            return
        self._send(200, {"token": "a-token-from-the-service", "elapsed": 1.8})


def start_server() -> tuple[ThreadingHTTPServer, str]:
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f"http://127.0.0.1:{server.server_address[1]}"


def closed_port_url() -> str:
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return f"http://127.0.0.1:{port}"


def check_healthy(url: str, failures: list[str]) -> None:
    client.os.environ["EZ_SOLVER_URL"] = url
    ok, why = client.healthy()
    if not ok:
        failures.append(f"healthy service: health said {why!r}")
        return
    token = client.token("0x4AAAAAAAsitekey", "https://example.test/v/abc")
    if token != "a-token-from-the-service":
        failures.append(f"healthy service: token was {token!r}")
        return
    print("ok  the service is healthy and gives a token")


def check_500(url: str, failures: list[str]) -> None:
    client.os.environ["EZ_SOLVER_URL"] = url
    MODE["value"] = "fail"
    try:
        client.solve("0x4AAAAAAAsitekey", "https://example.test/v/abc")
    except client.SolverError as error:
        text = str(error)
        if "110200" not in text:
            failures.append(f"service 500: the row would not name the service's error: {text!r}")
            return
        print(f"ok  a 500 answer reaches the caller word for word: {text[:72]}…")
        return
    except client.SolverDown as error:
        failures.append(f"service 500: read as an unreachable service: {error}")
        return
    failures.append("service 500: solve returned a token from a 500 answer")
    MODE["value"] = "ok"


def check_unreachable(failures: list[str]) -> None:
    client.os.environ["EZ_SOLVER_URL"] = closed_port_url()
    ok, why = client.healthy(timeout_s=1.0)
    if ok:
        failures.append("unreachable: health said the service is there")
        return
    try:
        client.solve("0x4AAAAAAAsitekey", "https://example.test/v/abc", timeout_s=1.0)
    except client.SolverDown as error:
        if "did not answer" not in str(error):
            failures.append(f"unreachable: the reason does not say the service is missing: {error}")
            return
        print("ok  a service that is not running is named, not waited on")
        return
    except client.SolverError as error:
        failures.append(f"unreachable: read as the service's own failure: {error}")
        return
    failures.append("unreachable: solve returned a token with no service")


def check_timeout(url: str, failures: list[str]) -> None:
    client.os.environ["EZ_SOLVER_URL"] = url
    # The socket gets the service's own budget plus a grace. With no grace the caller is cut off at its own limit.
    client.os.environ["EZ_SOLVER_GRACE_S"] = "0.2"
    MODE["value"] = "slow"
    started = time.monotonic()
    try:
        client.solve("0x4AAAAAAAsitekey", "https://example.test/v/abc", timeout_s=1.0)
    except client.SolverDown as error:
        took = time.monotonic() - started
        if took > 3.0:
            failures.append(f"timeout: the call was not capped ({took:.1f} s)")
            return
        print(f"ok  a silent service is cut off after {took:.1f} s: {str(error)[:64]}…")
        MODE["value"] = "ok"
        client.os.environ.pop("EZ_SOLVER_GRACE_S", None)
        return
    except client.SolverError as error:
        failures.append(f"timeout: the socket wait was reported as the service's error: {error}")
        MODE["value"] = "ok"
        return
    failures.append("timeout: solve returned a token after a silent service")
    MODE["value"] = "ok"
    client.os.environ.pop("EZ_SOLVER_GRACE_S", None)


class FakeProcess:
    """A service process that is always dead: the supervisor must count and stop."""

    def __init__(self):
        self.stopped = False

    def poll(self):
        return 1

    def terminate(self):
        self.stopped = True


def check_restart_cap(failures: list[str]) -> None:
    lines: list[str] = []
    starts: list[int] = []

    def start() -> FakeProcess:
        starts.append(1)
        return FakeProcess()

    calls = {"n": 0}

    def probe() -> tuple[bool, str]:
        calls["n"] += 1
        return False, "the solver service did not answer (test)"

    supervisor = supervise.Supervisor(
        start, probe, cap=2, sleep=lambda _s: None, log=lines.append, interval=0.0, ready_wait=0.0
    )
    code = supervisor.supervise()
    if len(starts) != 3:
        failures.append(f"restart cap: the service was started {len(starts)} time(s), expected the first run plus 2 restarts")
        return
    if code != 1:
        failures.append(f"restart cap: the supervisor returned {code}, expected 1")
        return
    if not any("restart cap reached" in line for line in lines):
        failures.append(f"restart cap: no line said the cap was reached: {lines}")
        return
    print(f"ok  a service that keeps dying is restarted {len(starts) - 1} time(s), then left alone")


def main() -> int:
    failures: list[str] = []
    server, url = start_server()
    try:
        check_healthy(url, failures)
        check_500(url, failures)
        check_unreachable(failures)
        check_timeout(url, failures)
        check_restart_cap(failures)
    finally:
        server.shutdown()
    if failures:
        for failure in failures:
            print(f"FAIL {failure}")
        return 1
    print("SOLVER OK: the service answers, a 500 is a failure with its own words, a missing service is named, a silent one is cut off, and restarts stop at the cap")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
