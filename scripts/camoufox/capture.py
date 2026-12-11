#!/usr/bin/env python3
"""Camoufox capture sidecar for Rift's video-host downloader.

Reads one JSON job from stdin, opens the page in Camoufox (patched Firefox: realistic fingerprint, humanized mouse and
keyboard), waits for a Cloudflare/JS challenge, clicks the turnstile when it is there, records every media request the
player makes (URL + the headers needed to replay it) and writes the final page HTML. Everything goes out on stdout as
NDJSON, one event per line, so the Node side can forward a stream as soon as it shows up:

  {"type":"log","message":"..."}
  {"type":"challenge","state":"none|solved|unsolved"}
  {"type":"request","url":...,"method":"GET","status":200,"resourceType":"media",
   "requestHeaders":{...},"responseHeaders":{...},"body":"<playlist text>","at":1234}
  {"type":"page","finalUrl":...,"title":...,"html":"...","challenge":"solved","userAgent":"..."}
  {"type":"cookies","value":"a=b; c=d"}
  {"type":"error","message":"..."}

The browser is never given the user's real identity: this is a fresh, throwaway profile per run. Exit code 0 means the
capture finished (a stream may still be missing); anything else is a sidecar failure.

Install (optional, see docs/DOWNLOADER.md):
  python3 -m pip install camoufox[geoip] && python3 -m camoufox fetch
"""

from __future__ import annotations

import asyncio
import json
import random
import re
import sys
import time

MEDIA_RE = re.compile(r"\.(m3u8|mpd|mp4|m4v|webm|ts)(?:$|[?#])", re.I)
PLAYLIST_RE = re.compile(r"\.(m3u8|mpd)(?:$|[?#])", re.I)
CHALLENGE_SELECTORS = [
    "#challenge-stage",
    "#cf-challenge-running",
    "iframe[src*='challenges.cloudflare.com']",
    "iframe[title*='challenge' i]",
]
CHALLENGE_TEXT = ["verify you are human", "checking your browser", "just a moment", "attention required"]
MAX_HTML = 1_500_000
MAX_BODY = 300_000


