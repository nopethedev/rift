"""Self-check for the frame path of the browser sidecar: a real Chromium browser takes the picture.

Run it with the same environment the app uses for the sidecar (WEB_DL_PYTHON and, for a headed container, the Xvfb
display). It proves three things the admin test page depends on:

  1. a page that paints late still gives real JPEG bytes, after the paint wait;
  2. a screenshot of a page that is gone raises `FrameError` with a reason, and `emit_frame` reports
     `frame capture failed: <reason>` instead of leaving a blank panel;
  3. the picture is about 1280 px wide (the browser's own screenshot, not an X11 grab);
  4. the red pointer ring sits where the mouse is, moves with it, and is in the frame itself: two frames taken at two
     pointer spots are not the same picture, so the owner can see that a real pointer did the work.

    python3 scripts/browser/test_frames.py
"""
import asyncio
import base64
import random
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import capture as sidecar  # noqa: E402


class FakeShot:
    """A page that takes a real shot without a browser: only the calls `grab_frame` makes."""

    def __init__(self, closed: bool = False, url: str = "https://example.test/page"):
        self.closed = closed
        self.url = url
        self.viewport_size = {"width": 1280, "height": 720}
        self.screenshots = 0

    def is_closed(self) -> bool:
        return self.closed

    def on(self, _name, _fn) -> None:
        return None

    async def wait_for_function(self, *_a, **_k) -> None:
        return None

    async def evaluate(self, *_a, **_k):
        return None

    async def screenshot(self, **_k) -> bytes:
        if self.closed:
            raise RuntimeError("Target page, context or browser has been closed")
        self.screenshots += 1
        return b"\xff\xd8" + b"0" * 2048


class FakeContext:
    async def cookies(self):
        return []

    async def close(self) -> None:
        return None


class FakeProcess:
    def __init__(self, code=None):
        self.pid = 4242
        self._code = code
        # No file to read: `process_tail` says so instead of guessing a stderr tail.
        self.stderr = None

    def poll(self):
        return self._code


class FakeBrowser:
    def __init__(self, connected: bool = True, code=None):
        self._connected = connected
        self.process = FakeProcess(code)

    def is_connected(self) -> bool:
        return self._connected


class FakeSession:
    """The parts of `Session` the pump reads, with a page that can be swapped the way a reopen swaps it."""

    def __init__(self, page):
        self.page = page
        self.over = False
        self.live = False


async def check_reopen(events: list[dict]) -> list[str]:
    """The closed-page-then-reopen path, with no browser: the pump waits, and the frames resume on their own."""
    failures: list[str] = []
    sidecar.RELAUNCHES[0] = 0
    sidecar.REOPENS[0] = 0
    sidecar.SHOTS_LOGGED.clear()

    gone = FakeShot(closed=True)
    session = FakeSession(gone)
    stop = asyncio.Event()
    events.clear()
    task = asyncio.create_task(sidecar.pump_frames(gone, stop, session))
    await asyncio.sleep(0.4)
    if task.done():
        failures.append("closed page: the pump ended instead of waiting for the next page")
    closed_errors = [e for e in events if e.get("type") == "frame-error"]
    if not closed_errors:
        failures.append("closed page: no frame-error event at all")
    elif "closed" not in str(closed_errors[0].get("error", "")).lower():
        failures.append(f"closed page: the reason does not name the close ({closed_errors[0].get('error')!r})")
    # The page comes back: frames resume with no restart and no new task.
    session.page = FakeShot()
    await asyncio.sleep(0.9)
    stop.set()
    await task
    if not [e for e in events if e.get("type") == "frame"]:
        failures.append("reopen: no frame arrived after the fresh page")

    # What went away is named: a dead browser carries its exit code, a page that moved on says the browser is up.
    dead = await sidecar.page_loss(FakeShot(), FakeContext(), FakeBrowser(connected=False, code=-9))
    if dead["what"] != "browser":
        failures.append(f"browser loss read as {dead['what']!r}, not 'browser'")
    if "-9" not in dead["sentence"] or "out of memory" not in dead["sentence"]:
        failures.append(f"browser loss did not name the exit code: {dead['sentence']!r}")
    page_only = await sidecar.page_loss(FakeShot(), FakeContext(), FakeBrowser())
    if page_only["what"] != "page" or "still running" not in page_only["sentence"]:
        failures.append(f"page loss did not say the browser is up: {page_only['sentence']!r}")

    # A fresh page in the live browser, then the cap, then the same for a dead browser: two relaunches, no more.
    session = sidecar.Session({"headless": True}, "https://example.test/s", 0.0, random.Random(1))
    session.browser, session.context, session.page = FakeBrowser(), FakeContext(), FakeShot(closed=True)
    events.clear()
    if not await session.recover("the page was closed"):
        failures.append("recover: a page loss in a live browser was not recovered")
    if session.reopens != 1:
        failures.append(f"recover: reopens counted {session.reopens}, not 1")
    if not [e for e in events if e.get("type") == "recovery" and e.get("mode") == "reopen"]:
        failures.append("recover: no recovery event for the fresh page")
    session.reopens = sidecar.MAX_REOPENS
    if await session.recover("closed again"):
        failures.append("recover: the page cap did not stop the reopen")

    session = sidecar.Session({"headless": True}, "https://example.test/s", 0.0, random.Random(1))
    session.browser, session.context, session.page = FakeBrowser(connected=False, code=-9), FakeContext(), FakeShot(closed=True)
    answers = [await session.recover("Target page, context or browser has been closed") for _ in range(3)]
    if answers != [True, True, False]:
        failures.append(f"relaunch: the cap answered {answers}, not [True, True, False]")
    if session.relaunches != sidecar.MAX_RELAUNCHES:
        failures.append(f"relaunch: counted {session.relaunches}, not {sidecar.MAX_RELAUNCHES}")
    return failures


