"""Rift's client for the EzSolver Turnstile service.

EzSolver (https://github.com/ismoiloffS/EzSolver, MIT) drives a real Chrome through `nodriver` and answers a Turnstile
token for a sitekey. `service.py` is the long-running half: one persistent Chrome, `POST /solve` and `GET /health`. This
module is the only way Rift talks to it, so the timeouts, the error text and the health rule live in one place.

It uses the standard library only (no `requests`, no `nodriver` import): the client must work in the sidecar's Python,
and a missing service must read as a sentence, never as a crash.
"""

from __future__ import annotations

import json
import os
import socket
import urllib.error
import urllib.request

# The service's own default (service.py reads the same variable).
DEFAULT_PORT = 8191


class SolverDown(RuntimeError):
    """The service did not answer. `str()` is a sentence a row can print."""


class SolverError(RuntimeError):
    """The service answered, and the answer was a failure. `str()` carries its own words."""


def solver_url() -> str:
    """Where the service is. `EZ_SOLVER_URL` wins, else loopback on `EZ_SOLVER_PORT`."""
    raw = (os.environ.get("EZ_SOLVER_URL") or "").strip()
    if raw:
        return raw.rstrip("/")
    return f"http://127.0.0.1:{service_port()}"


def service_port() -> int:
    """The port the service listens on (`EZ_SOLVER_PORT`, default 8191)."""
    try:
        port = int((os.environ.get("EZ_SOLVER_PORT") or DEFAULT_PORT))
    except (TypeError, ValueError):
        return DEFAULT_PORT
    return port if 1 <= port <= 65535 else DEFAULT_PORT


def solve_timeout_s() -> float:
    """How long one solve may take (`EZ_SOLVER_TIMEOUT_S`, default 60 s, clamped to 10..180)."""
    try:
        value = float(os.environ.get("EZ_SOLVER_TIMEOUT_S") or 60)
    except (TypeError, ValueError):
        value = 60.0
    return min(180.0, max(10.0, value))


def health_timeout_s() -> float:
    """How long a health check may take (`EZ_SOLVER_HEALTH_S`, default 2 s, clamped to 1..10)."""
    try:
        value = float(os.environ.get("EZ_SOLVER_HEALTH_S") or 2)
    except (TypeError, ValueError):
        value = 2.0
    return min(10.0, max(1.0, value))


def grace_s() -> float:
    """Extra socket time on top of the service's own budget (`EZ_SOLVER_GRACE_S`, default 10 s, clamped to 0..30)."""
    try:
        value = float(os.environ.get("EZ_SOLVER_GRACE_S") or 10)
    except (TypeError, ValueError):
        value = 10.0
    return min(30.0, max(0.0, value))


def _json(url: str, payload: dict | None, timeout: float) -> dict:
    """One JSON request. Raises SolverDown when nothing answers, SolverError when the answer is a failure."""
    body = None if payload is None else json.dumps(payload).encode()
    request = urllib.request.Request(
        url,
        data=body,
        method="GET" if body is None else "POST",
        headers={"Content-Type": "application/json", "Accept": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as answer:
            raw = answer.read()
    except urllib.error.HTTPError as error:
        # A 500 is a normal failure: EzSolver puts its own sentence in `error`, and the row repeats it.
        detail = ""
        try:
            detail = str(json.loads(error.read() or b"{}").get("error") or "").strip()
        except (ValueError, AttributeError, TypeError):
            detail = ""
        raise SolverError(detail or f"the service answered HTTP {error.code}") from None
    except (urllib.error.URLError, socket.timeout, ConnectionError, OSError) as error:
        reason = getattr(error, "reason", error)
        raise SolverDown(f"the solver service did not answer at {url} ({reason})") from None
    try:
        parsed = json.loads(raw or b"{}")
    except ValueError:
        raise SolverError("the service answered something that is not JSON") from None
    if not isinstance(parsed, dict):
        raise SolverError("the service answered something that is not a JSON object")
    return parsed


def health(timeout_s: float | None = None) -> dict:
    """`GET /health`. Returns `{status, active, queued}` or raises SolverDown."""
    return _json(f"{solver_url()}/health", None, timeout_s if timeout_s is not None else health_timeout_s())


def healthy(timeout_s: float | None = None) -> tuple[bool, str]:
    """A health check that never raises: `(ok, sentence)` for a row or the admin test page."""
    try:
        answer = health(timeout_s)
    except SolverDown as error:
        return False, str(error)
    except SolverError as error:
        return False, f"the solver service answered with a failure: {error}"
    status = str(answer.get("status") or "").strip() or "unknown"
    if status != "ok":
        return False, f"the solver service says its status is {status!r}"
    active = answer.get("active")
    queued = answer.get("queued")
    parts = []
    if isinstance(active, int):
        parts.append(f"{active} solving")
    if isinstance(queued, int):
        parts.append(f"{queued} queued")
    return True, "healthy" + (f" ({', '.join(parts)})" if parts else "")


def solve(sitekey: str, siteurl: str, timeout_s: float | None = None, action: str = "", cdata: str = "") -> dict:
    """`POST /solve` for one token. Returns `{token, elapsed}`, or raises SolverError/SolverDown with the reason.

    `action` and `cdata` are optional Turnstile render options: Cloudflare's managed challenge verifies the token
    against them, so the sidecar passes the widget's own values when it read them. Old callers keep working.
    """
    key = (sitekey or "").strip()
    url = (siteurl or "").strip()
    if not key or not url:
        raise SolverError("no sitekey or page URL to solve for")
    limit = solve_timeout_s() if timeout_s is None else min(180.0, max(1.0, float(timeout_s)))
    payload: dict = {"sitekey": key, "siteurl": url, "timeout": int(limit)}
    if (action or "").strip():
        payload["action"] = action.strip()
    if (cdata or "").strip():
        payload["cdata"] = cdata.strip()
    answer = _json(
        f"{solver_url()}/solve",
        payload,
        # The service waits `timeout` for the token and then answers; the socket gets that plus a short grace.
        limit + grace_s(),
    )
    token = str(answer.get("token") or "").strip()
    if not token:
        raise SolverError(str(answer.get("error") or "the service answered without a token").strip())
    return {"token": token, "elapsed": answer.get("elapsed")}


def token(sitekey: str, siteurl: str, timeout_s: float | None = None) -> str:
    """One token, or an exception whose text names what the service said."""
    return str(solve(sitekey, siteurl, timeout_s)["token"])
