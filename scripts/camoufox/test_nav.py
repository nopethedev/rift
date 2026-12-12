"""
The navigation fix, proved in a real browser: a page that never fires `load` must still be captured, and a page with no
player and no challenge must say exactly that.

Plain python, no test runner needed:

    CAMOUFOX_PYTHON=/path/to/python CAMOUFOX_PYTHON=$CAMOUFOX_PYTHON python3 scripts/camoufox/test_nav.py

It starts its own tiny server on 127.0.0.1, so it needs no fixture host and no internet. The sidecar under test is
`scripts/camoufox/capture.py`, driven the same way Node drives it: one JSON job on stdin, JSON events on stdout.
"""
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
CAPTURE = os.path.join(HERE, "capture.py")

PAGE_NO_LOAD = """<!doctype html><html><head><meta charset="utf-8"><title>Slow</title></head>
<body><h1>Working…</h1>
<!-- Never answers: `load` never fires on this page. -->
<img src="/hang" width="1" height="1">
<script>
setTimeout(function () {
  var v = document.createElement('video');
  v.src = '/file/abc.mp4';
  document.body.appendChild(v);
  window.__playerReady = true;
}, 900);
</script>
</body></html>"""

PAGE_EMPTY = """<!doctype html><html><head><meta charset="utf-8"><title>Nothing</title></head>
<body><p>No player here.</p></body></html>"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):  # keep the test output clean
        pass

    def do_GET(self):
        if self.path.startswith("/no-load"):
            body = PAGE_NO_LOAD.encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if self.path.startswith("/empty"):
            body = PAGE_EMPTY.encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if self.path.startswith("/file/"):
            body = b"\x00" * 1024
            self.send_response(200)
            self.send_header("Content-Type", "video/mp4")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if self.path.startswith("/hang"):
            # The request that never answers: the browser keeps the page loading forever.
            time.sleep(120)
            return
        self.send_response(404)
        self.end_headers()


def run_capture(url: str, seconds: int) -> dict:
    job = {
        "url": url,
        "host": "fixture",
        "timeoutMs": seconds * 1000,
        "attempts": 1,
        "headless": True,
        "settleMs": 1200,
        "frames": False,
    }
    env = dict(os.environ)
    proc = subprocess.run(
        [os.environ.get("CAMOUFOX_PYTHON") or sys.executable, CAPTURE],
        input=(json.dumps(job) + "\n").encode(),
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        timeout=seconds + 120,
        env=env,
    )
    events = []
    for line in proc.stdout.decode(errors="ignore").splitlines():
        line = line.strip()
        if line.startswith("{"):
            try:
                events.append(json.loads(line))
            except ValueError:
                pass
    page = next((e for e in events if e.get("type") == "page"), None)
    stages = [e for e in events if e.get("type") == "stage"]
    return {"code": proc.returncode, "page": page, "stages": stages, "events": events}


def main() -> int:
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{port}"
    failures = []

    slow = run_capture(f"{base}/no-load/abc", 25)
    page = slow["page"] or {}
    print("no-load: code=%s html=%d bytes video=%s reason=%s" % (
        slow["code"], len(page.get("html") or ""), "video" in (page.get("html") or ""), (page.get("title") or "")[:40]))
    if not page.get("html") or '<video' not in (page.get("html") or "").lower():
        failures.append("a page that never fires load was not captured")

    empty = run_capture(f"{base}/empty/abc", 20)
    stage = (empty["stages"] or [{}])[-1]
    print("empty: code=%s stage=%s reason=%s" % (empty["code"], stage.get("stage"), stage.get("reason")))
    if stage.get("stage") != "extraction" or "page had no player and no challenge" not in (stage.get("reason") or ""):
        failures.append("a page with no player and no challenge did not name its stage")

    server.shutdown()
    if failures:
        for f in failures:
            print("FAIL:", f)
        return 1
    print("NAV OK: a page that never fires load is captured, and an empty page names its stage")
    return 0


if __name__ == "__main__":
    sys.exit(main())
