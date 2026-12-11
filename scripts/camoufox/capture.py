#!/usr/bin/env python3
"""Camoufox capture sidecar for Rift's video-host downloader.

Reads one JSON job from stdin, opens the page in Camoufox (patched Firefox: realistic fingerprint, humanized mouse and
keyboard), waits for a Cloudflare/JS challenge, clicks the turnstile when it is there, records every media request the
player makes (URL + the headers needed to replay it) and writes the final page HTML. Everything goes out on stdout as
NDJSON, one event per line, so the Node side can forward a stream as soon as it shows up.

The challenge is retried: one click in one context often does nothing, so the script makes up to `attempts` fresh browser
contexts (default 3), waits for the turnstile iframe to appear, moves the mouse to it in small steps, clicks, then waits
for the page content. Every attempt logs its reason, and the best attempt (the one with media requests) is the one that
is reported.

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
    # DDoS-Guard (Voe uses it, with hCaptcha)
    ".h-captcha",
    "iframe[src*='hcaptcha.com']",
    "[class*='ddos-guard' i]",
]
CHALLENGE_TEXT = ["verify you are human", "checking your browser", "just a moment", "attention required", "ddos-guard"]
TURNSTILE_FRAME = "iframe[src*='challenges.cloudflare.com']"
MAX_HTML = 1_500_000
MAX_BODY = 300_000
MAX_ATTEMPTS = 4
TURNSTILE_POLL_S = 8.0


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


async def captcha_vendor(page) -> str:
    """Which challenge this page uses. Turnstile can be clicked; an image captcha cannot (no solver here)."""
    try:
        html = (await page.content())[:400_000]
    except Exception:
        return ""
    lowered = html.lower()
    if "hcaptcha.com" in lowered or "h-captcha" in lowered:
        return "hCaptcha"
    if "recaptcha" in lowered:
        return "reCAPTCHA"
    if "challenges.cloudflare.com" in lowered or "turnstile" in lowered:
        return "Turnstile"
    if "ddos-guard" in lowered:
        return "DDoS-Guard"
    return ""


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


async def move_to(page, x: float, y: float, rng: random.Random) -> None:
    """Move the pointer in small steps, with a little jitter at the end: a jump to the pixel looks scripted."""
    for _ in range(rng.randint(1, 2)):
        await page.mouse.move(x + rng.uniform(-40, 40), y + rng.uniform(-40, 40), steps=rng.randint(4, 10))
        await asyncio.sleep(rng.uniform(0.05, 0.2))
    await page.mouse.move(x, y, steps=rng.randint(12, 28))
    await asyncio.sleep(rng.uniform(0.1, 0.3))


async def click_challenge(page, rng: random.Random) -> tuple[bool, str]:
    """Wait for the turnstile, click it like a person. Returns (clicked, reason for the log)."""
    # The challenge frame often appears a few seconds after the page: poll instead of clicking into the void.
    deadline = time.monotonic() + TURNSTILE_POLL_S
    frame = None
    while time.monotonic() < deadline:
        try:
            box = page.locator(TURNSTILE_FRAME).first
            if await box.count() > 0 and await box.is_visible():
                frame = await box.content_frame()
                if frame is not None:
                    break
        except Exception:
            pass
        await asyncio.sleep(0.4)

    if frame is not None:
        try:
            target = frame.locator("input[type='checkbox'], label").first
            if await target.count() > 0:
                bounds = await box.bounding_box()
                if bounds:
                    await move_to(page, bounds["x"] + bounds["width"] / 2, bounds["y"] + bounds["height"] / 2, rng)
                await human_idle(page, rng)
                await target.click(timeout=8000)
                return True, "clicked the Turnstile checkbox inside the challenge frame"
        except Exception as e:  # noqa: BLE001 - a missing element is normal
            return False, f"turnstile frame present but the click failed: {type(e).__name__}: {e}"

    # No frame: click the centre of the challenge stage, where the widget usually is.
    try:
        stage = page.locator("#challenge-stage, #cf-challenge-running").first
        if await stage.count() > 0:
            bounds = await stage.bounding_box()
            if bounds:
                await move_to(page, bounds["x"] + bounds["width"] / 2, bounds["y"] + bounds["height"] / 2, rng)
                await page.mouse.down()
                await asyncio.sleep(rng.uniform(0.05, 0.14))
                await page.mouse.up()
                return True, "clicked the centre of the challenge stage (no turnstile frame found)"
    except Exception as e:  # noqa: BLE001
        return False, f"challenge stage click failed: {type(e).__name__}: {e}"

    return False, f"no turnstile frame appeared in {int(TURNSTILE_POLL_S)} s and no challenge stage was visible"


async def click_texts(page, labels: list[str]) -> None:
    """Best-effort clicks for age gates / "continue" / play buttons."""
    for label in labels:
        try:
            target = page.get_by_text(label, exact=False).first
            if await target.count() > 0 and await target.is_visible():
                await target.click(timeout=2500)
                log(f'clicked "{label}"')
                await asyncio.sleep(0.6)
                return
        except Exception:
            continue


async def run_attempt(launch: dict, url: str, budget_s: float, settle_ms: int, click_text: list[str], rng: random.Random) -> dict:
    """One fresh context: load, solve the challenge, wait for media. Returns data, never raises for a missing stream."""
    from camoufox.async_api import AsyncCamoufox

    start = time.monotonic()
    requests: list[dict] = []
    media_count = 0
    last_media_at = 0.0

    async def handle_response(response) -> None:
        nonlocal media_count, last_media_at
        request = response.request
        target = request.url
        if any(r["url"] == target for r in requests) or not MEDIA_RE.search(target):
            return
        media_count += 1
        last_media_at = time.monotonic()
        info = {
            "type": "request",
            "url": target,
            "method": request.method,
            "status": response.status,
            "resourceType": request.resource_type,
            "requestHeaders": dict(request.headers),
            "responseHeaders": dict(response.headers),
            "at": now_ms(start),
        }
        if PLAYLIST_RE.search(target):
            try:
                info["body"] = (await response.text())[:MAX_BODY]
            except Exception:
                pass
        requests.append(info)

    async with AsyncCamoufox(**launch) as browser:
        context = await browser.new_context()
        page = await context.new_page()
        page.on("response", lambda r: asyncio.create_task(handle_response(r)))

        await page.goto(url, wait_until="domcontentloaded", timeout=60_000)
        log(f"loaded {page.url}")

        deadline = time.monotonic() + budget_s
        state = "none"
        clicked = False
        click_reason = ""
        while time.monotonic() < deadline:
            if not await challenge_present(page):
                state = "solved" if clicked else "none"
                if clicked:
                    log(f"challenge passed ({click_reason})")
                break
            state = "unsolved"
            emit({"type": "challenge", "state": state})
            vendor = await captcha_vendor(page)
            if vendor in ("hCaptcha", "reCAPTCHA"):
                # An image selection needs a human or a paid solver. Say it once, then stop clicking into the void.
                click_reason = f"{vendor} image challenge: it cannot be solved headless (use a solved cookie or a proxy)"
                log(click_reason)
                await asyncio.sleep(2.0)
                break
            clicked_now, click_reason = await click_challenge(page, rng)
            clicked = clicked or clicked_now
            log(f"challenge present ({vendor or 'unknown vendor'}); {click_reason}")
            await asyncio.sleep(rng.uniform(2.5, 4.5))

        if state == "unsolved" and not await challenge_present(page):
            state = "solved"
            log("challenge page disappeared after the last click")
        emit({"type": "challenge", "state": state})

        await click_texts(page, click_text)

        # Keep listening for a media request: players start on a timer, on a click, or after an ad.
        media_deadline = min(deadline, time.monotonic() + max(8.0, settle_ms / 1000 + 8))
        while time.monotonic() < media_deadline:
            if media_count and time.monotonic() - last_media_at > settle_ms / 1000:
                break
            await human_idle(page, rng)
            await asyncio.sleep(rng.uniform(0.5, 1.2))

        try:
            html = (await page.content())[:MAX_HTML]
        except Exception:
            html = ""
        cookies = "; ".join(f"{c['name']}={c['value']}" for c in await context.cookies())
        try:
            user_agent = await page.evaluate("() => navigator.userAgent")
        except Exception:
            user_agent = ""

        if media_count:
            reason = f"{media_count} media request(s), challenge {state}"
        elif state == "unsolved":
            reason = f"challenge never passed: the page stayed behind the turnstile ({click_reason or 'no click taken'})"
        else:
            reason = f"page loaded (challenge {state}), no media request: the player did not start or the link is dead"

        return {
            "requests": requests,
            "finalUrl": page.url,
            "title": await page.title(),
            "html": html,
            "challenge": state,
            "userAgent": user_agent,
            "cookies": cookies,
            "reason": reason,
            "media": media_count,
        }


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
    settlement = int(job.get("settleMs") or 5_000)
    click_text = list(job.get("clickText") or [])
    proxy = job.get("proxy")
    locale = job.get("locale") or "en-US"
    humanize = bool(job.get("humanize", True))
    headless = bool(job.get("headless", True))
    attempts = min(MAX_ATTEMPTS, max(1, int(job.get("attempts") or 3)))

    try:
        from camoufox.async_api import AsyncCamoufox  # noqa: F401 - checked here for the error message below
    except Exception as e:  # noqa: BLE001
        emit({"type": "error", "message": f"camoufox is not installed: {e}"})
        return 3

    rng = random.Random()
    start = time.monotonic()
    launch: dict = {"headless": headless, "humanize": humanize, "locale": locale}
    if proxy:
        launch["proxy"] = {"server": proxy}
        log("using the configured proxy")

    # Every attempt needs its own slice of the Node-side budget.
    budget_s = max(20.0, (timeout_ms / 1000) / attempts)
    results: list[dict] = []
    reasons: list[str] = []

    for n in range(1, attempts + 1):
        log(f"attempt {n}/{attempts} ({int(budget_s)} s, fresh context)")
        try:
            result = await run_attempt(launch, url, budget_s, settlement, click_text, rng)
        except Exception as e:  # noqa: BLE001
            reason = f"{type(e).__name__}: {e}"
            reasons.append(f"attempt {n}: {reason}")
            log(f"attempt {n} failed: {reason}")
            continue
        reasons.append(f"attempt {n}: {result['reason']}")
        log(f"attempt {n}: {result['reason']}")
        results.append(result)
        if result["requests"]:
            log(f"stopping after attempt {n}: media found")
            break

    if not results:
        emit({"type": "error", "message": f"every attempt failed: {'; '.join(reasons)}"})
        return 1

    # Report the attempt with media; otherwise the last one (its HTML is still worth a look).
    best = max(results, key=lambda r: (r["media"], r["challenge"] == "solved"))
    for request in best["requests"]:
        emit(request)
    emit({"type": "cookies", "value": best["cookies"]})
    emit(
        {
            "type": "page",
            "finalUrl": best["finalUrl"],
            "title": best["title"],
            "html": best["html"],
            "challenge": best["challenge"],
            "userAgent": best["userAgent"],
        }
    )
    log(f"captured {best['media']} media request(s) in {((time.monotonic() - start)):.1f} s; {'; '.join(reasons)}")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