def emit(event: dict) -> None:
    sys.stdout.write(json.dumps(event, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def log(message: str) -> None:
    emit({"type": "log", "message": message})


def now_ms(start: float) -> int:
    return int((time.monotonic() - start) * 1000)


async def challenge_present(page) -> bool:
    for selector in CHALLENGE_SELECTORS:
        try:
            if await page.locator(selector).count() > 0:
                return True
        except Exception:
            continue
    for text in CHALLENGE_TEXT:
        try:
            if await page.get_by_text(text, exact=False).count() > 0:
                return True
        except Exception:
            continue
    return False


async def human_idle(page, rng: random.Random) -> None:
    """Small, human-looking movements: no two runs look the same, nothing rapid or robotic."""
    try:
        width = page.viewport_size["width"] if page.viewport_size else 1280
        height = page.viewport_size["height"] if page.viewport_size else 720
        for _ in range(rng.randint(1, 2)):
            await page.mouse.move(rng.randint(20, width - 20), rng.randint(20, height - 20), steps=rng.randint(8, 25))
            await asyncio.sleep(rng.uniform(0.15, 0.5))
        if rng.random() < 0.4:
            await page.mouse.wheel(0, rng.randint(120, 420))
    except Exception:
        pass


async def click_challenge(page, rng: random.Random) -> bool:
    """Click the Turnstile/Cloudflare checkbox. Returns True when something was clicked."""
    clicked = False
    try:
        box = page.locator("iframe[src*='challenges.cloudflare.com']").first
        if await box.count() > 0:
            frame = await box.content_frame()
            if frame is not None:
                target = frame.locator("input[type='checkbox'], label").first
                if await target.count() > 0:
                    await human_idle(page, rng)
                    await target.click(timeout=8000)
                    clicked = True
                    log("clicked the Turnstile checkbox inside the challenge frame")
    except Exception as e:  # noqa: BLE001 - a missing element is normal
        log(f"turnstile click (frame) failed: {e}")
    if not clicked:
        try:
            stage = page.locator("#challenge-stage, #cf-challenge-running").first
            if await stage.count() > 0:
                bounds = await stage.bounding_box()
                if bounds:
                    await page.mouse.move(
                        bounds["x"] + bounds["width"] / 2 + rng.uniform(-6, 6),
                        bounds["y"] + bounds["height"] / 2 + rng.uniform(-6, 6),
                        steps=rng.randint(12, 30),
                    )
                    await page.mouse.down()
                    await asyncio.sleep(rng.uniform(0.05, 0.14))
                    await page.mouse.up()
                    clicked = True
                    log("clicked the centre of the challenge stage")
        except Exception as e:  # noqa: BLE001
            log(f"turnstile click (stage) failed: {e}")
    return clicked


async def click_texts(page, labels: list[str]) -> None:
    """Best-effort clicks for age gates / "continue" / play buttons."""
    for label in labels:
        try:
            target = page.get_by_text(label, exact=False).first
            if await target.count() > 0 and await target.is_visible():
                await target.click(timeout=2500)
                log(f"clicked \"{label}\"")
                await asyncio.sleep(0.6)
                return
        except Exception:
            continue


async def main() -> int:
    raw = sys.stdin.read()
    try:
        job = json.loads(raw or "{}")
    except json.JSONDecodeError:
        emit({"type": "error", "message": "invalid job JSON on stdin"})
        return 2

    url = job.get("url") or ""
    if not url:
        emit({"type": "error", "message": "no url in the job"})
        return 2
    timeout_ms = int(job.get("timeoutMs") or 90_000)
    settle_ms = int(job.get("settleMs") or 5_000)
    click_text = list(job.get("clickText") or [])
    proxy = job.get("proxy")
    locale = job.get("locale") or "en-US"
    humanize = bool(job.get("humanize", True))
    headless = bool(job.get("headless", True))

    try:
        from camoufox.async_api import AsyncCamoufox
    except Exception as e:  # noqa: BLE001
        emit({"type": "error", "message": f"camoufox is not installed: {e}"})
        return 3

    rng = random.Random()
    start = time.monotonic()
    seen: set[str] = set()
    media_count = 0
    last_media_at = 0.0

    async def handle_response(response) -> None:
        nonlocal media_count, last_media_at
        request = response.request
        url_ = request.url
        if url_ in seen or not MEDIA_RE.search(url_):
            return
        seen.add(url_)
        media_count += 1
        last_media_at = time.monotonic()
        info = {
            "type": "request",
            "url": url_,
            "method": request.method,
            "status": response.status,
            "resourceType": request.resource_type,
            "requestHeaders": dict(request.headers),
            "responseHeaders": dict(response.headers),
            "at": now_ms(start),
        }
        if PLAYLIST_RE.search(url_):
            try:
                info["body"] = (await response.text())[:MAX_BODY]
            except Exception:
                pass
        emit(info)

    launch = {"headless": headless, "humanize": humanize, "locale": locale}
    if proxy:
        launch["proxy"] = {"server": proxy}

    try:
        async with AsyncCamoufox(**launch) as browser:
            context = await browser.new_context()
            page = await context.new_page()
            page.on("response", lambda r: asyncio.create_task(handle_response(r)))

            await page.goto(url, wait_until="domcontentloaded", timeout=60_000)
            log(f"loaded {page.url}")

            state = "none"
            deadline = time.monotonic() + timeout_ms / 1000
            while time.monotonic() < deadline:
                present = await challenge_present(page)
                if present:
                    if state != "solved":
                        state = "unsolved"
                    emit({"type": "challenge", "state": state})
                    if await click_challenge(page, rng):
                        await asyncio.sleep(rng.uniform(3.0, 6.0))
                        if not await challenge_present(page):
                            state = "solved"
                            emit({"type": "challenge", "state": state})
                            log("challenge passed")
                            break
                else:
                    if state == "unsolved":
                        state = "solved"
                        emit({"type": "challenge", "state": state})
                        log("challenge passed")
                    break
                await asyncio.sleep(1.5)

            await click_texts(page, click_text)

            # Keep listening for a media request: players start on a timer, on a click, or after an ad.
            while time.monotonic() < deadline:
                if media_count and time.monotonic() - last_media_at > settle_ms / 1000:
                    break
                await human_idle(page, rng)
                await asyncio.sleep(rng.uniform(0.5, 1.2))

            try:
                html = (await page.content())[:MAX_HTML]
            except Exception:
                html = ""
            cookies = "; ".join(f"{c['name']}={c['value']}" for c in await context.cookies())
            emit({"type": "cookies", "value": cookies})
            emit(
                {
                    "type": "page",
                    "finalUrl": page.url,
                    "title": await page.title(),
                    "html": html,
                    "challenge": state,
                    "userAgent": await page.evaluate("() => navigator.userAgent"),
                }
            )
            log(f"captured {media_count} media request(s)")
            return 0
    except Exception as e:  # noqa: BLE001
        emit({"type": "error", "message": f"{type(e).__name__}: {e}"})
        return 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
