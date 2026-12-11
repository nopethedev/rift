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
from urllib.parse import urlparse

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
    # A Cloudflare interstitial often has its wording only in the <title>: "Just a moment..." with a body that just says
    # "Enable JavaScript and cookies to continue". Check the title before the DOM.
    try:
        title = (await page.title()).lower()
        if any(mark in title for mark in ("just a moment", "attention required", "ddos-guard", "access denied")):
            return True
    except Exception:
        pass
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


async def solve_challenge(page, rng: random.Random, deadline: float) -> tuple[str, str]:
    """Wait for the challenge, click the turnstile when it is clickable. Returns (state, last reason)."""
    state = "none"
    clicked = False
    reason = ""
    while time.monotonic() < deadline:
        if not await challenge_present(page):
            state = "solved" if clicked else "none"
            if clicked:
                log(f"challenge passed ({reason})")
            break
        state = "unsolved"
        emit({"type": "challenge", "state": state})
        vendor = await captcha_vendor(page)
        if vendor in ("hCaptcha", "reCAPTCHA"):
            # An image selection needs a human or a paid solver. Say it once, then stop clicking into the void.
            reason = f"{vendor} image challenge: it cannot be solved headless (use a solved cookie or a proxy)"
            log(reason)
            await asyncio.sleep(2.0)
            break
        clicked_now, reason = await click_challenge(page, rng)
        clicked = clicked or clicked_now
        log(f"challenge present ({vendor or 'unknown vendor'}); {reason}")
        await asyncio.sleep(rng.uniform(2.5, 4.5))

    if state == "unsolved" and not await challenge_present(page):
        state = "solved"
        log("challenge page disappeared after the last click")
    emit({"type": "challenge", "state": state})
    return state, reason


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
        state, click_reason = await solve_challenge(page, rng, deadline)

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


# Strategy 1: in-page fetch from the page that just passed the challenge, with a referrer and same-origin mode.
FETCH_SAME_ORIGIN_JS = """
async ([urls, referrer]) => {
  const out = [];
  for (const u of urls) {
    try {
      const r = await fetch(u, {
        credentials: "include",
        mode: "same-origin",
        referrer,
        headers: { accept: "application/json, text/plain, */*" },
      });
      out.push({ url: u, status: r.status, body: (await r.text()).slice(0, 300000), type: r.headers.get("content-type") || "" });
    } catch (e) {
      out.push({ url: u, status: 0, body: String(e), type: "" });
    }
  }
  return out;
}
"""

# Fallback for navigation: same origin, cookies and clearance as the browser session.
FETCH_JS = """
async (urls) => {
  const out = [];
  for (const u of urls) {
    try {
      const r = await fetch(u, { credentials: "include", headers: { accept: "application/json" } });
      out.push({ url: u, status: r.status, body: (await r.text()).slice(0, 300000), type: r.headers.get("content-type") || "" });
    } catch (e) {
      out.push({ url: u, status: 0, body: String(e), type: "" });
    }
  }
  return out;
}
"""


async def wait_challenge_cleared(page, seconds: float) -> bool:
    """Give a managed challenge time to pass on its own. True when the challenge page is gone."""
    end = time.monotonic() + max(0.0, seconds)
    while time.monotonic() < end:
        if not await challenge_present(page):
            return True
        await asyncio.sleep(1.0)
    return not await challenge_present(page)


def looks_like_json(text: str) -> bool:
    head = (text or "").lstrip()[:1]
    return head in ("{", "[")


async def fetch_json_in_page(page, url: str, rng: random.Random, deadline: float) -> dict:
    """Ask for one API URL inside the browser.

    A plain in-page `fetch` looks like an XHR to the WAF, so the link endpoint answers it with a challenge. A normal
    navigation is treated as a page request and can be let through, so navigate first, read the rendered body, and if the
    endpoint answers with a challenge page, solve that challenge on the spot and ask again. Only then fall back to `fetch`.
    """
    short = url.split("?")[0]
    for attempt in (1, 2):
        try:
            response = await page.goto(url, wait_until="domcontentloaded", timeout=45_000)
            status = response.status if response else 0
            content_type = (response.headers.get("content-type") if response else "") or ""
            text = await page.evaluate("() => (document.body ? document.body.innerText : '')")
            if looks_like_json(text) or (200 <= status < 300 and "json" in content_type.lower()):
                return {"url": url, "status": status, "body": text[:300000], "type": content_type}

            if await challenge_present(page):
                # A managed challenge often passes by itself once its JavaScript has run: wait before clicking anything.
                if await wait_challenge_cleared(page, min(12.0, max(3.0, deadline - time.monotonic()))):
                    log(f"{short}: the challenge cleared itself; asking again")
                    if attempt == 1:
                        continue
                else:
                    log(f"{short} answered with a challenge (HTTP {status}); clicking it and retrying")
                    state, reason = await solve_challenge(page, rng, deadline)
                    log(f"{short}: challenge {state} ({reason or 'no click needed'})")
                    if attempt == 1 and state != "unsolved":
                        continue
            log(f"navigation to {short} gave HTTP {status} ({content_type or 'no type'}); trying fetch")
            break
        except Exception as e:  # noqa: BLE001
            log(f"navigation to {short} failed: {type(e).__name__}: {e}")
            break

    try:
        results = await page.evaluate(FETCH_JS, [url])
        return results[0]
    except Exception as e:  # noqa: BLE001
        return {"url": url, "status": 0, "body": f"{type(e).__name__}: {e}", "type": ""}


