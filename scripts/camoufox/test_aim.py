"""Self-check for the aim point of the Camoufox sidecar: a real browser proves the click lands on the box.

The owner met a page where the pointer circled and the box stayed unchecked. The first suspect is the coordinate space: a
tick box inside a frame, with the frame drawn at half or double size, and a click mapped in the wrong space looks exactly
like a click that lands nowhere. This check puts a box in a 0.5 times frame and in a 2 times frame, then asks the page
itself which element took the click.

Run it with the same environment the app uses for the sidecar:

    python3 scripts/camoufox/test_aim.py

It proves, for both scales:

  1. the measured target is inside the frame (the whole frame's page rect, not the frame's corner);
  2. the page names the frame (or the box) as the element under the aim point, so the click is allowed;
  3. the real click reaches the box: the frame's own `mousedown`/`click` listener reports it;
  4. a viewport debug picture is written, and its width in pixels equals the viewport width in CSS pixels (so a device
     pixel ratio never moves a click);
  5. a point on page chrome is not accepted as the challenge.
"""
import asyncio
import random
import struct
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import capture as sidecar  # noqa: E402

FRAME_DOC = """<input type="checkbox" id="tick" aria-label="Verify you are human"
 style="position:absolute;left:34px;top:44px;width:24px;height:24px;margin:0;cursor:pointer">
<div style="position:absolute;left:68px;top:46px;font:13px system-ui,sans-serif">Verify you are human</div>"""


def page_html(scale: float) -> str:
    """A challenge page whose tick box sits in a frame drawn at `scale`, like a widget in a zoomed wrapper."""
    import html as html_module

    frame = html_module.escape(FRAME_DOC, quote=True)
    left = 360
    top = 220
    return (
        "<!doctype html><html><head><meta charset='utf-8'><title>Just a moment...</title></head><body"
        " style='margin:0;background:#fff'>"
        "<div id='challenge-stage' style=\"position:absolute;left:0;top:0;width:100%;height:100%\"></div>"
        f"<div style=\"position:absolute;left:{left}px;top:{top}px;width:300px;height:100px;"
        f"transform:scale({scale});transform-origin:0 0\">"
        f"<iframe title='Challenge' style='width:300px;height:100px;border:0' srcdoc=\"{frame}\"></iframe>"
        "</div></body></html>"
    )


def png_width(data: bytes) -> int:
    """The width of a PNG, from its own header."""
    if len(data) < 24 or data[:8] != b"\x89PNG\r\n\x1a\n":
        return 0
    return struct.unpack(">I", data[16:20])[0]


async def check_scale(browser, scale: float, failures: list[str]) -> str:
    name = f"scale {scale:g}"
    page = await browser.new_page(viewport={"width": 1288, "height": 631})
    await page.goto("about:blank")
    await page.set_content(page_html(scale))
    await asyncio.sleep(0.4)

    frame = next((f for f in page.frames if f is not page.main_frame), None)
    if frame is None:
        failures.append(f"{name}: no child frame on the page")
        return ""

    target = await sidecar.verified_target(page)
    if target is None:
        failures.append(f"{name}: no target passed the page's own check")
        return ""
    rect = target.get("rect") or {}
    facts = await sidecar.pixel_facts(page)
    inside = (
        rect
        and rect.get("x", -1) <= target["x"] <= rect.get("x", 0) + rect.get("width", 0)
        and rect.get("y", -1) <= target["y"] <= rect.get("y", 0) + rect.get("height", 0)
    )
    if not inside:
        failures.append(f"{name}: the aim point {target['x']:.0f},{target['y']:.0f} is outside the frame {rect}")
    if not target.get("onWidget"):
        failures.append(f"{name}: the aim point was not confirmed as the challenge")

    await sidecar.click_onto(page, random.Random(4), (target["x"], target["y"]), 2.0)
    # The proof needs no script of ours: a real click on the tick box ticks it and gives it the focus. A click that
    # landed on page chrome or on the frame's corner leaves it unchecked.
    ticked = await frame.evaluate("() => { const el = document.getElementById('tick'); return el ? el.checked : null; }")
    focused = await frame.evaluate("() => (document.activeElement && document.activeElement.id) || ''")
    if not ticked:
        failures.append(f"{name}: the click did not tick the box in the frame (checked {ticked}, focus {focused!r})")

    record = await sidecar.aim_record(page, 1, target, (target["x"], target["y"]))
    path = (record or {}).get("file") or ""
    if not path or not Path(path).is_file():
        failures.append(f"{name}: no debug picture was written ({path!r})")
    else:
        width = png_width(Path(path).read_bytes())
        if width != facts["width"]:
            failures.append(f"{name}: the picture is {width} px wide but the viewport is {facts['width']} css px")
        if not str(record.get("under", "")).startswith("iframe"):
            failures.append(f"{name}: the record does not name the frame under the aim: {record.get('under')!r}")
        Path(path).unlink(missing_ok=True)

    details = (
        f"{name}: aim {target['x']:.0f},{target['y']:.0f} on {target.get('how')} · pointer "
        f"{record.get('pointer') if record else None} · under {record.get('under') if record else None} · "
        f"frame rect {rect.get('x', 0):.0f},{rect.get('y', 0):.0f} {rect.get('width', 0):.0f}x{rect.get('height', 0):.0f} · "
        f"viewport {facts['width']}x{facts['height']} dpr {facts['dpr']:g} · box ticked {ticked}, focus {focused!r}"
    )
    await page.close()
    return details


async def check_chrome_is_not_the_box(browser, failures: list[str]) -> str:
    """A plain page: nothing under any point is the challenge, so no target may be returned."""
    page = await browser.new_page(viewport={"width": 800, "height": 600})
    await page.set_content("<html><body style='background:#fff'><h1>A plain page</h1></body></html>")
    await asyncio.sleep(0.2)
    target = await sidecar.verified_target(page)
    if target is not None:
        failures.append(f"plain page: a target was accepted on page chrome ({target})")
    hit = await sidecar.element_at(page, 100, 100)
    await page.close()
    return f"plain page: no target, under 100,100 is {hit.get('under')}"


async def main() -> int:
    from camoufox.async_api import AsyncCamoufox

    failures: list[str] = []
    lines: list[str] = []
    async with AsyncCamoufox(headless=True, humanize=False, locale="en-US") as browser:
        for scale in (0.5, 2.0):
            lines.append(await check_scale(browser, scale, failures))
        lines.append(await check_chrome_is_not_the_box(browser, failures))

    for line in lines:
        print(line)
    if failures:
        print("AIM FAIL")
        for f in failures:
            print(f" - {f}")
        return 1
    print("AIM OK: a click lands on the box in a half-size and a double-size frame, and page chrome is refused")
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
