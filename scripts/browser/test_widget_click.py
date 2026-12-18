"""Local Chromium mock for the source challenge tick box (no internet, no real Cloudflare).

Run it with the browser Python (Playwright or Patchright):

    python3 scripts/browser/test_widget_click.py

The mock puts the checkbox in a closed shadow root inside a Turnstile-like iframe, with the transparent input spanning
the whole 185 x 24 label (the 24 x 24 tick box square is at the left end). It proves two flows through `click_solve`:

  1. clear: one real-mouse click on the tick box square toggles the checkbox, the mock sets its clearance cookie and
     redirects to the API endpoint, and the endpoint answers JSON (solved, exactly one click);
  2. respawn: the click shows the post-click spinner and then mounts a new challenge frame with failed verification;
     the solver logs respawn 1, stops, and never sends a second click (unsolved, exactly one click).
"""

import asyncio
import http.server
import json
import random
import socketserver
import sys
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import capture as sidecar  # noqa: E402

EVENTS = {"clicks": 0}
RESPAWN = [False]
PAGE_HTML = """<!doctype html><html><head><title>Just a moment...</title></head><body>
<div>Performing security verification</div>
<script src="/cdn-cgi/challenge-platform/script.js"></script>
<script>
  function mount(v) {
    const host = document.createElement('div');
    host.id = 'cf-chl-widget-' + v;
    document.body.appendChild(host);
    const root = host.attachShadow({mode: 'closed'});
    const iframe = document.createElement('iframe');
    iframe.src = 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/1x/dark/rb/auto?v=' + v;
    iframe.style.cssText = 'border:0;width:300px;height:65px';
    root.appendChild(iframe);
  }
  window.addEventListener('message', (e) => {
    if (e.data !== 'cf-clicked') return;
    fetch('/click').catch(() => {});
    if (window.__respawn) {
      const old = document.getElementById('cf-chl-widget-1');
      if (old) old.remove();
      setTimeout(() => mount('2'), 800);
    } else {
      document.cookie = 'cf_clearance=ok; path=/';
      setTimeout(() => { location.href = '/api/v1/l?key=test'; }, 120);
    }
  });
  window.__respawn = __RESPAWN__;
  mount('1');
</script></body></html>"""

# The transparent input spans the label. A click on the label text must NOT count: the test records only a click
# whose x is inside the 24 px tick box square at the left of the 185 x 24 input. The visual square is at 16..40 px
# frame-local, the input at 16..201 px, so a centre-of-input click (x = 108.5) lands outside the square and fails.
FRAME_HTML = """<!doctype html><html><body style="margin:0">
<script>
  const root = document.body.attachShadow({mode: 'closed'});
  root.innerHTML = '<style>#wrap{display:none;position:relative;width:300px;height:65px;font-family:sans-serif}' +
    '#box{position:absolute;left:16px;top:20px;width:24px;height:24px;border:1px solid #999;box-sizing:border-box}' +
    'input{position:absolute;left:16px;top:20px;width:185px;height:24px;margin:0;opacity:0}' +
    'span{position:absolute;left:49px;top:20px;line-height:24px;font-size:12px}</style>' +
    '<div id="wrap"><div id="box"></div><input type="checkbox" id="chk" aria-label="Verify you are human">' +
    '<span>Verify you are human</span></div>';
  const wrap = root.getElementById('wrap');
  const cb = root.getElementById('chk');
  cb.addEventListener('click', (e) => {
    const r = cb.getBoundingClientRect();
    const inSquare = e.clientX >= r.left && e.clientX <= r.left + 24;
    parent.postMessage(inSquare ? 'cf-clicked' : 'cf-click-missed', '*');
  });
  setTimeout(() => { wrap.style.display = 'block'; }, 900);
</script></body></html>"""


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_args):
        return

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/api/v1/l" and "cf_clearance=ok" in (self.headers.get("Cookie") or ""):
            body = json.dumps({"link": "https://example.test/v"}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        elif path == "/click":
            EVENTS["clicks"] += 1
            self.send_response(204)
            self.end_headers()
        elif path == "/cdn-cgi/challenge-platform/script.js":
            self.send_response(200)
            self.send_header("Content-Type", "application/javascript")
            self.send_header("Content-Length", "0")
            self.end_headers()
        else:
            body = PAGE_HTML.replace("__RESPAWN__", "true" if RESPAWN[0] else "false").encode()
            self.send_response(403)
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True


async def run_case(name: str, respawn: bool) -> tuple[bool, int, str, list[str]]:
    RESPAWN[0] = respawn
    EVENTS["clicks"] = 0
    server = Server(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()
    logs: list[str] = []
    sidecar.log = lambda message: logs.append(str(message))
    sidecar.emit = lambda _event: None
    sidecar.CDP_DOM_SESSIONS.clear()
    sidecar.CDP_PAGE_SESSIONS.clear()
    sidecar.PAGE_DOC_RESPONSES.clear()
    sidecar.PAGE_SOLVERS.clear()
    sidecar.CLICK_SOLVE_KIND[0] = "widget"
    sidecar.CLOCK_CHECKED[0] = True
    sidecar.JOB.clear()
    sidecar.JOB.update({"headless": True})
    target = f"http://127.0.0.1:{port}/api/v1/l?key=test"
    sidecar.API_ENDPOINT = sidecar.mask_url(target)
    launch = {
        "headless": True,
        "locale": "en-US",
        "args": ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
    }
    try:
        async with sidecar.open_browser(launch) as browser:
            context = await browser.new_context(viewport={"width": 1280, "height": 720}, locale="en-US")

            async def route(route_obj):
                if "challenges.cloudflare.com" in route_obj.request.url:
                    await route_obj.fulfill(status=200, content_type="text/html", body=FRAME_HTML)
                else:
                    await route_obj.continue_()

            await context.route("https://challenges.cloudflare.com/**", route)
            page = await context.new_page()
            sidecar.install_doc_tracker(page)
            sidecar.PAGE_CLOSED[0] = ""
            sidecar.watch_page_close(page)
            await page.goto(target, wait_until="domcontentloaded", timeout=15000)
            solved, detail, _kind, _seconds = await sidecar.click_solve(page, time.monotonic() + 22.0)
            await context.close()
    finally:
        server.shutdown()
    return solved, EVENTS["clicks"], detail, logs


async def main() -> int:
    solved, clicks, detail, logs = await run_case("clear", False)
    ok_clear = (
        solved
        and clicks == 1
        and any("the tick box sits in a wide label box" in line for line in logs)
        and any("real mouse click 1 on the tick box" in line for line in logs)
        and any("at 36 x, 59 y" in line for line in logs)
        and any("challenge cleared" in line for line in logs)
    )
    print(f"clear: solved={solved} clicks={clicks} detail={detail}")

    solved2, clicks2, detail2, logs2 = await run_case("respawn", True)
    ok_respawn = (
        not solved2
        and clicks2 == 1
        and "respawn 1: failed verification; not clicking again" in detail2
        and any("widget respawned after the click" in line for line in logs2)
        and any("real mouse click 1 on the tick box" in line for line in logs2)
    )
    print(f"respawn: solved={solved2} clicks={clicks2} detail={detail2}")

    ok = ok_clear and ok_respawn
    print("WIDGET-CLICK OK" if ok else "WIDGET-CLICK FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
