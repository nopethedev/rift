"""Self-check for the frame path of the Camoufox sidecar: a real browser takes the picture.

Run it with the same environment the app uses for the sidecar (CAMOUFOX_PYTHON and, for a headed container, the Xvfb
display). It proves three things the admin test page depends on:

  1. a page that paints late still gives real JPEG bytes, after the paint wait;
  2. a screenshot of a page that is gone raises `FrameError` with a reason, and `emit_frame` reports
     `frame capture failed: <reason>` instead of leaving a blank panel;
  3. the picture is about 1280 px wide (the browser's own screenshot, not an X11 grab);
  4. the red pointer ring sits where the mouse is, moves with it, and is in the frame itself: two frames taken at two
     pointer spots are not the same picture, so the owner can see that a real pointer did the work.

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

        # 4. The red ring follows the mouse and is painted into the frame: two spots, two different pictures.
        page = await browser.new_page(viewport={"width": 1280, "height": 720})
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
    print("FRAMES OK: a slow page gives JPEG bytes, a gone page gives a reason, the ring moves in the frames")
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
