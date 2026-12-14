"""Keep the EzSolver service alive inside the video-host container.

The container starts this once, and it starts `service.py` and watches it:

  * it waits for `GET /health` before the first job (`EZ_SOLVER_READY_S`, default 90 s);
  * if the process exits, or the health check starts failing, it starts it again;
  * restarts are capped (`EZ_SOLVER_MAX_RESTARTS`, default 3) like the page/relaunch caps in the sidecar: after the cap
    it says so in one line and stops trying, and the downloader keeps working with the token path off (a row that needs
    a token then goes to the owner's own click).

`Supervisor` takes its start, probe, sleep and log as arguments, so the restart cap is tested without a browser, without
a service and without the network (see `test_solver.py`).
"""

from __future__ import annotations

import os
import subprocess
import sys
import time
from pathlib import Path
from typing import Callable

from rift_solver import healthy, solver_url


def max_restarts() -> int:
    """How many times the service may be restarted (`EZ_SOLVER_MAX_RESTARTS`, default 3, clamped to 0..10)."""
    try:
        value = int(os.environ.get("EZ_SOLVER_MAX_RESTARTS") or 3)
    except (TypeError, ValueError):
        return 3
    return min(10, max(0, value))


def ready_wait_s() -> float:
    """How long the first browser may take to come up (`EZ_SOLVER_READY_S`, default 90 s, clamped to 5..300)."""
    try:
        value = float(os.environ.get("EZ_SOLVER_READY_S") or 90)
    except (TypeError, ValueError):
        value = 90.0
    return min(300.0, max(5.0, value))


def service_command(script_dir: Path | None = None) -> list[str]:
    """The command that runs the service, in the same Python the sidecar uses."""
    here = script_dir or Path(__file__).resolve().parent
    return [sys.executable, str(here / "service.py")]


class Supervisor:
    """Start the service, watch it, restart it, stop at the cap. One line per event."""

    def __init__(
        self,
        start: Callable[[], object],
        probe: Callable[[], tuple[bool, str]],
        cap: int,
        sleep: Callable[[float], None] = time.sleep,
        log: Callable[[str], None] = print,
        interval: float = 10.0,
        ready_wait: float = 90.0,
    ):
        self.start = start
        self.probe = probe
        self.cap = cap
        self.sleep = sleep
        self.log = log
        self.interval = interval
        self.ready_wait = ready_wait
        self.restarts = 0

    def _wait_ready(self) -> bool:
        """Poll `/health` until it answers, or the wait ends. True when it answered."""
        spent = 0.0
        while True:
            ok, why = self.probe()
            if ok:
                self.log(f"solver: ready after {round(spent, 1)} s ({why})")
                return True
            if spent >= self.ready_wait:
                self.log(f"solver: not ready after {round(spent, 1)} s ({why})")
                return False
            self.sleep(1.0)
            spent += 1.0

    def supervise(self, checks: int = 0) -> int:
        """Run until the service stays up, the process cannot be replaced, or the cap is reached.

        `checks` limits the health polls (0 = no limit): it exists so the loop has an end in a test, the container runs
        with no limit.
        """
        handle = self.start()
        self._wait_ready()
        polls = 0
        while True:
            while handle.poll() is None:
                self.sleep(self.interval)
                ok, why = self.probe()
                polls += 1
                if not ok:
                    self.log(f"solver: health failed ({why}): restarting the service")
                    break
                if checks and polls >= checks:
                    return 0
            if handle.poll() is None:
                # Alive but not healthy: stop it, so the port is free for the next one.
                try:
                    handle.terminate()
                except Exception:  # noqa: BLE001 - a process that is already gone needs nothing
                    pass
            code = handle.poll()
            self.log(f"solver: the service stopped ({'exit ' + str(code) if code is not None else 'health failed'})")
            if self.restarts >= self.cap:
                self.log(f"solver: restart cap reached ({self.restarts} of {self.cap}): the token path stays off")
                return 1
            self.restarts += 1
            self.sleep(min(5.0, 1.0 * self.restarts))
            self.log(f"solver: restart {self.restarts} of {self.cap}")
            handle = self.start()
            self._wait_ready()


def main() -> int:
    url = solver_url()
    cap = max_restarts()

    def start() -> object:
        return subprocess.Popen(service_command(), cwd=str(Path(__file__).resolve().parent))

    def probe() -> tuple[bool, str]:
        return healthy()

    print(f"solver: starting the EzSolver service for {url} (restart cap {cap})", flush=True)
    supervisor = Supervisor(start, probe, cap, ready_wait=ready_wait_s())
    try:
        return supervisor.supervise()
    except KeyboardInterrupt:
        print("solver: stopping", flush=True)
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
