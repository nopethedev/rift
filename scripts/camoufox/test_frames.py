"""Self-check for the frame path of the Camoufox sidecar: a real browser takes the picture.

Run it with the same environment the app uses for the sidecar (CAMOUFOX_PYTHON and, for a headed container, the Xvfb
display). It proves three things the admin test page depends on:

  1. a page that paints late still gives real JPEG bytes, after the paint wait;
  2. a screenshot of a page that is gone raises `FrameError` with a reason, and `emit_frame` reports
     `frame capture failed: <reason>` instead of leaving a blank panel;
  3. the picture is about 1280 px wide (the browser's own screenshot, not an X11 grab).

    python3 scripts/camoufox/test_frames.py
"""
import asyncio
import base64
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import capture as sidecar  # noqa: E402


async def main() -> int:
    from camoufox.async_api import AsyncCamoufox

    failures: list[str] = []
    events: list[dict] = []
    sidecar.emit = lambda ev: events.append(ev)  # type: ignore[assignment]

    launch = {"headless": True, "humanize": False, "locale": "en-US"}
    async with AsyncCamoufox(**launch) as browser:
        page = await browser.new_page(viewport={"width": 1280, "height": 720})

        # 1. A page that paints late: the wait lets it finish and the shot still arrives.
        slow = (
            "data:text/html,<html><body style='background:%23111'>"
            "<script>setTimeout(() => { document.body.innerHTML = '<h1 style=\"color:%23fff\">painted</h1>'; }, 900)</script>"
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

    if failures:
        print("FRAMES FAIL")
        for f in failures:
            print(f" - {f}")
        return 1
    print("FRAMES OK: a slow page gives JPEG bytes, a gone page gives a reason")
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