def judge_api_answer(results: list[dict]) -> tuple[bool, str]:
    """Did every requested URL come back as JSON?"""
    if not results:
        return False, "no answer"
    answered = 0
    for result in results:
        body = (result.get("body") or "").lstrip()
        if 200 <= int(result.get("status") or 0) < 300 and body[:1] in ("{", "["):
            answered += 1
    first = results[0]
    head = (first.get("body") or "").lstrip()[:70].replace("\n", " ")
    outcome = f"HTTP {first.get('status')}, {answered}/{len(results)} JSON answer(s)"
    if answered != len(results):
        outcome += f"; first body: {head}"
    return answered == len(results), outcome


async def run_api_main(
    launch: dict,
    origin_url: str,
    urls: list[str],
    timeout_ms: int,
    attempts: int,
    rng: random.Random,
    cookie_header: str = "",
    strategies: list[str] | None = None,
) -> int:
    """Source API mode: pass the challenge once, then run the JSON GETs inside that cleared page."""
    from camoufox.async_api import AsyncCamoufox

    budget_s = max(15.0, (timeout_ms / 1000) / attempts)
    for n in range(1, attempts + 1):
        log(f"api attempt {n}/{attempts} ({int(budget_s)} s, fresh context)")
        try:
            async with AsyncCamoufox(**launch) as browser:
                context = await browser.new_context()
                if cookie_header:
                    domain = urlparse(origin_url).hostname or ""
                    cookies = []
                    for pair in cookie_header.split(";"):
                        if "=" in pair and domain:
                            name, value = pair.split("=", 1)
                            cookies.append({"name": name.strip(), "value": value.strip(), "domain": domain, "path": "/"})
                    if cookies:
                        await context.add_cookies(cookies)
                        log(f"restored {len(cookies)} cookie(s) from the earlier session")
                page = await context.new_page()
                await page.goto(origin_url, wait_until="domcontentloaded", timeout=60_000)
                log(f"api session on {page.url}")
                state, reason = await solve_challenge(page, rng, time.monotonic() + budget_s)
                log(f"api session: challenge {state} ({reason or 'no challenge'})")
                results: list[dict] = []
                api_deadline = time.monotonic() + budget_s
                for name in strategies or ["same-context"]:
                    if name == "same-context":
                        log("strategy 1: in-page fetch from the page that passed the challenge")
                        data = await page.evaluate(FETCH_SAME_ORIGIN_JS, [urls, page.url])
                        for item in data:
                            item["strategy"] = "same-context"
                        worked, reason = judge_api_answer(data)
                        results = data
                    elif name == "navigate":
                        log("strategy 3: navigate the tab to the API URL")
                        data = []
                        for target in urls:
                            item = await fetch_json_in_page(page, target, rng, api_deadline)
                            item["strategy"] = "navigate"
                            data.append(item)
                        worked, reason = judge_api_answer(data)
                        results = data
                    else:
                        worked, reason = False, f"unknown strategy {name}"
                        log(f"strategy {name}: {reason}")
                        continue
                    emit({"type": "strategy", "name": name, "outcome": reason})
                    log(f"strategy {name}: {reason}")
                    if worked:
                        break

                cookies = "; ".join(f"{c['name']}={c['value']}" for c in await context.cookies())
                emit({"type": "cookies", "value": cookies})

                answered = 0
                for result in results:
                    emit(
                        {
                            "type": "json",
                            "url": result["url"],
                            "status": result["status"],
                            "body": result["body"],
                            "contentType": result.get("type") or "",
                            "strategy": result.get("strategy") or "",
                        }
                    )
                    body = (result["body"] or "").lstrip()
                    if 200 <= result["status"] < 300 and body[:1] in ("{", "["):
                        answered += 1
                log(f"api attempt {n}: {answered}/{len(urls)} JSON answer(s), challenge {state}")
                if answered == len(urls):
                    return 0
        except Exception as e:  # noqa: BLE001
            log(f"api attempt {n} failed: {type(e).__name__}: {e}")
    emit({"type": "error", "message": "the source API never returned JSON from a cleared session"})
    return 1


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
    cookie_header = str(job.get("cookies") or "")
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

    json_urls = [str(u) for u in (job.get("jsonUrls") or []) if u]
    if json_urls:
        strategies = [str(s) for s in (job.get("strategies") or ["same-context"]) if s]
        return await run_api_main(launch, url, json_urls, timeout_ms, attempts, random.Random(), cookie_header, strategies)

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