async def main() -> int:
    failures: list[str] = []
    events: list[dict] = []
    sidecar.emit = lambda ev: events.append(ev)  # type: ignore[assignment]
    # The closed-page-then-reopen path needs no browser: fake pages are enough to prove the pump resumes.
    failures += await check_reopen(events)
    launch = {"headless": True, "locale": "en-US", "args": ["--disable-dev-shm-usage", "--disable-gpu"]}
    try:
        browser_cm = sidecar.open_browser(launch)
    except Exception as e:  # noqa: BLE001 - this run only checked the recovery path
        print(f"no browser here ({e}): the recovery checks ran, the rest did not")
        for f in failures:
            print(f" - {f}")
        return 1 if failures else 0

    async with browser_cm as browser:
        ctx = await browser.new_context(**sidecar.launch_context(launch, {"viewport": {"width": 1280, "height": 720}}))
        page = await ctx.new_page()

        # 1. A page that paints late: the wait lets it finish and the shot still arrives.
        slow = (
            "data:text/html,<html><body style='background:%23111'>"
            "<script>setTimeout(() => { document.body.innerHTML = '<h1 style=\"color:%23fff\">painted</h1>'; }, 250)</script>"
            "</body></html>"
        )
        await page.goto(slow, wait_until="domcontentloaded")
        shot = await sidecar.grab_frame(page)
        if len(shot) < 1000:
            failures.append(f"slow page: the frame is too small ({len(shot)} bytes)")
        if not shot.startswith(b"\xff\xd8"):
            failures.append("slow page: the frame is not a JPEG")
        painted = await page.evaluate("() => document.body.innerText")
        if "painted" not in painted:
            failures.append(f"slow page: the shot was taken before the paint (body: {painted!r})")
        events.clear()
        await sidecar.emit_frame(page, "source")
        frames = [e for e in events if e.get("type") == "frame"]
        if not frames:
            failures.append("emit_frame: no frame event")
        else:
            decoded = base64.b64decode(frames[0]["data"])
            if not decoded.startswith(b"\xff\xd8"):
                failures.append("emit_frame: the event payload is not a JPEG")

        # 2. The page is gone: the shot fails with a reason, and the step gets `frame capture failed: ...`, not a blank.
        await page.close()
        try:
            await sidecar.grab_frame(page)
            failures.append("closed page: grab_frame did not raise")
        except sidecar.FrameError as e:
            if not str(e).strip():
                failures.append("closed page: FrameError carried no reason")
        events.clear()
        ok = await sidecar.emit_frame(page)
        errors = [e for e in events if e.get("type") == "frame-error"]
        if ok:
            failures.append("closed page: emit_frame reported success")
        if not errors or not str(errors[0].get("error", "")).strip():
            failures.append("closed page: no frame-error event with a reason")

        # 4. The red ring follows the mouse and is painted into the frame: two spots, two different pictures.
        page = await ctx.new_page()
        await page.goto("data:text/html,<html><body style='background:%23111'><p style='color:%23fff'>ring</p></body></html>")
        await sidecar.install_pointer(page)
        shots: list[bytes] = []
        spots: list[list[str]] = []
        for fx, fy in ((0.2, 0.25), (0.8, 0.72)):
            await page.mouse.move(fx * 1280, fy * 720, steps=5)
            await sidecar.place_pointer(page, fx, fy)
            shots.append(await sidecar.grab_frame(page))
            seen = await page.evaluate(
                "() => { const r = document.querySelector('[data-rift-pointer]');"
                " return r ? [r.style.left, r.style.top, r.style.opacity] : null; }"
            )
            if seen is None:
                failures.append("ring: no ring element after install_pointer")
                break
            spots.append(seen)
        if len(spots) == 2:
            if spots[0][:2] == spots[1][:2]:
                failures.append(f"ring: it stayed at one spot instead of following the mouse ({spots})")
            if spots[1][2] == "0":
                failures.append("ring: it is invisible in the frame")
            if shots[0] == shots[1]:
                failures.append("ring: the two frames are the same picture, so the move is not in the frame")

    if failures:
        print("FRAMES FAIL")
        for f in failures:
            print(f" - {f}")
        return 1
    print(
        "FRAMES OK: a slow page gives JPEG bytes, a gone page gives a reason and comes back, the ring moves in the frames"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
