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
  {"type":"calibrate","phase":"waiting|clicked|rejected|timeout|browser","url":...}   (live calibration session)
  {"type":"calibration","used":"challenge|extract","url":...}                 (a saved click was applied)

The browser is never given the user's real identity: this is a fresh, throwaway profile per run. Exit code 0 means the
capture finished (a stream may still be missing); anything else is a sidecar failure.

Install (optional, see docs/DOWNLOADER.md):
  python3 -m pip install camoufox[geoip] && python3 -m camoufox fetch
"""

from __future__ import annotations

import asyncio
import base64
import json
import math
import os
import platform
import random
import re
import shutil
import sys
import threading
import time
from urllib.parse import quote, urlparse, urlsplit, urlunsplit

# Query names that carry a credential. A source URL is shown to the owner (row, frame label, error, log), so the value
# becomes `***`: the endpoint stays readable and the key never lands in a screenshot.
SECRET_PARAMS = ("key", "token", "api_key", "apikey", "auth", "password", "secret", "sig", "signature", "session")


def mask_url(url: str) -> str:
    """The URL with every credential in its query replaced by `***`. Not a URL: returned unchanged."""
    text = str(url or "")
    try:
        parts = urlsplit(text)
    except Exception:  # noqa: BLE001
        return text
    if not parts.query:
        return text
    pairs = []
    for pair in parts.query.split("&"):
        name = pair.split("=", 1)[0]
        if "=" in pair and name.lower() in SECRET_PARAMS:
            pairs.append(f"{name}=***")
        else:
            pairs.append(pair)
    return urlunsplit((parts.scheme, parts.netloc, parts.path, "&".join(pairs), parts.fragment))


# In API mode this is the endpoint the call asks for, masked. Every frame and the waiting card show it, so the owner sees
# `/api/v1/l?key=***` and not the site root a redirect happened to land on.
API_ENDPOINT = ""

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
    # Cloudflare's own challenge page renders Turnstile explicitly into a div; the iframe inside it comes later.
    "[id^='cf-chl-widget-']",
    "input[name='cf-turnstile-response']",
    "[class*='ddos-guard' i]",
]
CHALLENGE_TITLE_MARKS = ("just a moment", "attention required", "ddos-guard", "access denied")
CHALLENGE_TEXT = [
    "verify you are human",
    "checking your browser",
    "just a moment",
    "attention required",
    "ddos-guard",
    # The interstitial Cloudflare shows when it only checks the connection: a spinner and these words, no tick box.
    "performing security verification",
]
TURNSTILE_FRAME = "iframe[src*='challenges.cloudflare.com']"
# The generic engine wants the whole play session, not the first seconds: how long to keep recording, and how many
# requests to keep. A page can ask for one; the default is eight seconds and four hundred requests.
GENERIC_PLAY_S = 8.0
GENERIC_MAX_REQUESTS = 400
MAX_HTML = 1_500_000
MAX_BODY = 300_000
MAX_ATTEMPTS = 4
TURNSTILE_POLL_S = 8.0
# A managed challenge usually passes by itself once its own JavaScript has run: wait that long before clicking anything.
SELF_CLEAR_WAIT_S = 8.0
# After a real click the page often clears a second or two later: watch for that instead of sleeping blindly.
CLICK_SETTLE_S = 6.0
# A configured NopeCHA needs time to answer an image grid before the attempt is called a loss.
NOPECHA_WAIT_S = 20.0
# Everything a person can really click on a challenge page: a tick box, a Turnstile/hCaptcha frame, or the box
# Cloudflare's own challenge page mounts. A page with none of these only shows a spinner and clears itself.
CHALLENGE_WIDGET_SELECTORS = (
    "iframe[src*='challenges.cloudflare.com']",
    "iframe[src*='hcaptcha.com']",
    "iframe[title*='challenge' i]",
    "[id^='cf-chl-widget-']",
    "input[name='cf-turnstile-response']",
    "input[type='checkbox']",
    "[role='checkbox']",
    ".h-captcha",
)
# The plain words a row and /admin/test show for each case. The owner must be able to tell the two Cloudflare pages apart
# without reading a container log.
CHALLENGE_SELF_NOTE = "waiting for cloudflare to clear itself (no checkbox on the page)"
CHALLENGE_WIDGET_NOTE = "a tick box is on the page"
CHALLENGE_IMAGE_NOTE = "an image puzzle is on the page"
# A spinner page is not a final answer: Cloudflare shows the spinner first and mounts the tick box seconds later, at a
# random moment. These two lines say the wait is still looking, and then that the box arrived.
CHALLENGE_WATCH_NOTE = "no tick box yet, the spinner page is still checking — watching"
CHALLENGE_LATE_WIDGET_NOTE = "the tick box appeared on the spinner page"
# The spinner's own motion, read as text for the row only. It never stops a click: a real page often keeps its loading
# icon turning while the tick box is already there and clickable, and waiting on that icon is what made the owner's page
# circle about and never press. Two small frames are compared a moment apart.
# How far apart the two frames are, how often a busy page is re-sampled, and how much of it one frame may take.
SPINNER_SAMPLE_GAP_S = 0.6
SPINNER_SAMPLE_EVERY_S = 1.0
SPINNER_REGION_MAX_PX = 360
# The click cadence: while the challenge is up, one attempt every this many seconds. Nothing may delay an attempt — not
# the spinner reading, not a slow screenshot, and not the movement — because the next click time is compared with the
# clock and not with the length of a step.
CLICK_INTERVAL_S = 10.0
# The next press is not on a metronome: the base interval is scaled by a random amount in this range, so the page sees an
# impatient hand and not a clock. It never falls below CLICK_INTERVAL_MIN_S: every attempt still ends in a real press.
# The working script retries its press every 10 s, and that pace is the one that ticks the box on the owner's page.
CLICK_INTERVAL_JITTER = (0.9, 1.1)
CLICK_INTERVAL_MIN_S = 8.0
# The press escalations, in the order a person tries them after a press that left the box unchecked. The first attempt is
# the plain press; after that each attempt changes the press instead of repeating the same one: the box's own frame first
# (it addresses the box in the frame's coordinates and not the page's), then a point off its centre, then the keyboard,
# then a long hold, and last real X input from the window system when the run has a display.
# The winning press is repeated before the press itself changes: the script that ticks the box presses the same way every
# 10 s for its whole budget. Only after this many presses that left the box unchecked does the next step run.
PRESS_REPEAT = 3
PRESS_STEPS = ("plain", "frame", "off-centre", "space", "enter", "hold", "os")
PRESS_LABELS = {
    "plain": "a plain click on the box",
    "frame": "a click through the box's own frame",
    "off-centre": "a click 2 to 3 px off the centre inside the box",
    "space": "focus on the box and the Space key",
    "enter": "focus on the box and the Enter key",
    "hold": "a press held down for 300 to 400 ms",
    "os": "a press from the operating system through xdotool",
}
# The press itself: a hand rests on the box, presses, keeps the button down, then lets go. `Mouse.click` is an instant
# down and up in the same millisecond, and the owner watched exactly that get ignored. Every wait is jittered.
PRESS_SETTLE_S = (0.04, 0.12)
PRESS_HOLD_S = (0.06, 0.18)
# The three tiny moves before the button: the working script settles onto the box on a 1.5 px ring, 40-90 ms a step.
PRESS_CIRCLE_R = 1.5
PRESS_CIRCLE_STEPS = 3
PRESS_CIRCLE_GAP_S = (0.04, 0.09)
# The rest after the button comes up, in seconds: 200-500 ms, the same as the script that ticks the box.
PRESS_REST_S = (0.2, 0.5)
# The pause on the box after the path and before the press: the pointer has arrived, and the hand has not pressed yet.
PRESS_ARRIVE_S = (0.4, 1.2)
# How long a held press stays down, in seconds: a widget can ignore an instant down/up and take a press a person holds.
HOLD_S = (0.3, 0.4)
# A press through `xdotool` is real X input, which is as trusted as it gets: it is the last step, and only under a display.
OS_PRESS_TIMEOUT_S = 3.0
# A window-system press goes down and stays down for this long: a hand holds a button, it does not tap it.
OS_PRESS_HOLD_S = (0.07, 0.16)
# The page viewport a challenge runs at: the size the working script uses, so a page sees the same layout and the tick
# box sits where a press that really works found it. The headed window stays 1280x800: that is the frame around the page.
CHALLENGE_VIEWPORT = (1280, 720)
# What the browser says it is, in the row's words. The identity and the canvas readback are two launch facts a page can
# see, so a refused press is judged with them in view instead of another guess about the launch.
BROWSER_IDENTITY = ["unknown"]
# The press proof is read from both places on purpose: the page and the challenge frame keep their own record of the
# events, because a point outside the frame is exactly the difference between the two failures.
# Why the last window-system press could not run, in the row's words. A step that silently falls back to a page press is a
# step the owner cannot see, and three runs ended on exactly that: the row said nothing and the box stayed unchecked.
OS_PRESS_NOTE = [""]
# What the window system's pointer really landed on, and the other facts a refused press is judged by: row text.
OS_EVIDENCE = [{}]
# The correction the hover proved, in CSS pixels, kept for the whole run: a window position is off by a fixed amount, so
# one correction serves every later press. `OS_SHIFT_TRIED` means it is applied once and never re-learned.
OS_ORIGIN_SHIFT = [0.0, 0.0]
OS_SHIFT_TRIED = [False]
# The challenge frame's own requests, per page: their last status is the one fact a refused press cannot show by itself.
CHALLENGE_STATUS_MARKS = ("challenges.cloudflare.com", "/cdn-cgi/challenge-platform/")
CHALLENGE_STATUS: dict = {}
# The randomness one press without an `rng` of its own uses, and the timings of the last press for the log.
PRESS_RNG = random.Random()
PRESS_LAST = [{}]


def next_press_index(index: int) -> int:
    """The press to try after `index` left the box unchecked: the next one, and never the same one twice in a row.

    The order is `PRESS_STEPS`. At the end of the list the press walks back one step, so a page that refuses the last one
    still sees a different press next time instead of the same press again.
    """
    if index + 1 < len(PRESS_STEPS):
        return index + 1
    return max(0, len(PRESS_STEPS) - 2)

# The catalogue page: PrimeWire's own item page, rendered here so its script fills each source row with its gos link.
# The root is the site's home page, where the search box lives; the search runs in this page because the site's own JS
# adds the `ds` token that plain HTTP requests do not have (`/filter` answers 401 without it).
CATALOGUE_ROOT = os.environ.get("WEB_DL_CATALOGUE_URL", "https://primewire.channel/home")
CATALOGUE_RESULT_LIMIT = 15
CATALOGUE_SEARCH_WAIT_S = 25.0
CATALOGUE_ITEM_WAIT_S = 25.0
# A small word list so the title check is about the film's name, not the words every page carries.
CATALOGUE_STOP_WORDS = {"the", "a", "an", "and", "of", "to", "in", "on", "for", "part", "movie", "film"}
# The human path onto the box, in page pixels: a bezier, an overshoot and correction steps. It must fit inside the
# interval, so it is capped, and the click goes down at the end of the path even when the cap is reached first.
CLICK_PATH_MAX_S = 2.0
# One pointer move never runs longer than this, so a hung move can never stall the cadence.
MOVEMENT_GUARD_S = 1.5
# The spinner reading takes this long at most, and only in a wait that has this much room. It is text for the row.
CLICK_MOTION_GUARD_S = 1.6
CLICK_MOTION_ROOM_S = 1.9
# The whole challenge loop, not one click budget. A box that is still unchecked when a budget ends is clicked again after
# a short gap, and after a few failed budgets the page is reloaded so a widget that ignores the first presses gets a fresh
# challenge. The outer limit is generous and is a setting on the Node side (`WEB_DL_CHALLENGE_OUTER_MS`): a run never says
# "unsolved" while the admin is still watching.
CHALLENGE_OUTER_MS_DEFAULT = 180_000
CHALLENGE_ROUND_GAP_S = 1.5
# A reload restarts the challenge, and the script that really ticks the box never reloads: it keeps pressing on its 10 s
# interval for the whole budget. A reload stays the last resort, after four budgets with the box still unchecked.
CHALLENGE_ROUNDS_BEFORE_RELOAD = 4
# The aim pictures of every attempt: the folder the other run artifacts use, and the folder name for one run.
CHALLENGE_DEBUG_PARENT = "perf"
CHALLENGE_DEBUG_SUFFIX = "-challenge"
SPINNER_STAGE_SELECTORS = (
    "#challenge-stage",
    "#cf-challenge-running",
    ".cf-spinner-please-wait",
    "#challenge-body-text",
)
# The impatient hand while a challenge is pending: small drifts between two polls, and a full shuffle now and then.
MOTION_STEP_S = (0.35, 0.8)
MOTION_SHUFFLE_CHANCE = 0.22
# How often a live calibration samples the spinner while it waits for the admin's click.
LIVE_CLICK_MOTION_S = 2.0
# How often a spinner page looks again for a tick box, in seconds.
WATCH_STEP_S = 1.0
# How often a live calibration looks at the click queue and at the page, in seconds.
LIVE_CLICK_POLL_S = 0.5
# A self-resolving interstitial is watched in 1 s steps and photographed this often for the live panel.
SELF_CHALLENGE_SHOT_S = 4.0
# The click path's budget when the job names none (`WEB_DL_SOURCE_CHALLENGE_MS` on the Node side).
CHALLENGE_CLICK_MS_DEFAULT = 25_000
# Live frames for the admin test mode: about two screenshots a second, in memory only. A frame is a JPEG taken by the
# browser itself, about 1280 px wide, after the page painted.
FRAME_MAX_WIDTH = 1280
FRAME_PAINT_CAP_S = 3.0
FRAME_PAINT_SETTLE_S = 0.4
# About two frames a second while the browser works: cheap enough to stream during a real resolve.
FRAME_INTERVAL_S = 0.5
# The pointer ring the owner sees in every frame: a click must be visible, not invisible automation.
POINTER_RADIUS = 18
POINTER_STROKE = 3

POINTER_JS = """
(() => {
  if (window.__riftPointer) return;
  const R = __R__;
  const S = __S__;
  let ring = null, flash = null, timer = null;
  // The pointer position the browser itself reports. The ring is drawn from this and nothing else: a guessed spot would
  // be a picture of a pointer that is not there.
  let last = null;
  const ensure = () => {
    if (!document.body) return null;
    if (!ring) {
      ring = document.createElement('div');
      ring.setAttribute('data-rift-pointer', '1');
      ring.style.cssText = `position:fixed;left:0;top:0;width:${R * 2}px;height:${R * 2}px;border:${S}px solid #ff2d2d;` +
        'border-radius:50%;pointer-events:none;z-index:2147483647;transform:translate(-50%,-50%);opacity:0;' +
        'transition:opacity .45s ease-out;box-sizing:border-box';
      flash = document.createElement('div');
      flash.setAttribute('data-rift-flash', '1');
      flash.style.cssText = `position:fixed;left:0;top:0;width:${R * 2}px;height:${R * 2}px;border:${S}px solid #ff2d2d;` +
        'border-radius:50%;pointer-events:none;z-index:2147483646;transform:translate(-50%,-50%);opacity:0;box-sizing:border-box';
      document.body.appendChild(flash);
      document.body.appendChild(ring);
    }
    return ring;
  };
  let lastAt = 0;
  const place = (x, y) => {
    last = [x, y];
    lastAt = Date.now();
    const el = ensure();
    if (!el) return;
    el.style.left = x + 'px';
    el.style.top = y + 'px';
    flash.style.left = x + 'px';
    flash.style.top = y + 'px';
    el.style.opacity = '1';
    clearTimeout(timer);
    // A short fade after each move: the ring stays faintly visible, so a still frame still shows the pointer.
    timer = setTimeout(() => { el.style.opacity = '0.35'; }, 600);
  };
  window.__riftPointer = place;
  window.__riftPointerGet = () => (last ? [last[0], last[1]] : null);
  // When the last move arrived. A frame keeps its own reading, and the newest one across the page and its frames is the
  // pointer's real last position: a move that ends inside a cross-site frame never reaches the page's own document.
  window.__riftPointerWhen = () => lastAt;
  window.__riftPointerFlash = () => {
    const el = ensure();
    if (!el) return;
    flash.style.transition = 'none';
    flash.style.opacity = '0.9';
    flash.style.transform = 'translate(-50%,-50%) scale(1)';
    requestAnimationFrame(() => {
      flash.style.transition = 'opacity .6s ease-out, transform .6s ease-out';
      flash.style.opacity = '0';
      flash.style.transform = 'translate(-50%,-50%) scale(2.2)';
    });
  };
  // Every real move is followed, whatever made it: the humanizer's moves, a wheel scroll and a click all report here.
  // The counters are the proof that a movement loop is really running on this page: a silent no-op leaves them at zero.
  window.__riftMoves = window.__riftMoves || 0;
  window.__riftPointerMoves = window.__riftPointerMoves || 0;
  addEventListener('mousemove', (e) => { window.__riftMoves++; place(e.clientX, e.clientY); }, true);
  addEventListener('pointermove', (e) => { window.__riftPointerMoves++; place(e.clientX, e.clientY); }, true);
  addEventListener('mousedown', (e) => { place(e.clientX, e.clientY); window.__riftPointerFlash(); }, true);
  addEventListener('pointerdown', (e) => { place(e.clientX, e.clientY); window.__riftPointerFlash(); }, true);
  addEventListener('DOMContentLoaded', () => { ensure(); });
})();
""".replace("__R__", str(POINTER_RADIUS)).replace("__S__", str(POINTER_STROKE))


async def install_pointer(page) -> None:
    """Draw the ring the owner sees in every frame. Never raises: a page without a body just has no ring yet."""
    try:
        await page.add_init_script(POINTER_JS)
        await page.evaluate(POINTER_JS)
    except Exception:  # noqa: BLE001 - a missing ring must never stop a capture
        pass


# Where the ring last sat, as a fraction of the frame. It is only ever written from a position the browser itself
# reported, so a page that navigated (the source API call, a challenge that moved on) still shows the pointer where it
# really was, and never at a guessed spot in the middle of the frame.
POINTER_POS: list[float | None] = [None, None]


async def pointer_report(page) -> tuple[float, float] | None:
    """The pointer position the page reports, in CSS pixels, or None before the browser has moved it.

    The browser is the only source of this: `clientX`/`clientY` from its own `mousemove` and `pointermove` events, in the
    same CSS pixels the viewport and the screenshot use. No device pixels, no scaling, no centre-of-frame placeholder.
    """
    try:
        found = await page.evaluate("() => (window.__riftPointerGet ? window.__riftPointerGet() : null)")
    except Exception:  # noqa: BLE001 - a page mid-navigation has no script yet
        return None
    if not isinstance(found, (list, tuple)) or len(found) != 2:
        return None
    try:
        return float(found[0]), float(found[1])
    except (TypeError, ValueError):
        return None


async def pointer_anywhere(page) -> tuple[tuple[float, float] | None, str]:
    """The newest pointer position the page reports, and where it was read: `the page`, `a frame` or `''`.

    A move that ends inside a cross-site frame belongs to that frame's document, so the page's own last reading is stale
    by exactly the distance to the box, which reads as a miss that never happened. Every frame keeps its own reading with
    a timestamp; the newest wins, and a point inside a frame is mapped through the frame's place and scale into page
    pixels, the same space the mouse clicks in.
    """
    best: tuple[float, tuple[float, float], str] | None = None
    try:
        point = await pointer_report(page)
        when = float(await page.evaluate("() => (window.__riftPointerWhen ? window.__riftPointerWhen() : 0)") or 0)
        if point is not None:
            best = (when, point, "the page")
    except Exception:  # noqa: BLE001 - a page mid-navigation reports nothing
        pass
    for frame in _child_frames(page)[:6]:
        try:
            if await frame.evaluate("() => typeof window.__riftPointerGet") != "function":
                await frame.evaluate(POINTER_JS)
            local = await frame.evaluate("() => (window.__riftPointerGet ? window.__riftPointerGet() : null)")
            at = float(await frame.evaluate("() => (window.__riftPointerWhen ? window.__riftPointerWhen() : 0)") or 0)
            if not isinstance(local, (list, tuple)) or len(local) != 2 or not at:
                continue
            rect = await frame_rect(frame)
            if rect is None:
                continue
            seen = map_frame_point(rect, rect["inner"], (float(local[0]), float(local[1])))
            if best is None or at > best[0]:
                best = (at, seen, "a frame")
        except Exception:  # noqa: BLE001 - a frame that refuses a script is skipped
            continue
    return (best[1], best[2]) if best else (None, "")


async def place_pointer(page, x: float | None = None, y: float | None = None) -> None:
    """Put the ring where the browser says the pointer is (or on a point a caller just clicked).

    With no point given, the position is read from the page. Only when this page cannot report one (a fresh document
    before the first move) is the last reported fraction used, so a frame taken after a reload still shows the pointer
    where it last really was. If neither is known, no ring is drawn: a wrong spot would be worse than none.
    """
    try:
        width, height = await _viewport(page)
        if x is not None and y is not None:
            POINTER_POS[0] = max(0.0, min(1.0, float(x)))
            POINTER_POS[1] = max(0.0, min(1.0, float(y)))
            await page.evaluate(
                "([x, y]) => { if (window.__riftPointer) window.__riftPointer(x, y); }",
                [POINTER_POS[0] * width, POINTER_POS[1] * height],
            )
            return
        found = await pointer_report(page)
        if found is not None:
            # The point is already in the page's own pixels; the ring is drawn in the page, so no scaling is applied.
            await page.evaluate(
                "([x, y]) => { if (window.__riftPointer) window.__riftPointer(x, y); }",
                [found[0], found[1]],
            )
            POINTER_POS[0] = max(0.0, min(1.0, found[0] / width if width else 0.0))
            POINTER_POS[1] = max(0.0, min(1.0, found[1] / height if height else 0.0))
            return
        if POINTER_POS[0] is None or POINTER_POS[1] is None:
            return
        await page.evaluate(
            "([x, y]) => { if (window.__riftPointer) window.__riftPointer(x, y); }",
            [POINTER_POS[0] * width, POINTER_POS[1] * height],
        )
    except Exception:  # noqa: BLE001
        pass


def emit_start(headless: bool) -> None:
    """First line of every run: which display the browser will use. The Node side repeats it when the sidecar dies."""
    emit(
        {
            "type": "start",
            "display": os.environ.get("DISPLAY") or None,
            "headless": bool(headless),
        }
    )


def emit_browser_started() -> None:
    """The browser process is really up: a run that never gets this line died before the browser started."""
    emit({"type": "browser", "started": True, "display": os.environ.get("DISPLAY") or None})


# The one job for this process, and the clicks the admin sends while it runs. A live calibration session keeps stdin open
# after the job line, so the page can send a click point and the same browser continues from there.
JOB: dict = {}
CLICKS: "asyncio.Queue[dict]" = asyncio.Queue()


def emit(event: dict) -> None:
    sys.stdout.write(json.dumps(event, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def log(message: str) -> None:
    emit({"type": "log", "message": message})


def now_ms(start: float) -> int:
    return int((time.monotonic() - start) * 1000)


# ------------------------------------------------------------ NopeCHA (CAPTCHA solver addon)

ADDON_DEFAULT = "/opt/camoufox-addons/noptcha"


def nopecha_path() -> str:
    """Where the unpacked NopeCHA addon folder is: NOPECHA_EXT_PATH, else the image default."""
    return (os.environ.get("NOPECHA_EXT_PATH") or ADDON_DEFAULT).strip()
# Signed id of "NopeCHA: CAPTCHA Solver" 0.6.1 on addons.mozilla.org.
NOPECHA_ID = "{2f67aecb-5dac-4f76-9378-0ac4f2bedc9c}"
NOPECHA_POPUP = "assets/1pmjta.html"
# The addon's own import page: its content script reads the URL hash and writes the key through the background page.
NOPECHA_SETUP = "https://nopecha.com/setup"
_NOPECHA_DONE = False
# Set by setup_nopecha: the addon is in the browser this run (a key alone is not enough).
_NOPECHA_LOADED = False


def addon_dirs() -> list[str]:
    """Extracted addon folders from CAMOUFOX_ADDONS (comma or colon separated), else the image default."""
    raw = (os.environ.get("CAMOUFOX_ADDONS") or "").strip()
    if raw.lower() in ("none", "off", "0"):
        return []
    wanted = [part.strip() for part in re.split(r"[:,]", raw) if part.strip()] if raw else [nopecha_path()]
    found = []
    key = (os.environ.get("NOPECHA_KEY") or "").strip()
    if not key:
        # The addon solves nothing without its key: leave it out instead of loading a dead extension.
        wanted = [w for w in wanted if "nopecha" not in w.lower() and "noptcha" not in w.lower()]
        log("nopecha: not loaded (no NOPECHA_KEY)")
    for path in wanted:
        if os.path.isfile(os.path.join(path, "manifest.json")):
            found.append(path)
        else:
            log(f"addon skipped: {path} has no manifest.json")
    return found


def profile_dirs() -> list[str]:
    """Every running Camoufox profile directory from the browser command lines."""
    found = []
    for pid in os.listdir("/proc"):
        if not pid.isdigit():
            continue
        try:
            with open(f"/proc/{pid}/cmdline", "rb") as fh:
                args = [part.decode(errors="ignore") for part in fh.read().split(b"\0")]
        except OSError:
            continue
        if "-profile" not in args:
            continue
        index = args.index("-profile")
        if index + 1 < len(args) and args[index + 1] not in found:
            found.append(args[index + 1])
    return found


def installed_addons() -> dict[str, str]:
    """Addon id -> internal uuid, from the profile prefs Firefox writes while it runs."""
    addons: dict[str, str] = {}
    for profile in profile_dirs():
        try:
            with open(os.path.join(profile, "prefs.js"), errors="ignore") as fh:
                text = fh.read()
        except OSError:
            continue
        match = re.search(r'user_pref\("extensions\.webextensions\.uuids", "(.+?)"\);', text)
        if not match:
            continue
        try:
            addons.update(json.loads(match.group(1).encode().decode("unicode_escape")))
        except (ValueError, UnicodeDecodeError):
            continue
    return addons


def nopecha_artifact(name: str, text: str) -> str:
    """Write one page or note next to the other run artifacts; returns the path for the log."""
    stamp = time.strftime("%Y-%m-%dT%H-%M-%S", time.gmtime())
    directory = os.path.join("perf", f"webdl-{stamp}-nopecha")
    os.makedirs(directory, exist_ok=True)
    path = os.path.join(directory, name)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(text)
    return path


# Fill the addon's key field, if the page ever opens in this browser: find a real input, set it through the native
# setter (so the page's own framework sees the change), press Enter and click a save-like button.
SET_NOPECHA_KEY_JS = """
(key) => {
  const inputs = Array.from(document.querySelectorAll('input, textarea'));
  const named = (el) => [(el.placeholder || ''), (el.name || ''), (el.id || ''), (el.getAttribute('aria-label') || '')].join(' ');
  const field = inputs.find((el) => /key|token|api/i.test(named(el))) || inputs[0];
  if (!field) return { found: false, inputs: inputs.length, text: (document.body ? document.body.innerText : '').slice(0, 400) };
  const proto = field.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(field, key);
  field.dispatchEvent(new Event('input', { bubbles: true }));
  field.dispatchEvent(new Event('change', { bubbles: true }));
  field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  const button = Array.from(document.querySelectorAll('button')).find((b) => /save|apply|submit|enable|ok/i.test(b.innerText || ''));
  if (button) button.click();
  return { found: true, tag: field.tagName, name: named(field).trim(), typed: field.value === key };
}
"""

READ_NOPECHA_KEY_JS = """
() => {
  const inputs = Array.from(document.querySelectorAll('input, textarea'));
  return inputs.map((el) => el.value || '').filter(Boolean);
}
"""


def nopecha_configured() -> bool:
    """Is a NopeCHA key set for this run? It only solves an image challenge when the addon got the key."""
    return bool((os.environ.get("NOPECHA_KEY") or "").strip())


async def setup_nopecha(context) -> dict:
    """Report whether the addon is loaded, and import NOPECHA_KEY when it is set. Never raises."""
    global _NOPECHA_DONE, _NOPECHA_LOADED
    addons = {}
    for _ in range(24):
        addons = installed_addons()
        if NOPECHA_ID in addons:
            break
        await asyncio.sleep(0.5)
    loaded = NOPECHA_ID in addons
    _NOPECHA_LOADED = loaded
    uuid = addons.get(NOPECHA_ID)
    log(f"nopecha loaded: {'yes' if loaded else 'no'}" + (f" (uuid {uuid})" if uuid else " (addon not in the browser prefs)"))
    key = (os.environ.get("NOPECHA_KEY") or "").strip()
    result = {"loaded": loaded, "keySet": "skipped", "detail": ""}
    if not loaded:
        # Name the folder: a missing addon folder is the most common reason an image challenge stays unsolved, and the
        # row repeats this line in plain words instead of failing without a word.
        folder = nopecha_path()
        result["detail"] = (
            f"no manifest.json in {folder}"
            if not os.path.isfile(os.path.join(folder, "manifest.json"))
            else "the addon is not in the browser"
        )
    elif not key:
        result["detail"] = "NOPECHA_KEY is not set"
    elif _NOPECHA_DONE:
        result.update(keySet="yes", detail="set earlier in this run")
    else:
        result.update(await _import_nopecha_key(context, uuid, key))
    _NOPECHA_DONE = True
    log(f"nopecha key set: {result['keySet']}" + (f" ({result['detail']})" if result.get("detail") else ""))
    return result


async def _import_nopecha_key(context, uuid: str | None, key: str) -> dict:
    """Try the addon's settings page first, then its documented import page. Log what really happened."""
    if uuid:
        page = None
        try:
            page = await context.new_page()
            await page.goto(f"moz-extension://{uuid}/{NOPECHA_POPUP}", wait_until="domcontentloaded", timeout=10_000)
            html = await page.content()
            path = nopecha_artifact("nopecha-settings.html", html.replace(key, "***"))
            log(f"nopecha settings page opened ({len(html)} bytes, saved to {path})")
            typed = await page.evaluate(SET_NOPECHA_KEY_JS, key)
            if not typed.get("found"):
                note = nopecha_artifact("nopecha-no-field.txt", json.dumps(typed, indent=2) + "\n")
                log(f"nopecha settings page has no key field ({typed.get('inputs')} inputs); saved to {note}")
            else:
                await asyncio.sleep(1.5)
                values = await page.evaluate(READ_NOPECHA_KEY_JS)
                if key in values:
                    return {"keySet": "yes", "detail": "read back from the settings page"}
                log(f"nopecha settings page did not keep the key in field {typed.get('name')!r}")
        except Exception as e:  # noqa: BLE001
            note = nopecha_artifact("nopecha-settings-error.txt", f"{type(e).__name__}: {e}\n")
            log(f"nopecha settings page did not open: {type(e).__name__}: {str(e).splitlines()[0][:160]} (saved to {note})")
        finally:
            if page is not None:
                try:
                    await page.close()
                except Exception:  # noqa: BLE001
                    pass

    # The addon's own import page (https://nopecha.com/setup#KEY) hands the key to its background script. That is the
    # documented flow for a browser whose extension pages cannot be opened by automation.
    page = None
    try:
        page = await context.new_page()
        await page.goto(f"{NOPECHA_SETUP}#{quote(key, safe='')}", wait_until="domcontentloaded", timeout=45_000)
        await page.wait_for_function("() => /Imported settings|Invalid URL/.test(document.body ? document.body.innerText : '')", timeout=20_000)
        text = await page.evaluate("() => document.body ? document.body.innerText : ''")
        html = await page.content()
        path = nopecha_artifact("nopecha-import.html", html.replace(key, "***"))
        if "Imported settings" in text and re.search(r"^key\b", text, re.M):
            log(f"nopecha key imported through {NOPECHA_SETUP} (page saved to {path})")
            return {"keySet": "yes", "detail": "imported through nopecha.com/setup; not re-read from addon storage"}
        log(f"nopecha import page did not list a key ({text.strip().splitlines()[:2]!r}); saved to {path}")
        return {"keySet": "no", "detail": "the import page did not accept the key"}
    except Exception as e:  # noqa: BLE001
        note = nopecha_artifact("nopecha-import-error.txt", f"{type(e).__name__}: {e}\n")
        log(f"nopecha key import failed: {type(e).__name__}: {str(e).splitlines()[0][:160]} (saved to {note})")
        return {"keySet": "no", "detail": "the import page did not load"}
    finally:
        if page is not None:
            try:
                await page.close()
            except Exception:  # noqa: BLE001
                pass


async def challenge_present(page) -> bool:
    # A Cloudflare interstitial often has its wording only in the <title>: "Just a moment..." with a body that just says
    # "Enable JavaScript and cookies to continue". Check the title before the DOM.
    try:
        title = (await page.title()).lower()
        if any(mark in title for mark in CHALLENGE_TITLE_MARKS):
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


# The owner's words for the browser: put the pointer in a random spot, be impatient, move around, click the box several
# times, move again, then wait. Nothing here may repeat a fixed spot, a fixed distance or a fixed pause.
_last_pause = 0.0
# How long the page is watched after a click, before the next attempt. Never longer than the time to that attempt.
ROUND_WATCH_S = 2.0


async def vary(rng: random.Random, low: float, high: float) -> float:
    """Sleep a random time inside a range, and never the same time twice in a row."""
    global _last_pause
    value = rng.uniform(low, high)
    for _ in range(4):
        if abs(value - _last_pause) > 0.04:
            break
        value = rng.uniform(low, high)
    else:
        value = min(high, value + 0.06) if value < high else max(low, value - 0.06)
    _last_pause = value
    await asyncio.sleep(value)
    return value


# How many pointer moves this run dispatched, and the last spinner-motion reading. Both travel with the challenge event,
# so a movement loop that silently does nothing can never pass again.
MOVES = [0]
LAST_MOTION = ["unknown"]
FIDGET_WARNED = [False]


async def pointer_move(page, x: float, y: float, rng: random.Random, steps: int | None = None) -> None:
    """One real pointer move, counted. Every move in this file goes through here."""
    await page.mouse.move(x, y, steps=steps if steps is not None else rng.randint(2, 5))
    MOVES[0] += 1


async def page_moves(page) -> tuple[int, int]:
    """The mousemove and pointermove events the page itself counted. (0, 0) on a page with no counter installed."""
    try:
        found = await page.evaluate("() => [window.__riftMoves || 0, window.__riftPointerMoves || 0]")
    except Exception:  # noqa: BLE001 - a page mid-navigation has no counter yet
        return 0, 0
    if not isinstance(found, (list, tuple)) or len(found) != 2:
        return 0, 0
    try:
        return int(found[0]), int(found[1])
    except (TypeError, ValueError):
        return 0, 0


async def drift(page, rng: random.Random) -> bool:
    """One small impatient step: the hand shifts a little and rests. Cheap enough to run between two polls."""
    try:
        width, height = await _viewport(page)
    except Exception:  # noqa: BLE001 - a page mid-navigation has no viewport
        return False
    found = await pointer_report(page)
    x, y = found if found is not None else (width / 2, height / 2)
    x = min(width - 20, max(20, x + rng.uniform(-90, 90)))
    y = min(height - 20, max(20, y + rng.uniform(-60, 60)))
    try:
        await pointer_move(page, x, y, rng)
    except Exception:  # noqa: BLE001 - a page mid-navigation has no pointer target
        return False
    return True


async def keep_moving(page, rng: random.Random, seconds: float) -> None:
    """Keep the hand on the page: small drifts, and now and then a full impatient shuffle.

    The movement starts as soon as the page is interactive and runs while the challenge is pending, so the owner watching
    the frame sees a pointer at work and not a frozen picture. Every caller bounds it: it stops when the challenge clears
    or the budget ends. A move that fails is never hidden: the counter stays where it is and the caller sees it.
    """
    end = time.monotonic() + max(0.0, seconds)
    while time.monotonic() < end:
        if rng.random() < MOTION_SHUFFLE_CHANCE:
            await human_fidget(page, rng)
        else:
            await drift(page, rng)
        pause = rng.uniform(*MOTION_STEP_S)
        await asyncio.sleep(min(pause, max(0.0, end - time.monotonic())))


async def human_fidget(page, rng: random.Random, moves: int | None = None) -> None:
    """Impatient movement: a hop to a random spot, then a few short moves with a little jitter and uneven pauses."""
    try:
        width, height = await _viewport(page)
    except Exception:  # noqa: BLE001 - a page mid-navigation has no viewport
        return
    try:
        x, y = rng.uniform(30, width - 30), rng.uniform(30, height - 30)
        await pointer_move(page, x, y, rng)
        await vary(rng, 0.04, 0.2)
        # Camoufox's own humanizer already softens every move, so a few short moves are enough here: more of them would
        # eat the click budget without making the pointer look any more human.
        for _ in range(moves if moves is not None else rng.randint(1, 3)):
            # Short, uneven steps: an impatient hand, never a straight line at one speed.
            x = min(width - 15, max(15, x + rng.choice((-1, 1)) * rng.uniform(12, 90)))
            y = min(height - 15, max(15, y + rng.choice((-1, 1)) * rng.uniform(8, 60)))
            await pointer_move(page, x, y, rng, steps=rng.randint(2, 4))
            await vary(rng, 0.03, 0.15)
        if rng.random() < 0.25:
            await page.mouse.wheel(0, rng.choice((-1, 1)) * rng.randint(50, 280))
            await vary(rng, 0.1, 0.35)
    except Exception as e:  # noqa: BLE001 - a page mid-navigation has no pointer target
        # A move that never reached the page is said out loud once: silence here is what made a still pointer look fine.
        if not FIDGET_WARNED[0]:
            FIDGET_WARNED[0] = True
            log(f"pointer movement failed: {type(e).__name__}: {str(e).splitlines()[0][:120]}")


async def human_idle(page, rng: random.Random) -> None:
    """The old name for the same thing: random spots, short impatient moves, pauses that vary."""
    await human_fidget(page, rng)


async def move_to(page, x: float, y: float, rng: random.Random) -> None:
    """Move the pointer onto the point in two short hops.

    Camoufox's own humanizer already curves and eases every move, so a long step list of our own only costs the click
    budget: a few steps per hop land in the same place, and a real click still follows a human path.
    """
    await pointer_move(page, x + rng.uniform(-18, 18), y + rng.uniform(-14, 14), rng, steps=rng.randint(2, 4))
    await vary(rng, 0.04, 0.12)
    await pointer_move(page, x, y, rng)
    await vary(rng, 0.05, 0.14)


def challenge_note(kind: str) -> str:
    """The plain sentence for one kind of challenge page: a tick box, a spinner only, or an image puzzle."""
    if kind == "widget":
        return CHALLENGE_WIDGET_NOTE
    if kind == "image":
        return CHALLENGE_IMAGE_NOTE
    return CHALLENGE_SELF_NOTE


async def challenge_kind(page) -> str:
    """What this challenge page really is: `widget` (something to click), `image` (a puzzle) or `self` (spinner only).

    This is the difference between a page a person can pass and a page that only resolves itself. A click into a spinner
    does nothing, so the two must never be handled the same way. A Turnstile box usually sits inside a cross-origin frame,
    so a child frame that is a Turnstile/challenge frame counts as a widget too.
    """
    vendor = await captcha_vendor(page)
    if vendor in ("hCaptcha", "reCAPTCHA"):
        return "image"
    for selector in CHALLENGE_WIDGET_SELECTORS:
        try:
            locator = page.locator(selector)
            if await locator.count() > 0 and await locator.first.is_visible():
                return "widget"
        except Exception:  # noqa: BLE001 - a page mid-navigation has no DOM yet
            continue
    for frame in _child_frames(page):
        url = (frame.url or "").lower()
        if "challenges.cloudflare.com" in url or "turnstile" in url or "hcaptcha.com" in url:
            return "widget"
    return "self"


def _child_frames(page) -> list:
    """The frames inside the page, main frame first out. A closed page has none."""
    try:
        main = page.main_frame
        return [f for f in page.frames if f is not main]
    except Exception:  # noqa: BLE001 - a closed page has no frames
        return []


async def frame_widget_point(page) -> tuple[float, float] | None:
    """The tick box inside a child frame, in page coordinates.

    A Turnstile box lives in its own cross-origin iframe, so a page-level selector never sees it. A locator inside a child
    frame reports the position relative to the page viewport, which is exactly where a person's click has to land: the
    click goes to the page, not to 0,0 of the frame.
    """
    for frame in _child_frames(page):
        for selector, fx, fy in (
            ("input[type='checkbox']", 0.5, 0.5),
            ("[role='checkbox']", 0.5, 0.5),
            ("#challenge-stage", 0.5, 0.5),
            ("body", 0.5, 0.5),
        ):
            try:
                box = frame.locator(selector).first
                if await box.count() == 0 or not await box.is_visible():
                    continue
                bounds = await box.bounding_box()
                if bounds and bounds["width"] >= 10 and bounds["height"] >= 10:
                    return bounds["x"] + bounds["width"] * fx, bounds["y"] + bounds["height"] * fy
            except Exception:  # noqa: BLE001 - a frame mid-navigation has no DOM
                continue
    return None


# -------------------------------------------------------- The aim point, and the page's proof that it is on the box

# The aim mark: our own element, drawn where the click will go. It carries `pointer-events:none` and its own attribute, so
# it is never what the hit test reports, and the hit test hides it with the ring.
AIM_MARK_JS = """
([x, y, show]) => {
  let el = document.querySelector('[data-rift-aim]');
  if (!show || x === null || y === null) { if (el && el.parentNode) el.parentNode.removeChild(el); return; }
  if (!document.body) return;
  const R = 22;
  if (!el) {
    el = document.createElement('div');
    el.setAttribute('data-rift-aim', '1');
    el.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483645;box-sizing:border-box;border-radius:50%;' +
      'opacity:.95;border:3px solid #ff2d2d;' +
      'background:linear-gradient(to right,transparent 48%,#ff2d2d 48%,#ff2d2d 52%,transparent 52%),' +
      'linear-gradient(to bottom,transparent 48%,#ff2d2d 48%,#ff2d2d 52%,transparent 52%);';
    document.body.appendChild(el);
  }
  el.style.left = (x - R) + 'px';
  el.style.top = (y - R) + 'px';
  el.style.width = (R * 2) + 'px';
  el.style.height = (R * 2) + 'px';
}
"""

# What the page itself reports under a point: the element, its path, and whether any of that path is the challenge widget.
# A hit on our own ring is named, so the caller can reject it instead of counting it as a hit on the box.
ELEMENT_AT_JS = """
([x, y]) => {
  const desc = (el) => {
    if (!el || !el.tagName) return 'nothing';
    const tag = el.tagName.toLowerCase();
    const id = el.id ? '#' + el.id : '';
    let host = '';
    if (tag === 'iframe') {
      const src = el.getAttribute('src') || '';
      const m = /^https?:\\/\\/([^/]+)/i.exec(src);
      host = m ? '[' + m[1] + ']' : src ? '[srcdoc]' : '[no src]';
      const title = el.getAttribute('title') || '';
      if (!host && title) host = '[' + title.slice(0, 20) + ']';
    }
    const role = el.getAttribute ? el.getAttribute('role') : null;
    return tag + id + host + (role ? '[' + role + ']' : '');
  };
  const sel = "iframe[src*='challenges.cloudflare.com'],iframe[src*='hcaptcha.com'],iframe[title*='challenge' i]," +
    "#challenge-stage,[id^='cf-chl-widget-'],input[type='checkbox'],[role='checkbox'],.h-captcha," +
    "input[name='cf-turnstile-response']";
  let el = document.elementFromPoint(x, y);
  const chain = [];
  let widget = '';
  let ours = false;
  for (let node = el, i = 0; node && i < 10; node = node.parentElement, i++) {
    chain.push(desc(node));
    if (node.getAttribute) {
      if (node.getAttribute('data-rift-pointer') !== null || node.getAttribute('data-rift-flash') !== null ||
          node.getAttribute('data-rift-aim') !== null) ours = true;
    }
    try { if (!widget && node.matches && node.matches(sel)) widget = desc(node); } catch (e) {}
  }
  return { under: desc(el), chain: chain, widget: widget, ours: ours };
}
"""

# A box inside a frame, in that frame's own document: never touched by a parent transform, so a frame drawn at half or
# double size still reports the box where the box really is.
FRAME_BOX_JS = """
(selector) => {
  const el = document.querySelector(selector);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return null;
  const style = getComputedStyle(el);
  if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) return null;
  return { x: r.left, y: r.top, w: r.width, h: r.height };
}
"""


async def aim_mark(page, x: float | None, y: float | None, show: bool = True) -> None:
    """Draw the aim point into the page for a debug picture, or remove it. Never raises."""
    try:
        await page.evaluate(AIM_MARK_JS, [x, y, bool(show) and x is not None and y is not None])
    except Exception:  # noqa: BLE001 - a page mid-navigation has no body to draw on
        pass


# The folder of this run's aim pictures, made on first use: `perf/webdl-<stamp>-challenge`.
CHALLENGE_DIR: list[str] = [""]


def challenge_debug_dir() -> str:
    """The folder the admin can open for this run's aim pictures. Empty when it cannot be made."""
    if not CHALLENGE_DIR[0]:
        stamp = time.strftime("%Y-%m-%dT%H-%M-%S", time.gmtime())
        directory = os.path.join(CHALLENGE_DEBUG_PARENT, f"webdl-{stamp}{CHALLENGE_DEBUG_SUFFIX}")
        try:
            os.makedirs(directory, exist_ok=True)
        except OSError as e:
            log(f"the challenge picture folder was not made: {e}")
            return ""
        CHALLENGE_DIR[0] = directory
    return CHALLENGE_DIR[0]


async def aim_shot(page, x: float, y: float, name: str) -> str:
    """One viewport PNG with the aim point drawn on it, at one pixel per CSS pixel. Empty when it cannot be taken.

    The ring is hidden and the aim mark is drawn, so the picture shows the point the click will use and no ring of ours
    under it. A miss is then visible as an image: the crosshair sits off the box, or on page chrome.
    """
    directory = challenge_debug_dir()
    if not directory:
        return ""
    path = os.path.join(directory, name)
    try:
        await set_ring(page, False)
        await aim_mark(page, x, y, True)
        await asyncio.sleep(0.05)
        shot = await page.screenshot(type="png", scale="css", timeout=6000)
        with open(path, "wb") as fh:
            fh.write(shot)
        return path
    except Exception as e:  # noqa: BLE001 - a picture that cannot be taken is said, never hidden
        log(f"the aim picture was not taken: {type(e).__name__}: {str(e).splitlines()[0][:120]}")
        return ""
    finally:
        try:
            await aim_mark(page, None, None, False)
            await set_ring(page, True)
        except Exception:  # noqa: BLE001 - a page mid-navigation has no body
            pass


async def element_at(page, x: float, y: float) -> dict:
    """What the page reports under a point, and whether that belongs to the challenge widget."""
    try:
        found = await page.evaluate(ELEMENT_AT_JS, [x, y])
        if isinstance(found, dict):
            return found
    except Exception:  # noqa: BLE001 - a page mid-navigation has no script
        pass
    return {"under": "unknown", "chain": [], "widget": "", "ours": False}


async def page_box(page, selector: str) -> dict | None:
    """A box in the page's own document, in viewport CSS pixels, or None when it is absent or hidden."""
    try:
        found = await page.evaluate(FRAME_BOX_JS, selector)
        return found if isinstance(found, dict) else None
    except Exception:  # noqa: BLE001
        return None


async def frame_box(frame, selector: str) -> dict | None:
    """The same box read inside a child frame, in that frame's own document."""
    try:
        found = await frame.evaluate(FRAME_BOX_JS, selector)
        return found if isinstance(found, dict) else None
    except Exception:  # noqa: BLE001 - a cross-origin frame that refuses a script
        return None


FRAME_SELF_RECT_JS = """
() => {
  const el = window.frameElement;
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return null;
  return { x: r.left, y: r.top, w: r.width, h: r.height };
}
"""


async def frame_rect(frame) -> dict | None:
    """The frame's own place on the page, and the size its document lays out in.

    `frame_element().bounding_box()` is the visual rectangle of the iframe, so a CSS `transform: scale()` on its wrapper
    is already in it. The document inside still believes it has its own size, so the ratio between the two is the scale a
    point inside the frame is mapped through: without that ratio a box in a half-size frame is clicked at double distance
    from the frame's corner.
    """
    rect = None
    try:
        element = await frame.frame_element()
        rect = await element.bounding_box()
    except Exception:  # noqa: BLE001 - a frame whose iframe a closed shadow root holds has no element here
        rect = None
    if not rect or rect["width"] < 8 or rect["height"] < 8:
        # The frame's own `window.frameElement` sees the iframe even when the page's DOM walk does not (a closed shadow
        # root). It reports the same viewport rectangle, so the point is still a point on the page.
        try:
            own = await frame.evaluate(FRAME_SELF_RECT_JS)
        except Exception:  # noqa: BLE001
            own = None
        if isinstance(own, dict):
            rect = {
                "x": float(own.get("x") or 0.0),
                "y": float(own.get("y") or 0.0),
                "width": float(own.get("w") or 0.0),
                "height": float(own.get("h") or 0.0),
            }
    try:
        if not rect or rect["width"] < 8 or rect["height"] < 8:
            return None
        inner = await frame.evaluate("() => [window.innerWidth, window.innerHeight]")
        if not isinstance(inner, (list, tuple)) or len(inner) != 2 or not inner[0] or not inner[1]:
            inner = (rect["width"], rect["height"])
        return {
            "x": float(rect["x"]),
            "y": float(rect["y"]),
            "width": float(rect["width"]),
            "height": float(rect["height"]),
            "inner": (float(inner[0]), float(inner[1])),
        }
    except Exception:  # noqa: BLE001 - a frame mid-navigation has no element yet
        return None


def map_frame_point(rect: dict, inner: tuple[float, float], local: tuple[float, float]) -> tuple[float, float]:
    """A point inside a frame, in page CSS pixels: scaled by the frame's own size, then moved by its place on the page.

    Both spaces are CSS pixels of the page viewport, which is what the mouse and `elementFromPoint` use. The device pixel
    ratio never enters here: it changes the screenshot's pixels, not the click's. Pure on purpose, so the mapping can be
    checked without a browser.
    """
    width, height = inner
    scale_x = rect["width"] / width if width > 0 else 1.0
    scale_y = rect["height"] / height if height > 0 else 1.0
    return rect["x"] + local[0] * scale_x, rect["y"] + local[1] * scale_y


async def frame_is_widget(frame) -> bool:
    """Does this child frame hold the challenge widget? A Turnstile frame says so in its url or its title."""
    url = (frame.url or "").lower()
    if "challenges.cloudflare.com" in url or "turnstile" in url or "hcaptcha.com" in url:
        return True
    try:
        element = await frame.frame_element()
        title = (await element.get_attribute("title") or "").lower()
        src = (await element.get_attribute("src") or "").lower()
        if "challenge" in title or "turnstile" in src or "captcha" in src:
            return True
    except Exception:  # noqa: BLE001 - a frame with no element yet
        pass
    try:
        text = await frame.evaluate("() => (document.body ? document.body.innerText : '').slice(0, 200).toLowerCase()")
        return "verify you are human" in text or "challenge" in text
    except Exception:  # noqa: BLE001 - a frame that refuses a script is judged by its url only
        return False


async def widget_targets(page) -> list[dict]:
    """Every place the tick box can be, measured and named, best first.

    In the order a person would try them: the tick box itself, the left side of the frame it sits in (where a Turnstile box
    is drawn), then the middle of that frame. A box inside a child frame is read in the frame's own document and mapped
    through the frame's place on the page, so a frame drawn at half or double size still lands on its box.
    """
    out: list[dict] = []
    seen: set[tuple[int, int]] = set()

    def add(x: float, y: float, how: str, rect: dict | None = None, kind: str = "page") -> None:
        key = (int(x), int(y))
        if key in seen or x < 0 or y < 0:
            return
        seen.add(key)
        out.append({"x": float(x), "y": float(y), "how": how, "kind": kind, "rect": rect})

    for selector in ("input[type='checkbox']", "[role='checkbox']"):
        box = await page_box(page, selector)
        if box:
            add(box["x"] + box["w"] / 2, box["y"] + box["h"] / 2, f"{selector} itself", box)
    # A handful of frames at most: a page full of ad frames must not spend the click interval being read.
    for frame in _child_frames(page)[:6]:
        if not await frame_is_widget(frame):
            continue
        rect = await frame_rect(frame)
        if rect is None:
            continue
        for selector in ("input[type='checkbox']", "[role='checkbox']"):
            local = await frame_box(frame, selector)
            if local:
                x, y = map_frame_point(
                    rect, rect["inner"], (local["x"] + local["w"] / 2, local["y"] + local["h"] / 2)
                )
                add(x, y, f"{selector} inside the challenge frame", rect, "frame")
        add(
            rect["x"] + max(6.0, rect["width"] * 0.12),
            rect["y"] + rect["height"] / 2,
            "the left side of the challenge frame",
            rect,
            "frame",
        )
        add(
            rect["x"] + rect["width"] / 2,
            rect["y"] + rect["height"] / 2,
            "the middle of the challenge frame",
            rect,
            "frame",
        )
    for selector in ("#challenge-stage", "#cf-challenge-running", "[id^='cf-chl-widget-']"):
        box = await page_box(page, selector)
        if box and box["w"] >= 10 and box["h"] >= 10:
            add(box["x"] + box["w"] / 2, box["y"] + box["h"] / 2, f"the middle of {selector}", box)
    return out


async def verified_target(page) -> dict | None:
    """The point to click, with the page's own proof that it belongs to the challenge widget.

    A tick box somewhere on the page is not enough: the element under the aim point must be the box, the frame it sits in,
    or the stage that holds it. Page chrome and our own red ring are rejected. When no candidate passes, None is returned
    and the caller re-measures or waits instead of pressing a spot the page does not call the challenge.
    """
    await set_ring(page, False)
    try:
        for target in await widget_targets(page):
            hit = await element_at(page, target["x"], target["y"])
            under = str(hit.get("under") or "")
            on_widget = bool(hit.get("widget")) or under.startswith("iframe")
            # A widget frame can sit in a closed shadow root: the page's hit test then names the wrapper div, never the
            # iframe, although the point is inside the frame's own measured rectangle. That rectangle is the frame's own
            # report, so a point inside it is still on the challenge, and a point anywhere else is still refused.
            inside_frame = False
            rect = target.get("rect")
            if not on_widget and target.get("kind") == "frame" and isinstance(rect, dict):
                width = float(rect.get("width") or 0.0)
                height = float(rect.get("height") or 0.0)
                inside_frame = (
                    width >= 8
                    and height >= 8
                    and rect["x"] <= target["x"] <= rect["x"] + width
                    and rect["y"] <= target["y"] <= rect["y"] + height
                )
            if (on_widget or inside_frame) and not hit.get("ours"):
                target["hit"] = hit
                target["onWidget"] = True
                if inside_frame and not on_widget:
                    target["frameOnly"] = True
                return target
    finally:
        await set_ring(page, True)
    return None


# What the last click really did: the aim, the pointer the page itself reported just before the click, and the element
# under the aim. Read before the page moves on, because a click that clears the page takes its own evidence with it.
CLICK_EVIDENCE: list[dict] = [{}]


async def aim_record(
    page,
    n: int,
    target: dict | None,
    point: tuple[float, float] | None,
    landed: str = "",
    evidence: dict | None = None,
    picture: str = "",
) -> dict | None:
    """One record of one attempt: the aim point, the pointer the page reports, what is under it, and a picture.

    The picture is the proof the owner asked for: a viewport shot at one pixel per CSS pixel with the aim point drawn on
    it, saved in `perf/webdl-<stamp>-challenge`, so a miss is visible as an image and not only as a line of text. The
    pointer is read from the page after the move, so a move that never reached the box shows up as another number.
    """
    if point is None:
        return None
    x, y = point
    # The evidence taken at the moment of the click first: the pointer reported by the page then, and the element the
    # page named under the aim then. Reading them now would describe the page after the click, which may be a new page.
    pointer = (evidence or {}).get("pointer")
    pointer_from = (evidence or {}).get("pointerFrom") or ""
    if pointer is None:
        pointer, pointer_from = await pointer_anywhere(page)
    facts = await pixel_facts(page)
    hit = (target or {}).get("hit") or (evidence or {}).get("hit") or await element_at(page, x, y)
    drift = (evidence or {}).get("drift")
    # The picture is the one taken just before the click: after it the page may already be the cleared page, and a picture
    # of that shows nothing about where the click went. A miss has no click, so it takes its own picture here.
    path = picture or await aim_shot(page, x, y, f"attempt-{n}.png")
    record = {
        "n": n,
        "x": round(x, 1),
        "y": round(y, 1),
        "pointer": [round(pointer[0], 1), round(pointer[1], 1)] if pointer else None,
        "pointerFrom": pointer_from,
        "drift": drift,
        "under": str(hit.get("under") or "unknown")[:80],
        "chain": [str(part)[:40] for part in (hit.get("chain") or [])][:6],
        "onWidget": bool(target and target.get("onWidget")) or bool(hit.get("widget")),
        "viewport": [facts["width"], facts["height"]],
        "dpr": facts["dpr"],
        "rect": (target or {}).get("rect"),
        "file": path,
    }
    if landed:
        record["landed"] = landed[:80]
    log(
        f"aim {n}: {int(x)} x, {int(y)} y"
        + (f", pointer at {int(pointer[0])} x, {int(pointer[1])} y" if pointer else ", pointer not reported")
        + f", under it {record['under']}"
        + f", viewport {facts['width']}x{facts['height']} at dpr {facts['dpr']:g}"
        + (f", picture {path}" if path else ", no picture")
    )
    return record


async def widget_point(page) -> tuple[float, float] | None:
    """A point a click can use: the verified target when the page confirms it, else the plain measurement.

    The cadence uses `verified_target` directly, because it must not click a spot the page does not call the challenge.
    Detection call sites (`is there a box yet?`) use this: a box the page cannot confirm is still a box to look at again.
    """
    found = await verified_target(page)
    if found is not None:
        return found["x"], found["y"]
    return await measured_point(page)


async def measured_point(page) -> tuple[float, float] | None:
    """Where a person would click: the tick box itself, or the left edge of the Turnstile frame it sits in."""
    try:
        for selector, fx, fy in (
            ("input[type='checkbox']", 0.5, 0.5),
            ("[role='checkbox']", 0.5, 0.5),
            (TURNSTILE_FRAME, 0.06, 0.5),
            ("[id^='cf-chl-widget-']", 0.06, 0.5),
        ):
            box = page.locator(selector).first
            if await box.count() > 0 and await box.is_visible():
                bounds = await box.bounding_box()
                if bounds and bounds["width"] >= 10 and bounds["height"] >= 10:
                    return bounds["x"] + max(10.0, bounds["width"] * fx), bounds["y"] + bounds["height"] * fy
    except Exception:  # noqa: BLE001 - a page mid-navigation has no DOM
        pass
    try:
        label = page.get_by_text("Verify you are human", exact=False).first
        if await label.count() > 0 and await label.is_visible():
            bounds = await label.bounding_box()
            if bounds:
                return bounds["x"] - 26, bounds["y"] + bounds["height"] / 2
    except Exception:  # noqa: BLE001
        pass
    try:
        stage = page.locator("#challenge-stage, #cf-challenge-running").first
        if await stage.count() > 0:
            bounds = await stage.bounding_box()
            if bounds:
                return bounds["x"] + bounds["width"] / 2, bounds["y"] + bounds["height"] / 2
    except Exception:  # noqa: BLE001
        pass
    # Last: the box inside a cross-origin frame, measured through its own frame.
    return await frame_widget_point(page)


async def spinner_region(page) -> dict | None:
    """The small box that holds the spinner, in CSS pixels, or None when the page names no loading stage."""
    try:
        width, height = await _viewport(page)
    except Exception:  # noqa: BLE001 - a page mid-navigation has no viewport
        return None
    for selector in SPINNER_STAGE_SELECTORS:
        try:
            locator = page.locator(selector).first
            if await locator.count() == 0 or not await locator.is_visible():
                continue
            bounds = await locator.bounding_box()
            if not bounds or bounds["width"] < 16 or bounds["height"] < 16:
                continue
            w = min(float(bounds["width"]), float(SPINNER_REGION_MAX_PX), width)
            h = min(float(bounds["height"]), float(SPINNER_REGION_MAX_PX), height)
            if w < 16 or h < 16:
                continue
            return {
                "x": int(max(0.0, min(width - w, bounds["x"] + (bounds["width"] - w) / 2))),
                "y": int(max(0.0, min(height - h, bounds["y"] + (bounds["height"] - h) / 2))),
                "width": int(w),
                "height": int(h),
            }
        except Exception:  # noqa: BLE001 - a page mid-navigation has no stage
            continue
    return None


async def spinner_shot(page, region: dict | None) -> bytes | None:
    """One small PNG of the spinner region, or None when the page refuses the shot.

    `animations="allow"` matters: the default in `grab_frame` disables animations, and two frames of a disabled animation
    are identical on every page, so it would detect nothing.
    """
    try:
        return await page.screenshot(type="png", clip=region, animations="allow", timeout=5000, scale="css")
    except Exception:  # noqa: BLE001 - a page mid-navigation can refuse a shot
        return None


async def running_animations(page) -> int:
    """How many CSS animations the page reports as running now, or -1 when it has no Web Animations API."""
    try:
        count = await page.evaluate(
            "() => (document.getAnimations ? document.getAnimations().filter((a) => a.playState === 'running').length : -1)"
        )
    except Exception:  # noqa: BLE001 - a page mid-navigation has no script
        return -1
    try:
        return int(count)
    except (TypeError, ValueError):
        return -1


async def set_ring(page, shown: bool) -> None:
    """Hide or show our own pointer ring.

    The ring must never be part of a motion sample: it fades after every move, so on a still page it would read as motion
    and hold the click back for nothing.
    """
    try:
        await page.evaluate(
            "(show) => { for (const el of document.querySelectorAll('[data-rift-pointer],[data-rift-flash]')) "
            "el.style.visibility = show ? 'visible' : 'hidden'; }",
            shown,
        )
    except Exception:  # noqa: BLE001 - a page with no ring yet needs nothing hidden
        pass


async def spinner_motion(page) -> dict:
    """Is the page's spinner still moving? Two small frames a moment apart, plus the page's animation count.

    A Cloudflare interstitial turns a loading icon and swaps it for the tick box once the widget is ready, and the moment
    it stops the box exists. Reading that directly is the difference between "wait a fixed time and hope" and "click the
    box when the page says it is there". `state` is `moving`, `stopped` or `unknown` (both frames were needed); `region`
    says whether a real loading stage was found, because a page without one has nothing to read and is never delayed.
    """
    region = await spinner_region(page)
    # Our own ring is not page motion: it is hidden for the two frames and shown again afterwards.
    await set_ring(page, False)
    first = await spinner_shot(page, region)
    animations = await running_animations(page)
    await asyncio.sleep(SPINNER_SAMPLE_GAP_S)
    second = await spinner_shot(page, region)
    await set_ring(page, True)
    if first is None or second is None:
        state = "unknown"
    elif first == second:
        state = "stopped"
    else:
        state = "moving"
    LAST_MOTION[0] = state
    return {"state": state, "animations": animations, "region": region is not None}



# The click's own approach: the long human path the working script uses, then the click at its end.
def curved_path(start: tuple[float, float], target: tuple[float, float], rng: random.Random) -> list[tuple[float, float]]:
    """The long human path onto the target, point for point from the script that ticks the box.

    8-29 points: a bezier that bows to one side, overshoots the box by up to 8 px, carries noise that fades at both ends,
    and then 2-4 correction steps onto the point. The last point is the target itself: the click goes down only at the end
    of the path, with the pointer on the box.
    """
    sx, sy = start
    tx, ty = target
    distance = math.hypot(tx - sx, ty - sy)
    if distance < 5:
        steps = max(3, int(distance)) if distance > 0 else 3
        points: list[tuple[float, float]] = []
        for i in range(steps + 1):
            t = i / steps
            points.append(
                (
                    sx + (tx - sx) * t + (rng.random() - 0.5) * 0.3,
                    sy + (ty - sy) * t + (rng.random() - 0.5) * 0.3,
                )
            )
        return points

    steps = min(25, max(8, int(distance / 15))) + rng.randint(0, 4)
    bias = (rng.random() - 0.5) * 2
    deviation = min(distance * 0.4, 100.0)
    control_x = sx + (tx - sx) * (0.3 + rng.random() * 0.4) + bias * deviation
    control_y = sy + (ty - sy) * (0.3 + rng.random() * 0.4) + bias * deviation
    overshoot = min(distance * 0.15, 8.0)
    overshoot_x = tx + (rng.random() - 0.5) * overshoot
    overshoot_y = ty + (rng.random() - 0.5) * overshoot
    points = []
    for i in range(steps + 1):
        t = i / steps
        eased = t * t * (3 - 2 * t)
        x = (1 - eased) ** 2 * sx + 2 * (1 - eased) * eased * control_x + eased**2 * overshoot_x
        y = (1 - eased) ** 2 * sy + 2 * (1 - eased) * eased * control_y + eased**2 * overshoot_y
        # Noise that fades at both ends: the hand wobbles in the middle of the path, never at the box.
        amount = min(distance * 0.05, 3.0) * math.sin(t * math.pi)
        points.append((x + (rng.random() - 0.5) * amount, y + (rng.random() - 0.5) * amount))
    # 2-4 correction steps: the hand notices it is near the box and comes onto it, a pixel at a time.
    corrections = 2 + rng.randint(0, 2)
    last_x, last_y = points[-1]
    for i in range(1, corrections + 1):
        t = i / corrections
        points.append(
            (
                last_x + (tx - last_x) * t + (rng.random() - 0.5) * 1.0,
                last_y + (ty - last_y) * t + (rng.random() - 0.5) * 1.0,
            )
        )
    return points


def path_step_delay(index: int, total: int, rng: random.Random) -> float:
    """The pause after one path point, in seconds, from the working script.

    15-40 ms a step, slower near both ends, and slower again on the last three points: a hand starts and stops carefully
    and moves quicker through the middle of a path.
    """
    progress = index / max(1, total)
    delay_ms = 15 + rng.random() * 25
    if progress < 0.15 or progress > 0.85:
        delay_ms += 10 + rng.random() * 20
    if index > total - 3:
        delay_ms += 20 + rng.random() * 30
    return delay_ms / 1000.0


async def pointer_target(page, x: float, y: float) -> str:
    """What the page itself reports under (x, y): the proof that the click lands on the box.

    `bounding_box()` and the mouse both use CSS pixels of the page viewport, so a device pixel ratio of 2 changes the
    screenshot's pixels and not the click's. A box inside a cross-origin frame is measured through its own frame locator,
    which Playwright reports in page coordinates, and this reading names the element the pointer is really on: a click
    that lands nowhere is then told apart from a click that lands on the widget.
    """
    try:
        found = await page.evaluate(
            "(p) => { const el = document.elementFromPoint(p[0], p[1]);"
            " if (!el) return 'nothing';"
            " const role = el.getAttribute ? el.getAttribute('role') : null;"
            " return el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (role ? '[' + role + ']' : ''); }",
            [x, y],
        )
        return str(found)[:60]
    except Exception:  # noqa: BLE001 - a page mid-navigation has no script
        return "unknown"


async def pixel_facts(page) -> dict:
    """The page's own pixel facts: device pixel ratio, inner viewport, whole window, and scroll offset.

    Two spaces are in play and they are not the same: the screenshot is in device pixels (the device pixel ratio times the
    CSS pixels), while the mouse and `getBoundingClientRect()` are in CSS pixels of the inner viewport. The window size is
    read too, because a headed window has browser chrome around the viewport and a click computed from the window instead
    of the viewport lands tens of pixels off. Saying all of it out loud makes a missed click explainable, not a guess.
    """
    try:
        dpr, width, height, scroll_x, scroll_y, outer_w, outer_h = await page.evaluate(
            "() => [window.devicePixelRatio || 1, window.innerWidth, window.innerHeight,"
            " window.scrollX | 0, window.scrollY | 0, window.outerWidth | 0, window.outerHeight | 0]"
        )
        return {
            "dpr": float(dpr or 1),
            "width": int(width),
            "height": int(height),
            "window": f"{int(outer_w)}x{int(outer_h)}",
            "scroll": f"{int(scroll_x)}x{int(scroll_y)}",
        }
    except Exception:  # noqa: BLE001 - a page mid-navigation has no script
        return {"dpr": 1.0, "width": 0, "height": 0, "window": "unknown", "scroll": "unknown"}


async def pixel_scale(page) -> str:
    """The same facts as one log line: `dpr 2, viewport 1288x631, window 1288x631, scroll 0x0`."""
    facts = await pixel_facts(page)
    if not facts["width"]:
        return "pixel scale unknown"
    return (
        f"dpr {facts['dpr']:g}, viewport {facts['width']}x{facts['height']}, "
        f"window {facts['window']}, scroll {facts['scroll']}"
    )


# What a press really did: the box's own `checked` state and the token Turnstile writes when it accepts a person. It is
# read in the page and in every challenge frame, because the box usually lives in a cross-origin frame of its own. A press
# that is refused leaves both false, which is a fact the row can show instead of another hopeful click.
PRESS_TRUTH_JS = """
() => {
  const boxes = document.querySelectorAll("input[type='checkbox'], [role='checkbox']");
  let checked = null;
  for (const el of boxes) {
    const on = el.tagName === 'INPUT' ? !!el.checked : el.getAttribute('aria-checked') === 'true';
    if (on) checked = true;
    else if (checked === null) checked = false;
  }
  const field = document.querySelector("input[name='cf-turnstile-response'], textarea[name='cf-turnstile-response']");
  const token = !!(field && String(field.value || '').length > 8);
  return { checked: checked, token: token, boxes: boxes.length };
}
"""


async def click_truth(page) -> dict:
    """The box's `checked` state and whether a Turnstile token appeared, read after a press.

    `checked` is True when any box on the page or in a challenge frame is ticked, False when one is there and unticked,
    and None when there is no box left to read (a cleared page). `widget` says a box was found at all, so a row can tell
    "the press did nothing" from "there is nothing to read any more". Never raises: a page that navigated mid-read has
    no box, which is not an error.
    """
    seen: dict = {"checked": None, "token": False, "widget": False}
    places = [page]
    places.extend(_child_frames(page)[:6])
    for place in places:
        try:
            found = await place.evaluate(PRESS_TRUTH_JS)
        except Exception:  # noqa: BLE001 - a frame that refuses a script is skipped
            continue
        if not isinstance(found, dict):
            continue
        if found.get("boxes"):
            seen["widget"] = True
            if found.get("checked") is True:
                seen["checked"] = True
            elif seen["checked"] is None:
                seen["checked"] = False
        if found.get("token"):
            seen["token"] = True
    # A Turnstile page often shows no checkbox the frame's DOM can name (an invisible widget): its own response field is
    # then the widget, and the token in it is the accept. Said here so the row never claims there was nothing to read.
    pending = await turnstile_pending(page)
    if pending is not None:
        seen["widget"] = True
        if pending is False:
            seen["token"] = True
    return seen


def truth_sentence(clicks: int, truth: dict | None, step: str = "plain") -> str:
    """One plain sentence for the row: what the presses did to the box, and which press ran last.

    `clicked 3 times, checkbox still unchecked, no token` is the sentence for a page that ignores every press. A page that
    took one says so, and names the escalation that did it: `after focus on the box and the Space key`.
    """
    if not clicks:
        return ""
    plural = "" if clicks == 1 else "s"
    after = f", after {PRESS_LABELS.get(step, step)}" if step and step != "plain" else ""
    truth = truth or {}
    if truth.get("checked") or truth.get("token"):
        head = f"clicked {clicks} time{plural}, the box is ticked"
        if truth.get("token"):
            head += " and the token appeared"
        return head + after
    if truth.get("widget"):
        return f"clicked {clicks} time{plural}, checkbox still unchecked, no token" + after
    return f"clicked {clicks} time{plural}, no checkbox was left to read" + after


async def box_in_frame(page):
    """The tick box inside a challenge frame: `(frame, locator)`, or None when no frame holds one."""
    for frame in _child_frames(page)[:6]:
        for selector in ("input[type='checkbox']", "[role='checkbox']"):
            try:
                loc = frame.locator(selector).first
                if await loc.count() > 0 and await loc.is_visible():
                    return frame, loc
            except Exception:  # noqa: BLE001 - a frame mid-navigation has no DOM
                continue
    return None


async def hold_click(page, x: float, y: float, rng: random.Random) -> dict:
    """One press that stays down for 300-400 ms: a widget that ignores an instant down/up takes a held press."""
    await send_click(page, x, y, rng, hold=HOLD_S)
    return PRESS_LAST[0]


async def key_press_box(page, key: str, point: tuple[float, float]) -> bool:
    """Focus the tick box itself and send one real key to it. False when the page refused the focus.

    A person who clicks a box that does not react presses Space or Enter, and a Turnstile widget can be focused even when
    it ignores a click. The box is focused in its own frame, and a press on it is used only to give it the focus: the
    click itself may do nothing, and that is exactly the case this step is for.
    """
    focused = False
    found = await box_in_frame(page)
    if found:
        frame, loc = found
        try:
            await loc.focus(timeout=2000)
        except Exception:  # noqa: BLE001 - a box that cannot be focused is pressed instead
            pass
        try:
            focused = bool(
                await frame.evaluate(
                    "() => { const el = document.activeElement;"
                    " return !!el && (el.tagName === 'INPUT' || el.getAttribute('role') === 'checkbox'); }"
                )
            )
        except Exception:  # noqa: BLE001 - a frame that refuses a script is judged by the key it takes
            focused = False
        if not focused:
            # The press gives a real checkbox the focus, and the widget ignores it as a tick. Then the key goes down.
            try:
                await loc.click(timeout=2000)
            except Exception:  # noqa: BLE001 - a click that fails leaves the key to the page
                pass
    try:
        await page.keyboard.press(key)
        return True
    except Exception:  # noqa: BLE001 - a page that closed under the key is named by the caller's next read
        return False


async def frame_press(page) -> bool:
    """Click the tick box through its own frame element, at the element's own coordinates. False when none is found.

    The page-level press computes a point in the page's viewport and hopes the frame puts the box there. A locator inside
    the frame addresses the element itself, so a scaled, scrolled or offset frame still gets a press on its box.
    """
    found = await box_in_frame(page)
    if not found:
        return False
    _frame, loc = found
    try:
        await loc.click(timeout=3000)
        return True
    except Exception:  # noqa: BLE001 - a frame that refuses the click is reported as no press
        return False


VIEWPORT_ORIGIN_JS = """
() => {
  const chrome = Math.max(0, (window.outerWidth | 0) - (window.innerWidth | 0)) / 2;
  const top = Math.max(0, (window.outerHeight | 0) - (window.innerHeight | 0));
  return [Math.round(window.screenX + chrome), Math.round(window.screenY + top)];
}
"""


async def viewport_origin(page) -> tuple[float, float] | None:
    """Where the page's viewport starts on the screen, for a press the window system has to send.

    The mouse's coordinates are CSS pixels of the inner viewport, and `xdotool` speaks screen pixels of the whole
    desktop. The window's own position plus its border and chrome is the difference. None when the page will not say.
    """
    try:
        found = await page.evaluate(VIEWPORT_ORIGIN_JS)
        left, top = float(found[0]), float(found[1])
    except Exception:  # noqa: BLE001 - a page mid-navigation has no script
        return None
    return left, top


# Where the window system's pointer really is, read from the page itself: only real input sets `:hover`, so this is the
# one readback that proves an `xdotool` move arrived on the box. The deepest hovered element is the topmost one under the
# pointer, and a cross-origin challenge frame is only ever its `<iframe>` here.
# Raw, so the script's own `\.` reaches the page as it is written.
HOVER_CHAIN_JS = r"""
() => {
  const all = Array.from(document.querySelectorAll(':hover'));
  let deep = null;
  let depth = -1;
  for (const el of all) {
    let d = 0;
    for (let p = el; p; p = p.parentElement) d += 1;
    if (d > depth) { depth = d; deep = el; }
  }
  const name = (el) => {
    if (!el) return null;
    const role = el.getAttribute ? el.getAttribute('role') : null;
    return el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (role ? '[' + role + ']' : '');
  };
  if (!deep) return { chain: [], last: null, widget: false, rect: null };
  const r = deep.getBoundingClientRect();
  const tag = deep.tagName.toLowerCase();
  const src = tag === 'iframe' ? String(deep.getAttribute('src') || '') : '';
  const kind = String(deep.getAttribute('type') || '').toLowerCase();
  const role = String(deep.getAttribute('role') || '');
  const widget = (tag === 'input' && kind === 'checkbox') || role === 'checkbox'
    || /challenges\.cloudflare\.com|turnstile|hcaptcha/i.test(src)
    || /^cf-chl/.test(String(deep.id || ''));
  return {
    chain: all.slice(-6).map(name),
    last: name(deep),
    widget: widget,
    rect: { x: r.x, y: r.y, width: r.width, height: r.height },
  };
}
"""


# What the press really did, recorded by the page itself. A capture-phase listener in the top document and in the
# challenge frame keeps every mousedown, mouseup and click with its trust, its point, its target and its time. Two
# failures look the same in a row today — a point that misses the box and a challenge that refuses a real press — and
# this record tells them apart without a guess: a frame with no event means the coordinate is wrong, a frame with a
# trusted event means Cloudflare itself refused the press.
PRESS_EVENT_JS = r"""
() => {
  const w = window;
  if (w.__riftPressEvents) return w.__riftPressEvents.length;
  const out = [];
  w.__riftPressEvents = out;
  const name = (el) => {
    if (!el) return 'nothing';
    if (el.nodeType === 9) return 'document';
    if (el.nodeType === 3) return 'text';
    const tag = String(el.tagName || el.nodeName || '?').toLowerCase();
    const cls = el.getAttribute ? String(el.getAttribute('class') || '').trim() : '';
    const short = cls ? '.' + cls.split(/\s+/).slice(0, 2).join('.') : '';
    const id = el.id ? '#' + el.id : '';
    return tag + id + short;
  };
  const keep = (ev) => {
    if (out.length >= 40) out.shift();
    out.push({
      type: ev.type,
      trusted: !!ev.isTrusted,
      x: Math.round((ev.clientX || 0) * 10) / 10,
      y: Math.round((ev.clientY || 0) * 10) / 10,
      pageX: Math.round((ev.pageX || 0) * 10) / 10,
      pageY: Math.round((ev.pageY || 0) * 10) / 10,
      target: name(ev.target),
      at: Math.round(performance.now()),
    });
  };
  for (const type of ['mousedown', 'mouseup', 'click']) w.addEventListener(type, keep, true);
  return 0;
}
"""

# The visible text a challenge frame holds: the widget's own error is the shortest way to Cloudflare's reason.
WIDGET_TEXT_JS = """
() => {
  const body = document.body;
  if (!body) return '';
  return String(body.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 160);
}
"""


async def hover_chain(page) -> dict | None:
    """What the page says the pointer is over, from `:hover`: chain, deepest element and whether that is the challenge.

    Only a real input event sets `:hover`, so after an `xdotool` move this says where the window system's pointer really
    is. None when the page will not answer (a page mid-navigation has no script), which is a refusal and not a press.
    """
    try:
        found = await page.evaluate(HOVER_CHAIN_JS)
    except Exception:  # noqa: BLE001 - a page mid-navigation has no DOM
        return None
    return found if isinstance(found, dict) else None


async def xdotool(*args: str) -> bool:
    """Run one `xdotool` command. False when the tool is missing, killed or says no."""
    try:
        proc = await asyncio.create_subprocess_exec(
            "xdotool",
            *args,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
        )
        await asyncio.wait_for(proc.wait(), OS_PRESS_TIMEOUT_S)
    except Exception as e:  # noqa: BLE001 - a missing or hung tool leaves the press to the page
        log(f"xdotool did not run: {type(e).__name__}: {str(e).splitlines()[0][:80]}")
        return False
    if proc.returncode != 0:
        log(f"xdotool {' '.join(args)} failed (exit {proc.returncode})")
        return False
    return True


async def xdotool_read(*args: str) -> str:
    """Run one `xdotool` command and return its output. Empty when the tool is missing, killed or says no.

    The geometry readback needs the answer, not only the exit code: `getmouselocation --shell` and
    `getwindowgeometry --shell` are what say where the pointer and the window really are.
    """
    try:
        proc = await asyncio.create_subprocess_exec(
            "xdotool",
            *args,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        out, _ = await asyncio.wait_for(proc.communicate(), OS_PRESS_TIMEOUT_S)
    except Exception as e:  # noqa: BLE001 - a missing or hung tool leaves the press to the page
        log(f"xdotool did not run: {type(e).__name__}: {str(e).splitlines()[0][:80]}")
        return ""
    if proc.returncode != 0:
        return ""
    return out.decode("utf-8", errors="replace").strip()


def shell_pairs(text: str) -> dict:
    """`xdotool ... --shell` output as a dict: `X=12` becomes `{"X": "12"}`."""
    out: dict = {}
    for line in (text or "").splitlines():
        key, sep, value = line.partition("=")
        if sep and key.strip() and value.strip():
            out[key.strip()] = value.strip()
    return out


async def install_press_events(page) -> int:
    """Put the capture-phase listener in the page and every child frame, and say how many places took it.

    Called right before the pointer moves, not once at the start: a challenge frame that re-rendered after a refused
    press is a new document, and a listener from the old one records nothing.
    """
    placed = 0
    for place in [page] + _child_frames(page)[:8]:
        try:
            await place.evaluate(PRESS_EVENT_JS)
            # The record is emptied for this press: a stale event from the last attempt would read as this one's.
            await place.evaluate("() => { if (window.__riftPressEvents) window.__riftPressEvents.length = 0; }")
            placed += 1
        except Exception:  # noqa: BLE001 - a frame that refuses a script records nothing, and the row says so
            continue
    return placed


async def press_events(page) -> tuple[list[dict], list[dict]]:
    """The events the press produced: those in the top document, and those in the child frames.

    A point that is right for the page but outside the frame sends every event to the top document and none to the frame.
    That is the one readback that tells a wrong coordinate from a challenge that refuses a real press.
    """
    top: list[dict] = []
    frames: list[dict] = []
    for index, place in enumerate([page] + _child_frames(page)[:8]):
        try:
            found = await place.evaluate("() => window.__riftPressEvents || []")
        except Exception:  # noqa: BLE001 - a frame that went away with the press took its record with it
            continue
        if not isinstance(found, list):
            continue
        for item in found:
            if isinstance(item, dict):
                (top if index == 0 else frames).append(item)
    return top, frames


def event_summary(events: list[dict]) -> str:
    """`mousedown (trusted) at 402 x, 371 y on input.cb-lb` for the last events in one place."""
    parts = []
    for item in events[-4:]:
        trust = "trusted" if item.get("trusted") else "not trusted"
        parts.append(
            f"{item.get('type')} ({trust}) at {int(float(item.get('x') or 0))} x, "
            f"{int(float(item.get('y') or 0))} y on {item.get('target')}"
        )
    return ", ".join(parts)


def event_line(top: list[dict], frames: list[dict], aim: tuple[float, float]) -> str:
    """Which of the two failures this press was: the point missed the frame, or Cloudflare refused a real press.

    The frame's own record decides. An event in the challenge frame means the press arrived where the widget is, and
    anything else it does is Cloudflare's answer. No event in the frame, with an event in the page, means the coordinate
    is wrong, and the page's own point says by how much.
    """
    ax, ay = int(aim[0]), int(aim[1])
    if frames:
        return f"the press reached the challenge frame: {event_summary(frames)}, so the point is on the widget"
    if top:
        return (
            f"no event reached the challenge frame; the page saw {event_summary(top)} "
            f"for an aim of {ax} x, {ay} y, so the point is outside the frame"
        )
    return "neither the page nor the challenge frame saw an event, so the window system's press did not arrive"


async def press_geometry(page, sx: int, sy: int, aim: tuple[float, float], box: dict | None) -> dict:
    """Where the pointer, the window and the page really are, in one record.

    `xdotool` speaks screen pixels of the whole desktop; the page speaks CSS pixels of its own viewport. A window that is
    not at the Xvfb origin, a viewport that is not the whole window, or a scaled screen moves every press by a fixed
    amount, and these numbers show it in one line instead of another guess.
    """
    at = shell_pairs(await xdotool_read("getmouselocation", "--shell"))
    window_id = at.get("WINDOW", "")
    win = shell_pairs(await xdotool_read("getwindowgeometry", "--shell", window_id)) if window_id else {}
    try:
        screen_x, screen_y, chrome, dpr, width, height = await page.evaluate(
            "() => [window.screenX | 0, window.screenY | 0, (window.outerHeight | 0) - (window.innerHeight | 0),"
            " window.devicePixelRatio || 1, window.innerWidth | 0, window.innerHeight | 0]"
        )
        page_facts = {
            "screen": [int(screen_x), int(screen_y)],
            "chrome": int(chrome),
            "dpr": float(dpr or 1),
            "viewport": [int(width), int(height)],
        }
    except Exception:  # noqa: BLE001 - a page mid-navigation reports no window
        page_facts = {"screen": [0, 0], "chrome": 0, "dpr": 1.0, "viewport": [0, 0]}
    return {
        "xdotool": at,
        "window": win,
        "page": page_facts,
        "aim": [round(aim[0], 1), round(aim[1], 1)],
        "box": box or {},
        "sent": [sx, sy],
    }


def geometry_line(geometry: dict) -> str:
    """The window and page geometry of the press, as one row sentence."""
    geometry = geometry or {}
    at = geometry.get("xdotool") or {}
    win = geometry.get("window") or {}
    facts = geometry.get("page") or {}
    aim = geometry.get("aim") or [0, 0]
    sent = geometry.get("sent") or [0, 0]
    box = geometry.get("box") or {}
    screen = facts.get("screen") or [0, 0]
    viewport = facts.get("viewport") or [0, 0]
    bits = [
        f"xdotool put the pointer at {at.get('X', '?')} x, {at.get('Y', '?')} y in window "
        f"{at.get('WINDOW', '?')} at {win.get('X', '?')} x, {win.get('Y', '?')}, "
        f"{win.get('WIDTH', '?')} x {win.get('HEIGHT', '?')}",
        f"the page says screen {screen[0]} x, {screen[1]} y, chrome {facts.get('chrome', '?')}, "
        f"device pixel ratio {float(facts.get('dpr') or 1):g}, viewport {viewport[0]}x{viewport[1]}",
        f"the aim was {int(aim[0])} x, {int(aim[1])} y, sent as {int(sent[0])} x, {int(sent[1])} y",
    ]
    if box:
        frame = box.get("rect") or {}
        local = box.get("local") or {}
        bits.append(
            f"the box is {int(float(local.get('x') or 0))} x, {int(float(local.get('y') or 0))} y inside a frame at "
            f"{int(float(frame.get('x') or 0))} x, {int(float(frame.get('y') or 0))} y, "
            f"{int(float(frame.get('width') or 0))} x {int(float(frame.get('height') or 0))}"
        )
    else:
        bits.append("the box was not read inside a challenge frame, so the aim came from the page")
    return "; ".join(bits)


async def frame_checkbox_point(page) -> dict | None:
    """The tick box in page CSS pixels, from the challenge frame's own geometry, read now.

    A point on a challenge is the frame's place on the page plus the box's place inside the frame, and both change when
    the widget moves, scrolls or re-renders. It is read again immediately before every window-system press for that
    reason: a point measured at the start of the attempt can be a press on page chrome by the time it is sent.
    """
    for frame in _child_frames(page)[:6]:
        if not await frame_is_widget(frame):
            continue
        rect = await frame_rect(frame)
        if rect is None:
            continue
        for selector in ("input[type='checkbox']", "[role='checkbox']"):
            local = await frame_box(frame, selector)
            if not local or float(local.get("w") or 0) < 2 or float(local.get("h") or 0) < 2:
                continue
            x, y = map_frame_point(
                rect, rect["inner"], (float(local["x"]) + float(local["w"]) / 2, float(local["y"]) + float(local["h"]) / 2)
            )
            return {"x": x, "y": y, "local": local, "rect": rect, "how": f"{selector} inside the challenge frame"}
    return None


async def os_press(page, x: float, y: float, rng: random.Random) -> tuple[bool, str]:
    """Press the box with real X input through `xdotool`, and prove the pointer arrived before it presses.

    A page-level press is a synthetic event, and a widget that does not trust the page can ignore it. A press from the
    window system arrives as an ordinary mouse event before the page's own script sees it, which is the one thing left to
    try. It needs a display (the image runs headed under Xvfb) and the `xdotool` binary.

    Returns `(pressed, note)`: `note` is empty when the press ran, and otherwise the plain reason it did not, for the row.
    The aim is read again from the frame's own geometry, then the pointer is moved in two steps and the page's own hover
    chain is read: when the deepest hovered element is not the challenge, the window origin is corrected once from what
    the hover proved and the pointer is placed again. Nothing goes down until the page names the challenge under it.

    Everything that can tell a wrong coordinate from a refused challenge is kept in `OS_EVIDENCE` for the row: the hovered
    chain, the pointer and window geometry, and the events the press really made in the page and in the frame.
    """
    if not os.environ.get("DISPLAY"):
        return False, "the operating-system press was skipped: the run has no display (DISPLAY is not set)"
    if not shutil.which("xdotool"):
        return False, "the operating-system press was skipped: xdotool is not installed in this image"
    # The box is measured inside the challenge frame again, right now: a frame that moved or re-rendered since the box was
    # first found has a different place on the page, and an old point is a press on page chrome.
    box = await frame_checkbox_point(page)
    if box is not None:
        x, y = box["x"], box["y"]
    origin = await viewport_origin(page)
    if origin is None:
        return False, "the operating-system press was skipped: the page would not say where its window is"
    # The listeners go in before the pointer moves, so every event this press makes is on the record.
    placed = await install_press_events(page)
    seen_nav = (CHALLENGE_STATUS.get(id(page)) or {}).get("navigated") or 0
    OS_EVIDENCE[0] = {
        "aim": [round(x, 1), round(y, 1)],
        "places": placed,
        "navBefore": int(seen_nav),
        "shift": [round(OS_ORIGIN_SHIFT[0], 1), round(OS_ORIGIN_SHIFT[1], 1)],
    }
    sx = int(round(origin[0] + OS_ORIGIN_SHIFT[0] + x))
    sy = int(round(origin[1] + OS_ORIGIN_SHIFT[1] + y))
    # Two steps, the way a hand moves: a hop along the way, a short rest, then the point itself. One jump from the last
    # place is a teleport, and a widget that watches the movement sees a pointer it did not expect.
    here = shell_pairs(await xdotool_read("getmouselocation", "--shell"))
    try:
        from_x, from_y = int(here.get("X") or sx), int(here.get("Y") or sy)
    except ValueError:
        from_x, from_y = sx, sy
    hop = (int(round(from_x + (sx - from_x) * 0.65)), int(round(from_y + (sy - from_y) * 0.65)))
    if hop != (sx, sy) and not await xdotool("mousemove", str(hop[0]), str(hop[1])):
        return False, "the operating-system press was skipped: xdotool could not move the pointer"
    await asyncio.sleep(rng.uniform(0.03, 0.08))
    if not await xdotool("mousemove", str(sx), str(sy)):
        return False, "the operating-system press was skipped: xdotool could not move the pointer"
    # The pointer needs a moment to settle before the page's hover state is read.
    await asyncio.sleep(rng.uniform(0.06, 0.14))
    hover = None
    correction = ""
    for attempt in range(2):
        hover = await hover_chain(page)
        if hover is None:
            return False, "the operating-system press was skipped: the page would not say what the pointer is over"
        if hover.get("widget"):
            break
        rect = hover.get("rect") or {}
        # The window position can be off by a fixed amount. The hovered element's own box says by how much in each
        # direction, so the correction is applied once, kept for the run, and the pointer is placed again to prove it.
        if attempt or OS_SHIFT_TRIED[0] or not isinstance(rect, dict) or float(rect.get("width") or 0) <= 0:
            break
        left, top = float(rect.get("x") or 0.0), float(rect.get("y") or 0.0)
        right, bottom = left + float(rect.get("width") or 0.0), top + float(rect.get("height") or 0.0)
        dx = x - min(max(x, left), right)
        dy = y - min(max(y, top), bottom)
        if abs(dx) < 1 and abs(dy) < 1:
            break
        OS_ORIGIN_SHIFT[0] += dx
        OS_ORIGIN_SHIFT[1] += dy
        OS_SHIFT_TRIED[0] = True
        correction = f"; the window origin was corrected by {int(dx)} x, {int(dy)} y for every later press"
        sx = int(round(origin[0] + OS_ORIGIN_SHIFT[0] + x))
        sy = int(round(origin[1] + OS_ORIGIN_SHIFT[1] + y))
        if not await xdotool("mousemove", str(sx), str(sy)):
            break
        await asyncio.sleep(rng.uniform(0.06, 0.14))
    chain = " > ".join(str(name) for name in ((hover or {}).get("chain") or []) if name) or "nothing"
    OS_EVIDENCE[0]["hover"] = chain
    OS_EVIDENCE[0]["pointer"] = [sx, sy]
    OS_EVIDENCE[0]["geometry"] = await press_geometry(page, sx, sy, (x, y), box)
    if not (hover or {}).get("widget"):
        landed = str((hover or {}).get("last") or "nothing")
        note = f"the window system's pointer landed on {landed}, not the box, so no press was sent{correction}"
        OS_EVIDENCE[0]["why"] = note
        log(note)
        return False, note
    # The page itself names the challenge under the pointer, so the press is the window system's own: down, hold, up.
    if not await xdotool("mousedown", "1"):
        return False, "the operating-system press was skipped: xdotool could not press the button"
    await asyncio.sleep(rng.uniform(*OS_PRESS_HOLD_S))
    if not await xdotool("mouseup", "1"):
        return False, "the operating-system button was left down: xdotool could not release it"
    OS_EVIDENCE[0]["why"] = ""
    log(
        f"pressed {sx} x, {sy} y from the window system through xdotool; the page says the pointer is on {chain}"
        f"{correction}"
    )
    return True, ""


def watch_challenge_status(page) -> None:
    """Record the last answer the challenge frame's own requests got, once per page.

    An answer from `challenges.cloudflare.com` says whether Cloudflare accepted the visitor at all, which no click readback
    can show. The listener never blocks the run, and asking twice for one page adds nothing.
    """
    key = id(page)
    if key in CHALLENGE_STATUS:
        return
    CHALLENGE_STATUS[key] = {"status": 0, "url": "", "ray": "", "navigated": 0}

    def on_response(response) -> None:
        entry = CHALLENGE_STATUS.get(key)
        if entry is None:
            return
        try:
            url = str(getattr(response, "url", "") or "")
            if not any(mark in url for mark in CHALLENGE_STATUS_MARKS):
                return
            entry["status"] = int(getattr(response, "status", 0) or 0)
            entry["url"] = mask_url(url)[:120]
            # `cf-ray` names this request in Cloudflare's own records: it is the one thing the owner can quote when the
            # answer itself has to be checked from their side.
            try:
                headers = dict(getattr(response, "headers", {}) or {})
            except Exception:  # noqa: BLE001 - a response already gone has no headers
                headers = {}
            ray = str(headers.get("cf-ray") or headers.get("CF-RAY") or "")
            if ray:
                entry["ray"] = ray[:40]
        except Exception:  # noqa: BLE001 - a response that is gone has no url
            return

    def on_navigation(frame) -> None:
        entry = CHALLENGE_STATUS.get(key)
        if entry is None:
            return
        try:
            if frame == page.main_frame:
                entry["navigated"] = int(entry.get("navigated") or 0) + 1
        except Exception:  # noqa: BLE001 - a frame of a page that went away names nothing
            return

    try:
        page.on("response", on_response)
        page.on("framenavigated", on_navigation)
    except Exception:  # noqa: BLE001 - a page that is already closed cannot be watched
        CHALLENGE_STATUS.pop(key, None)


def challenge_status_line(page) -> str:
    """The challenge frame's last answer as a row sentence, or that it was not read."""
    entry = CHALLENGE_STATUS.get(id(page)) or {}
    if not entry.get("status"):
        return "the challenge frame's own requests were not read"
    return f"the challenge frame's own request last answered HTTP {entry['status']}"


async def has_clearance(page) -> bool:
    """Is a non-empty `cf_clearance` cookie in this browser's cookie jar? A cleared challenge always leaves one."""
    try:
        cookies = await page.context.cookies()
    except Exception:  # noqa: BLE001 - a closed context has no cookies to read
        return False
    return any(str(c.get("name")) == "cf_clearance" and str(c.get("value") or "") for c in cookies or [])


async def widget_error_text(page) -> str:
    """The visible text a challenge frame holds: the widget's own error, when it shows one.

    A widget that refuses a trusted press usually says why in its own frame ("Verification failed", "Please try again").
    That text is Cloudflare's reason in Cloudflare's words, which is worth more in the row than another guess.
    """
    seen: list[str] = []
    for place in _child_frames(page)[:8]:
        try:
            if not await frame_is_widget(place):
                continue
            text = str(await place.evaluate(WIDGET_TEXT_JS) or "").strip()
        except Exception:  # noqa: BLE001 - a frame that refuses a script says nothing
            continue
        if text and text not in seen:
            seen.append(text)
    return " / ".join(seen)[:200]


async def cloudflare_line(page) -> str:
    """What Cloudflare itself said about the press: the ray, whether the page reloaded, and the widget's own text.

    A trusted event in the challenge frame and a box still unchecked is Cloudflare's answer and not a coordinate problem.
    These three facts are what turn that answer into a next step instead of another press.
    """
    entry = CHALLENGE_STATUS.get(id(page)) or {}
    before = int((OS_EVIDENCE[0] or {}).get("navBefore") or 0)
    after = int(entry.get("navigated") or 0)
    bits = [f"cf-ray {entry['ray']}" if entry.get("ray") else "no cf-ray was read"]
    bits.append("the page reloaded under the press" if after > before else "the page did not reload")
    text = await widget_error_text(page)
    bits.append(f'the widget says "{text}"' if text else "the widget shows no text of its own")
    return "; ".join(bits)


async def press_evidence(page, truth: dict | None) -> str:
    """The facts a window-system press is judged by, as one row sentence.

    A press that did nothing leaves the real question open: did the press reach the widget, or did Cloudflare refuse it?
    The events in the frame answer that first, and the geometry says why a point missed. Then come what the box says,
    whether a clearance cookie exists, what the challenge frame was answered, and what Cloudflare itself said. They are
    named together, so the next step is a decision and not another guess.
    """
    evidence = OS_EVIDENCE[0] or {}
    truth = truth or {}
    checked = truth.get("checked")
    box = "ticked" if checked is True else "unchecked" if checked is False else "not readable"
    aim = evidence.get("aim") or [0.0, 0.0]
    top, frames = await press_events(page)
    bits = [f"the pointer's hover chain was {evidence.get('hover') or 'not read'}"]
    if evidence.get("why"):
        # No press was sent, so the frame's silence proves nothing: the row says that instead of blaming the challenge.
        bits.append("no press was sent, so a silent frame is not evidence")
    else:
        bits.append(event_line(top, frames, (float(aim[0] or 0), float(aim[1] or 0))))
    bits.append(geometry_line(evidence.get("geometry") or {}))
    bits.append(f"the box is {box}")
    bits.append("the token is there" if truth.get("token") else "no token")
    bits.append("cf_clearance is in the cookies" if await has_clearance(page) else "no cf_clearance cookie")
    bits.append(challenge_status_line(page))
    if not evidence.get("why"):
        bits.append(await cloudflare_line(page))
    return "; ".join(bits)


async def click_onto(page, rng: random.Random, target: tuple[float, float], budget_s: float, step: str = "plain") -> str:
    """Move the pointer onto `target` along a curved path, then click at the end of that path.

    The click only ever goes down at the end of the path, with the pointer on the measured centre: never mid-path, and
    never on a spot the path did not reach. The move is capped by `budget_s` (a couple of seconds): when the cap is
    reached the pointer goes straight onto the box and the click still goes down, so a slow path cannot swallow a click.
    Returns what the page reports under the pointer, for the row.
    """
    if not page_alive(page):
        raise PageClosed(page_gone_reason())
    start = await pointer_report(page)
    if start is None:
        width, height = await _viewport(page)
        start = (width / 2, height / 2)
    end = time.monotonic() + max(0.4, budget_s)
    points = curved_path(start, target, rng)
    for index, (px, py) in enumerate(points):
        if end - time.monotonic() <= 0:
            break
        try:
            await asyncio.wait_for(pointer_move(page, px, py, rng, steps=1), MOVEMENT_GUARD_S)
        except PageClosed:
            raise
        except Exception:  # noqa: BLE001 - a move that fails leaves the path; the click still goes down
            break
        # The working script's own pace: 15-40 ms a point, slower near both ends, never past the cap.
        await asyncio.sleep(min(path_step_delay(index, len(points), rng), max(0.0, end - time.monotonic())))
    # 1-3 jitters of a pixel or so on the box: a hand does not stop dead on a point.
    for _ in range(1 + rng.randint(0, 2)):
        try:
            await asyncio.wait_for(
                pointer_move(
                    page,
                    target[0] + (rng.random() - 0.5) * 2,
                    target[1] + (rng.random() - 0.5) * 2,
                    rng,
                    steps=1,
                ),
                MOVEMENT_GUARD_S,
            )
        except PageClosed:
            raise
        except Exception:  # noqa: BLE001 - a page mid-navigation keeps the click below
            break
        await asyncio.sleep(min(rng.uniform(0.03, 0.09), max(0.0, end - time.monotonic()) + 0.05))
    x, y = target
    if not page_alive(page):
        raise PageClosed(page_gone_reason())
    try:
        await asyncio.wait_for(pointer_move(page, x, y, rng, steps=2), MOVEMENT_GUARD_S)
    except PageClosed:
        raise
    except Exception:  # noqa: BLE001 - the last hop failed: the click below names the page if it is gone
        log("the last pointer move onto the box did not reach the page")
    # The working script's pause on the box before it presses: 400-1200 ms. The cap still wins, so a slow path cannot
    # swallow the press.
    await asyncio.sleep(min(rng.uniform(*PRESS_ARRIVE_S), max(0.0, end - time.monotonic()) + 0.4))
    landed = await pointer_target(page, x, y)
    # Where the page says the pointer is, at the instant of the click: the proof that the move arrived where the aim
    # point was, taken before the click can navigate the page away.
    pointer, pointer_from = await pointer_anywhere(page)
    drift = round(((pointer[0] - x) ** 2 + (pointer[1] - y) ** 2) ** 0.5, 1) if pointer else None
    CLICK_EVIDENCE[0] = {
        "aim": (x, y),
        "pointer": pointer,
        "pointerFrom": pointer_from,
        "under": landed,
        "drift": drift,
    }
    if drift is not None and drift > 6:
        log(
            f"the pointer reported itself at {int(pointer[0])} x, {int(pointer[1])} y after the move onto "
            f"{int(x)} x, {int(y)} y; the click still goes down on the aim point"
        )
    if step == "frame":
        if await frame_press(page):
            log(f"pressed the tick box through its own frame; under the pointer: {landed}")
        else:
            await send_click(page, x, y, rng)
            log(f"no box was found in a frame, so clicked ({int(x)}, {int(y)}); under the pointer: {landed}")
    elif step == "off-centre":
        await send_click(page, x, y, rng)
        log(f"pressed 2 to 3 px off the box centre at ({int(x)}, {int(y)}); under the pointer: {landed}")
    elif step in ("space", "enter"):
        key = "Space" if step == "space" else "Enter"
        await key_press_box(page, key, (x, y))
        log(f"focused the tick box and pressed {key}; under the pointer: {landed}")
    elif step == "hold":
        timings = await hold_click(page, x, y, rng)
        log(
            f"pressed ({int(x)}, {int(y)}) and held it down for {int(timings.get('down', 0) * 1000)} ms; "
            f"under the pointer: {landed}"
        )
    elif step == "os":
        pressed, note = await os_press(page, x, y, rng)
        OS_PRESS_NOTE[0] = note
        if pressed:
            log(f"pressed the tick box from the window system through xdotool; under the pointer: {landed}")
        else:
            # No display, no `xdotool` or a refused move: the press still happens with the hand that is left, and the row
            # says why it was not the window system's, so a skipped step is never hidden again.
            await send_click(page, x, y, rng)
            log(
                f"no operating-system press was possible ({note}), so clicked ({int(x)}, {int(y)}); "
                f"under the pointer: {landed}"
            )
    else:
        await send_click(page, x, y, rng)
        timings = PRESS_LAST[0]
        log(
            f"pressed ({int(x)}, {int(y)}) after a rest and held it {int(timings.get('down', 0) * 1000)} ms; "
            f"under the pointer: {landed}"
        )
    return landed

def off_centre_point(target: tuple[float, float], rect: dict | None, rng: random.Random) -> tuple[float, float]:
    """The same box, pressed 2 to 3 px off its centre and still inside it.

    A widget can ignore a press exactly at its middle (an overlay or a dead spot in its artwork); a person who sees
    nothing happen tries a little to one side. The offset is clamped to the measured box, so the press never lands on
    page chrome, and the caller keeps the aim picture showing the point the press really used.
    """
    x, y = target
    dx = rng.choice((-3.0, -2.0, 2.0, 3.0))
    dy = rng.choice((-2.0, -1.5, 1.5, 2.0))
    if isinstance(rect, dict):
        width = float(rect.get("width") or rect.get("w") or 0.0)
        height = float(rect.get("height") or rect.get("h") or 0.0)
        if width >= 8 and height >= 8:
            left, top = float(rect.get("x") or 0.0) + 2.0, float(rect.get("y") or 0.0) + 2.0
            right, bottom = left + width - 4.0, top + height - 4.0
            x = min(max(x + dx, left), right)
            y = min(max(y + dy, top), bottom)
    return x, y


async def tick_present(page) -> bool:
    """The tick box (or the frame it sits in) is still on the page.

    Cheap on purpose: four locators and, only when the page really has child frames, the frame scan. The page text is never
    read here: every second spent between clicks is a click the owner's budget loses.
    """
    for selector in ("input[type='checkbox']", "[role='checkbox']", TURNSTILE_FRAME, "[id^='cf-chl-widget-']"):
        try:
            loc = page.locator(selector)
            if await loc.count() > 0 and await loc.first.is_visible():
                return True
        except Exception:  # noqa: BLE001 - a page mid-navigation has no DOM
            continue
    return await frame_widget_point(page) is not None


TURNSTILE_PENDING_JS = """
() => {
  const f = document.querySelector("input[name='cf-turnstile-response'], textarea[name='cf-turnstile-response']");
  if (!f) return null;
  return String(f.value || '').length > 8;
}
"""


async def turnstile_pending(page) -> bool | None:
    """Is a Turnstile widget still waiting? True (up), False (it took the visitor), None (this page has no widget).

    A Turnstile page keeps its widget mounted after its loader stops, and the widget's checkbox lives in a cross-origin
    frame the DOM selectors cannot see. The response field the page itself holds is the truth: an empty one means the
    visitor was not accepted yet, a filled one means the token arrived. Without the field the page is judged the old way,
    so a host page's own challenge still clears by its title and its tick box.
    """
    found_field = False
    taken = False
    for place in [page] + _child_frames(page)[:6]:
        try:
            value = await place.evaluate(TURNSTILE_PENDING_JS)
        except Exception:  # noqa: BLE001 - a frame that refuses a script is skipped
            continue
        if value is None:
            continue
        found_field = True
        if value is True:
            taken = True
    if found_field:
        return not taken
    return None


async def challenge_gone(page) -> bool:
    """The cheap check used between clicks: the title, the widget and the challenge stage are gone.

    `challenge_present` reads the page text too, which costs seconds on a heavy page: a watch loop that uses it eats a
    whole click budget before the next round. The title, the tick box and the stage are enough after a click has landed.
    """
    try:
        title = (await page.title()).lower()
    except Exception:  # noqa: BLE001 - a closed page has no title
        return True
    if any(mark in title for mark in CHALLENGE_TITLE_MARKS):
        return False
    if await tick_present(page):
        return False
    # A Turnstile page that never shows a visible box (the redirect page) is still a challenge until its token arrives.
    pending = await turnstile_pending(page)
    if pending:
        return False
    try:
        if await page.locator("#challenge-stage, #cf-challenge-running").count() > 0:
            return False
    except Exception:  # noqa: BLE001
        pass
    return True


async def reload_page(page) -> bool:
    """Load the page again so a widget that ignores presses starts its challenge afresh. False when it cannot.

    The page object stays the same, so the admin's live frame and the rest of the run carry on: only the document is new.
    """
    if not page_alive(page):
        raise PageClosed(page_gone_reason())
    try:
        await page.reload(wait_until="domcontentloaded", timeout=30_000)
        log(f"page reloaded: {mask_url(page.url)}")
        return True
    except Exception as e:  # noqa: BLE001 - a reload that fails is a reason, not a crash
        if await closed_just_after(page):
            raise PageClosed(page_gone_reason()) from e
        log(f"the reload failed: {type(e).__name__}: {str(e).splitlines()[0][:140]}")
        return False


async def blocked_answer(page, response) -> str:
    """A name for the block a page answered with, or '' when it did not block it.

    A 403, a `cf-mitigated: challenge` header or a Cloudflare challenge page means one thing on every page — the source
    URL, a host link page, a video host page — and it is the same handler that clears it: `solve_challenge`, with its
    measured box, its 5 s cadence and its retries. Checking the answer first means a block is never left to fail later as
    an empty extraction.
    """
    status = 0
    headers: dict[str, str] = {}
    try:
        status = int(getattr(response, "status", 0) or 0) if response is not None else 0
        headers = {str(k).lower(): str(v) for k, v in ((response.headers or {}) if response is not None else {}).items()}
    except Exception:  # noqa: BLE001 - a navigation with no response object
        pass
    if "challenge" in headers.get("cf-mitigated", "").lower():
        return "cf-mitigated: challenge"
    if status in (403, 503):
        return f"HTTP {status}"
    try:
        if await challenge_present(page):
            return "a cloudflare challenge page"
    except Exception:  # noqa: BLE001 - a page mid-navigation has no DOM
        pass
    return ""



async def watch_between_clicks(page, rng: random.Random, seconds: float) -> bool:
    """The wait between two clicks: the hand drifts about, the page is checked, and the spinner may be read as text.

    Bounded by `seconds`, which is never longer than the time to the next attempt, so nothing here can delay or skip a
    click. The spinner reading is text for the row only: it is skipped when the wait has no room for it, and it never
    decides whether a click goes down. True as soon as the challenge is gone.
    """
    end = time.monotonic() + max(0.0, seconds)
    motion_due = True
    while time.monotonic() < end:
        if await challenge_gone(page):
            return True
        if motion_due and end - time.monotonic() >= CLICK_MOTION_ROOM_S:
            motion_due = False
            try:
                await asyncio.wait_for(spinner_motion(page), CLICK_MOTION_GUARD_S)
            except Exception:  # noqa: BLE001 - the reading is text only: a failed sample never stops a click
                pass
            continue
        try:
            await asyncio.wait_for(drift(page, rng), MOVEMENT_GUARD_S)
        except Exception:  # noqa: BLE001 - the next pass checks the page again
            pass
        await asyncio.sleep(min(rng.uniform(0.25, 0.6), max(0.0, end - time.monotonic())))
    return await challenge_gone(page)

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


async def solve_challenge(
    page, rng: random.Random, deadline: float, click_ms: float | None = None
) -> tuple[str, str, str, float]:
    """Let the challenge run, then click the tick box when the page really shows one.

    Returns (state, last reason, how it ended, how many seconds it took). `how` is one of `none` (no challenge page),
    `itself` (the challenge cleared without a click), `click` (it cleared after a click) or `unsolved`. The admin test
    page shows that sentence, so a person can tell what happened without reading the container log.

    Two Cloudflare pages look alike and are not the same: a managed challenge with a tick box, and an interstitial that
    shows only a spinner and resolves itself. The page is classified first and the case is logged in plain words. The
    self-resolving case is never clicked blind: the page is watched (and photographed every few seconds) until a widget
    really appears or the budget ends. `click_ms` caps the click path only; `None` means the whole `deadline`, which is
    what a host page gets. A self-resolving interstitial may always use the whole deadline.
    """
    started = time.monotonic()
    state = "none"
    clicked = False
    reason = ""
    kind = "self"
    note = ""
    # What the humanizer really did: the row says how many clicks and rounds it took.
    clicks = 0
    rounds = 0
    # The owner's saved click, and when it may run. A host page has it go first (he already proved where the box is); a
    # source call names `calibrationAfter` instead, because there the automatic humanizer gets its own attempt first.
    saved_point = JOB.get("calibration") or {}
    calibration_after = bool(JOB.get("calibrationAfter"))
    saved_applied = False
    # A live calibration session: the admin watches this page and may click it himself. His click is checked between
    # every step, and the browser keeps working meanwhile, because the page can grow a tick box at any moment.
    live = JOB.get("calibrate") == "challenge"
    # Who pressed the box last, in a live session: the note must name the click that really ended the page, not his.
    last_click = ""
    late_box = False
    # The click cadence: one attempt every CLICK_INTERVAL_S, each one a curved move that ends on the box.
    next_click_at = 0.0
    # The last spot the pointer really pressed, in page pixels: the target when a box cannot be measured.
    last_point: tuple[float, float] | None = None
    # When a tick box was first measurable, and what the last attempt did: both are row text.
    box_seen_at = 0.0
    spot_note = ""
    # How long one click budget lasts, and how long the whole loop may run. The second is a setting (`WEB_DL_CHALLENGE_OUTER_MS`
    # on the Node side, unless the job names one), so retries and reloads have room and never end after a single budget.
    round_s = max(5.0, (click_ms or CHALLENGE_CLICK_MS_DEFAULT) / 1000.0)
    try:
        outer_ms = int(
            JOB.get("challengeOuterMs") or os.environ.get("WEB_DL_CHALLENGE_OUTER_MS") or CHALLENGE_OUTER_MS_DEFAULT
        )
    except (TypeError, ValueError):
        outer_ms = CHALLENGE_OUTER_MS_DEFAULT
    outer_end = started + max(round_s, outer_ms / 1000.0)
    # A page with a tick box may run to the outer limit. A spinner-only page is never extended: there is nothing to press
    # on it, so its own wait is all it gets.
    loop_end = max(deadline, outer_end)
    if click_ms is None:
        click_end = deadline
    else:
        click_end = min(deadline, started + round_s)
    # Budgets that ended unchecked, and pages reloaded to restart the challenge: both are row text.
    failed_rounds = 0
    reloads = 0
    retried = False
    # The last attempt's own record: aim point, pointer position, what was under it, and its picture.
    aim: dict | None = None
    # What the presses really did: the box's own checked state and Turnstile's token, read after every press. The sentence
    # travels with the row, and the next attempt escalates only when this one left the box unchecked.
    press = ""
    truth: dict | None = None
    press_step = ""
    escalation = 0
    # How many presses of the current step left the box unchecked: the winning press is repeated before it changes.
    step_presses = 0
    # The window-system press: why it did not run, and what a refused one leaves to judge it by. Both are row text, and
    # both belong to this page only.
    OS_PRESS_NOTE[0] = ""
    OS_EVIDENCE[0] = {}
    evidence_note = ""
    # A live session only: the last real press the page saw, and one sentence for the row. A click through VNC is a real
    # click in the browser, so it is recorded by the same listener the window-system press uses.
    human_note = ""
    human_point: dict | None = None

    def seconds() -> float:
        return round(time.monotonic() - started, 1)

    async def saved_spot() -> tuple[float, float] | None:
        """The host's saved point for this page, in page pixels: the target when no box can be measured.

        A saved point is a fraction of the frame, the way it was recorded, so it is turned into pixels with the page's own
        viewport size: the same units the mouse moves in.
        """
        if saved_point.get("purpose") != "challenge":
            return None
        try:
            x = float(saved_point.get("x"))
            y = float(saved_point.get("y"))
        except (TypeError, ValueError):
            return None
        if not (0.0 <= x <= 1.0 and 0.0 <= y <= 1.0):
            return None
        width, height = await _viewport(page)
        return x * width, y * height

    async def human_press() -> tuple[str, dict | None]:
        """The last real press the page saw, and the spot it landed on, as a fraction of the page (see `press_spot`)."""
        return await press_spot(page)

    def aim_line(record: dict) -> str:
        """One line for the last attempt: where the click aimed, where the pointer really was, and what was under it."""
        pointer = record.get("pointer")
        seen = f" (read in {record.get('pointerFrom')})" if record.get("pointerFrom") == "a frame" else ""
        at = f"pointer at {int(pointer[0])} x, {int(pointer[1])} y{seen}" if pointer else "pointer not reported"
        return (
            f"aim {int(record['x'])} x, {int(record['y'])} y · {at} · under it {record.get('under') or 'unknown'}"
            + (f" · picture {record['file']}" if record.get("file") else "")
        )

    def click_line(how: str) -> str:
        """The row's own sentence: how many clicks the browser sent, on what interval, and how the attempt ended.

        A run that never clicked says why here, so the row alone explains it: no box and no saved spot, or the click
        budget ran out with the page still up. The spinner is text only: it is never a reason to delay a click.
        """
        if clicks:
            plural = "" if clicks == 1 else "s"
            # The read-back first: `clicked 3 times, checkbox still unchecked, no token` is the fact the owner asked for,
            # and the escalation it names is what the next press changes.
            bits = [press or f"{clicks} click{plural}, the box was not read back"]
            bits.append(f"on a jittered {CLICK_INTERVAL_S:g} s interval, after a curved move onto the box")
        elif how != "none" and state == "solved":
            bits = ["no click was needed by the browser"]
        else:
            bits = ["no click was placed"]
        if spot_note:
            bits.append(spot_note)
        if box_seen_at:
            bits.append(f"box in view from {round(box_seen_at - started, 1)} s")
        if reloads:
            bits.append(f"the page was reloaded {reloads} time(s) to start the challenge again")
        elif retried:
            bits.append("a click budget ended unchecked and the box was pressed again")
        if aim:
            bits.append(aim_line(aim))
        if press_step == "os":
            # A window-system press always names itself in the row: the reason it did not run, or the proof of where the
            # pointer landed, what the frame saw and what Cloudflare answered. A skipped step is never hidden again.
            if OS_PRESS_NOTE[0]:
                bits.append(OS_PRESS_NOTE[0])
            if evidence_note:
                bits.append(evidence_note)
        if human_note:
            # A live session: whether a real press reached the challenge frame. A VNC click shows up here.
            bits.append(human_note)
        # The launch facts a page can see, so a refused press is judged with them rather than another guess.
        if BROWSER_IDENTITY[0] != "unknown":
            bits.append(BROWSER_IDENTITY[0])
        if how == "unsolved":
            if not clicks:
                bits.append("the click budget ended with no tick box found")
            elif reloads or retried:
                bits.append("the outer limit ended with the box still unchecked")
            else:
                bits.append("the click budget ended with the page still up")
        elif how not in ("none", "progress"):
            bits.append(f"challenge cleared after {seconds()} s")
        return " · ".join(bits)

    def finish(how: str) -> tuple[str, str, str, float]:
        nonlocal reason, press
        # A live session that ended on the browser's own click must not read as if the admin clicked: the page moved on
        # under him, and that is what the note has to say.
        if live and last_click == "browser" and state == "solved":
            reason = (
                "the browser clicked the tick box itself: it appeared late on the spinner page"
                if late_box
                else "the browser clicked the tick box itself"
            )
            emit({"type": "calibrate", "phase": "browser", "url": page.url, "purpose": "challenge"})
        # The press sentence is read back the moment the press lands: a box that clears a moment later still reads as
        # unchecked, and a box whose token arrives after the read reads as "no token". The final line says what the run
        # itself proved, so a cleared page never ends on "still unchecked".
        if state == "solved" and clicks:
            plural = "" if clicks == 1 else "s"
            label = f", after {PRESS_LABELS.get(press_step, press_step)}" if press_step and press_step != "plain" else ""
            if (truth or {}).get("checked") or (truth or {}).get("token"):
                press = (
                    f"clicked {clicks} time{plural}, the box is ticked"
                    + (" and the token appeared" if (truth or {}).get("token") else "")
                    + label
                )
            else:
                press = f"clicked {clicks} time{plural}, the page cleared after the press{label}"
        took = seconds()
        log(f"challenge {how} in {took} s" + (f" ({reason})" if reason and how != "none" else ""))
        # One line per challenge, cleared or not, with the trusted input the page saw in it.
        if human_note:
            log(f"challenge {how}: {human_note}")
        emit(
            {
                "type": "challenge",
                "state": state,
                "how": how,
                "seconds": took,
                "kind": kind,
                "note": note,
                "clicks": clicks,
                "rounds": rounds,
                "moves": MOVES[0],
                "motion": LAST_MOTION[0],
                "summary": click_line(how) if how != "none" else "",
                "aim": aim,
                "press": press,
                "checked": (truth or {}).get("checked"),
                "token": bool((truth or {}).get("token")),
                "escalation": press_step,
            }
        )
        return state, reason, how, took

    if not page_alive(page):
        raise PageClosed(page_gone_reason())
    watch_challenge_status(page)
    if not await challenge_present(page):
        return finish("none")

    # 1. Which page is this? A tick box a person can click, or an interstitial that only shows a spinner.
    kind = await challenge_kind(page)
    note = challenge_note(kind)
    reason = note
    log(f"challenge page: {note}")
    emit({"type": "challenge", "state": "unsolved", "kind": kind, "note": note, "seconds": seconds()})

    # A saved calibration for this host goes first: the owner already proved where the tick box is. Two exceptions: a
    # source call waits until its automatic attempt has failed (further down), and a live session never replays it at all
    # (the stored point is exactly what the admin is there to replace).
    if saved_point.get("purpose") == "challenge" and not calibration_after and not live:
        # The point is a click at one real spot. On a spinner page it lands on nothing and its settle time eats the click
        # budget before the box exists, so it goes down only when the box is measurable now; otherwise it waits for the box.
        if await widget_point(page) is not None:
            if await apply_point(page, saved_point):
                emit({"type": "calibration", "used": "challenge", "url": page.url})
                if await wait_challenge_cleared(page, min(CLICK_SETTLE_S, max(0.0, deadline - time.monotonic()))):
                    state = "solved"
                    clicked = True
                    reason = "the saved calibration cleared it"
                    return finish("click")
                log("the saved calibration did not clear the challenge: carrying on with the automatic click")
        else:
            log("the saved click waits: this page shows no tick box yet")

    # A live session: the admin clicks the frame, and the same browser continues from that click. The wait watches the
    # page too: the moment a real tick box appears the normal click path takes over, and his click still wins if it lands.
    if live:
        # A click through VNC is a real press in the browser: record the presses the page sees, so the row can name the one
        # that ended the challenge and keep the spot it landed on.
        placed_events = await install_press_events(page)
        log(f"calibration: press recording in {placed_events} place(s)")
        outcome = await live_click(page, rng, deadline, "challenge")
        if outcome == "vnc":
            # The page cleared while he was looking, and no click command came from the frame: his own click on the shared
            # screen did it. Its spot is read from the press the page recorded, and the next run presses there.
            state = "solved"
            clicked = True
            last_click = "admin"
            human_note, human_point = await human_press()
            if human_point:
                emit(
                    {
                        "type": "calibrate",
                        "phase": "clicked",
                        "url": page.url,
                        "purpose": "challenge",
                        "point": human_point,
                        "source": "vnc",
                    }
                )
                log(
                    f"the challenge cleared on a real click on the screen at {human_point['x']:.3f}, "
                    f"{human_point['y']:.3f} of the page: that spot is kept for this host"
                )
            reason = "a real click on the shared screen cleared the challenge"
            return finish("click")
        if outcome == "admin":
            if await wait_challenge_cleared(page, min(CLICK_SETTLE_S, max(0.0, deadline - time.monotonic()))):
                state = "solved"
                clicked = True
                last_click = "admin"
                reason = "the admin clicked the tick box"
                return finish("click")
            last_click = "admin"
            log("the admin's click did not clear the challenge: the browser carries on with its own clicks")
        elif outcome == "widget":
            log("the tick box is on the page: the browser clicks it while the admin still decides")

    # 2. Watch the page. A tick box is clicked, once it is really there and with its own budget; a spinner-only page is
    #    never clicked into the void, it is watched up to the whole deadline with a picture every few seconds.
    last_shot = 0.0
    while time.monotonic() < loop_end:
        # A page that closed cannot be clicked, and must never be read as "cleared" (a closed page has no title and no
        # widget, which looks like a pass): the run ends here and names the close as its reason.
        if not page_alive(page):
            reason = page_gone_reason()
            log(f"challenge: {reason}; the click path stops")
            raise PageClosed(reason)
        # A live session: the admin's click can land at any moment, and it wins over the automatic rounds.
        if live and await poll_admin_click(page, "challenge"):
            last_click = "admin"
            clicked = True
            reason = "the admin clicked the tick box"
            if await wait_challenge_cleared(page, min(CLICK_SETTLE_S, max(0.0, deadline - time.monotonic()))):
                state = "solved"
                break
            log("the admin's click did not clear the challenge: the browser carries on")
        # A tick box is watched with the cheap check: reading the page text costs seconds on a heavy page, and those
        # seconds are the click budget. Everything else keeps the full check.
        cleared_now = await challenge_gone(page) if kind == "widget" else not await challenge_present(page)
        if cleared_now:
            state = "solved"
            # A live session: the clear may be the owner's own click through VNC. Name it, and keep the spot it landed on.
            if live and last_click != "browser" and not human_note:
                human_note, human_point = await human_press()
                if human_point:
                    last_click = "admin"
                    emit(
                        {
                            "type": "calibrate",
                            "phase": "clicked",
                            "url": page.url,
                            "purpose": "challenge",
                            "point": human_point,
                            "source": "vnc",
                        }
                    )
                    log(
                        f"the challenge cleared on a real click on the screen at {human_point['x']:.3f}, "
                        f"{human_point['y']:.3f} of the page: that spot is kept for this host"
                    )
            log(f"challenge passed ({reason or 'no click was needed'})")
            break
        state = "unsolved"
        # The saved source click runs only now: the automatic attempt had its turn and this page is still a challenge.
        # On a tick box page that is after the first full click round; on a spinner page it is after the wait that page
        # gets to clear itself. A page that is already clear never reaches here: the branch above left the loop.
        if calibration_after and not saved_applied and saved_point.get("purpose") == "challenge":
            due = rounds >= 1 if kind == "widget" else time.monotonic() - started >= SELF_CLEAR_WAIT_S
            if due and await apply_point(page, saved_point):
                saved_applied = True
                emit({"type": "calibration", "used": "challenge", "url": page.url, "timing": "after-attempt"})
                log("the automatic attempt failed: the saved source click goes down")
                if await wait_challenge_cleared(page, min(CLICK_SETTLE_S, max(0.0, deadline - time.monotonic()))):
                    state = "solved"
                    clicked = True
                    reason = "the saved source click cleared it after the automatic attempt"
                    emit(
                        {
                            "type": "calibration",
                            "used": "challenge",
                            "cleared": True,
                            "url": page.url,
                            "timing": "after-attempt",
                        }
                    )
                    log("the saved source click cleared the challenge after the automatic attempt")
                    break
                emit(
                    {
                        "type": "calibration",
                        "used": "challenge",
                        "cleared": False,
                        "url": page.url,
                        "timing": "after-attempt",
                    }
                )
                log("the saved source click did not clear the challenge after the automatic attempt")
        if kind != "widget":
            # A spinner-only page can turn into one with a tick box while we watch it. That is the case the owner met on
            # his own box: the row says the box arrived, and the click budget starts then, not at the first second.
            kind_now = await challenge_kind(page)
            if kind_now != kind:
                late = kind == "self" and kind_now == "widget"
                late_box = late_box or late
                kind = kind_now
                note = challenge_note(kind)
                reason = note
                log(f"challenge page: {note}")
                emit({"type": "challenge", "state": "unsolved", "kind": kind, "note": note, "seconds": seconds()})
                if late and click_ms is not None:
                    budget = click_ms if click_ms > 0 else CHALLENGE_CLICK_MS_DEFAULT
                    click_end = min(deadline, time.monotonic() + max(5.0, budget / 1000.0))

        if kind == "image":
            # An image grid needs NopeCHA or a person: say it once, then stop clicking into the void.
            vendor = await captcha_vendor(page)
            if nopecha_configured() and _NOPECHA_LOADED:
                budget = int(max(0.0, min(NOPECHA_WAIT_S, deadline - time.monotonic())))
                reason = f"{vendor or 'image'} challenge: waiting {budget} s for NopeCHA to solve it"
                log(reason)
                if await wait_challenge_cleared(page, min(NOPECHA_WAIT_S, max(0.0, deadline - time.monotonic()))):
                    state = "solved"
                    log("challenge cleared while NopeCHA was working")
                    break
                if time.monotonic() < deadline:
                    continue
                break
            reason = (
                f"{vendor or 'image'} challenge: it needs NopeCHA or your click "
                f"(NOPECHA_KEY is {'set' if nopecha_configured() else 'not set'}, the addon is "
                f"{'in the browser' if _NOPECHA_LOADED else 'not in the browser'})"
            )
            log(reason)
            break

        # ---- The click cadence: one attempt every CLICK_INTERVAL_S while the challenge is up. ------------------------
        # Nothing is allowed in front of an attempt: the spinner reading is row text, the movement is the path onto the
        # box, and the next click time is compared with the clock, so a slow screenshot or a slow move can never skip one.
        now = time.monotonic()
        if now >= click_end:
            # One click budget ended with the page still up, and that is not the end of the run. The next round waits a
            # moment and presses again; after a few failed rounds the page is reloaded so a widget that ignores the first
            # presses gets a fresh challenge. The loop stops only when the page clears, the page goes away, or the outer
            # limit (a setting) is reached: never after a single budget while the admin is still watching.
            if now >= outer_end or kind != "widget" or not await challenge_present(page):
                reason = click_line("unsolved")
                log(f"challenge: {reason}")
                break
            failed_rounds += 1
            if failed_rounds >= CHALLENGE_ROUNDS_BEFORE_RELOAD:
                failed_rounds = 0
                reloads += 1
                log(
                    f"challenge: {clicks} click(s) and the box is still unchecked: reloading the page to start the "
                    f"challenge again (reload {reloads})"
                )
                if not await reload_page(page):
                    reason = click_line("unsolved")
                    log(f"challenge: {reason}")
                    break
                # The new document has no ring until the init script runs: draw it and forget the old measurement.
                await install_pointer(page)
                await place_pointer(page)
                if live:
                    # The press record lived in the old document: a VNC click on the new one must be recorded too.
                    await install_press_events(page)
                last_point = None
                box_seen_at = 0.0
            else:
                retried = True
                log(
                    f"challenge: the box is still unchecked after {clicks} click(s); the next round starts in "
                    f"{CHALLENGE_ROUND_GAP_S:g} s"
                )
            await asyncio.sleep(min(CHALLENGE_ROUND_GAP_S, max(0.0, outer_end - time.monotonic())))
            click_end = min(outer_end, time.monotonic() + round_s)
            next_click_at = 0.0
            continue
        if now < next_click_at:
            wait_s = min(next_click_at, click_end, loop_end) - now
            if wait_s > 0 and await watch_between_clicks(page, rng, wait_s):
                state = "solved"
                log(f"challenge cleared between two clicks after {clicks} click(s)")
                break
            continue

        # An attempt is due. The box is measured afresh, in page pixels: when it is found, that is the target. When it is
        # not, the last spot is used (the measured box centre from an earlier attempt, else the host's saved point), so a
        # page whose box the detector cannot see is still clicked on the interval.
        rounds += 1
        # The press this attempt uses: the plain press first, then one escalation per press that left the box unchecked,
        # in the order a person tries them. It changes the press, never repeats the one the page already refused.
        step = PRESS_STEPS[min(escalation, len(PRESS_STEPS) - 1)]
        # The target is measured and checked before the click: a box the page does not call the challenge is never pressed.
        found = await verified_target(page)
        aim = None
        if found is not None:
            fresh: tuple[float, float] | None = (found["x"], found["y"])
            if not box_seen_at:
                box_seen_at = time.monotonic()
                log(
                    f"challenge attempt {rounds}: a tick box is measurable at {int(fresh[0])} x, {int(fresh[1])} y "
                    f"({await pixel_scale(page)}), on {found.get('how')}"
                )
        else:
            fresh = None
        target = fresh
        if target is None:
            # No candidate the page calls the challenge this time: the last verified spot is used, else the host's point.
            target = last_point or await saved_spot()
        if target is None:
            spot_note = "the tick box was never found, and no spot was saved for this page"
            reason = spot_note
            next_click_at = now + max(CLICK_INTERVAL_MIN_S, CLICK_INTERVAL_S * rng.uniform(*CLICK_INTERVAL_JITTER))
            log(f"challenge attempt {rounds}: {spot_note}; the next attempt is in {CLICK_INTERVAL_S:g} s")
            await watch_between_clicks(page, rng, min(CLICK_INTERVAL_S, max(0.0, click_end - time.monotonic())))
            continue
        if found is None:
            # An old spot is only pressed when the page still calls it the challenge: a reload or a moved widget makes
            # the old point wrong, and a wrong point is re-measured, never clicked.
            hit = await element_at(page, target[0], target[1])
            if not (hit.get("widget") or str(hit.get("under") or "").startswith("iframe")):
                spot_note = "the aim point was not on the challenge, so no click was placed"
                reason = spot_note
                aim = await aim_record(page, rounds, None, target)
                next_click_at = now + max(CLICK_INTERVAL_MIN_S, CLICK_INTERVAL_S * rng.uniform(*CLICK_INTERVAL_JITTER))
                log(
                    f"challenge attempt {rounds}: {spot_note} ({await pixel_scale(page)}); "
                    f"the next attempt is in {CLICK_INTERVAL_S:g} s"
                )
                await watch_between_clicks(page, rng, min(CLICK_INTERVAL_S, max(0.0, click_end - time.monotonic())))
                continue
        spot_note = "the box was measured" if fresh is not None else "the box was not measurable, used the last spot"
        last_point = target
        # An off-centre press is still inside the box the page named: only the point moves, by 2 to 3 px.
        press_target = off_centre_point(target, (found or {}).get("rect"), rng) if step == "off-centre" else target
        if step != "plain":
            log(f"challenge attempt {rounds}: escalating the press: {PRESS_LABELS.get(step, step)}")
        # The picture of this attempt, taken before the click with the aim drawn on it: the proof the owner can look at,
        # and the only moment it can show the box under the aim.
        picture = await aim_shot(page, press_target[0], press_target[1], f"attempt-{rounds}.png")
        # The curved move and the click at its end. The move is capped, so the click always goes down on the interval.
        landed = await click_onto(
            page, rng, press_target, min(CLICK_PATH_MAX_S, max(0.6, min(click_end, loop_end) - now)), step=step
        )
        clicks += 1
        clicked = True
        if live:
            last_click = "browser"
        reason = f"the browser clicked the tick box after a curved move ({spot_note}, {landed} under the pointer)"
        # Read the truth at once, before the page can move on: the box's own `checked` state and Turnstile's token. A press
        # that leaves the box unchecked is the fact the row shows, and the reason the next attempt changes its press.
        truth = await click_truth(page)
        press_step = step
        press = truth_sentence(clicks, truth, step)
        # A refused window-system press leaves questions a click readback cannot answer: they travel with the row.
        evidence_note = await press_evidence(page, truth) if step == "os" and "navBefore" in OS_EVIDENCE[0] else ""
        if truth.get("checked") or truth.get("token") or not truth.get("widget"):
            escalation = 0
            step_presses = 0
        else:
            step_presses += 1
            if step_presses >= PRESS_REPEAT:
                step_presses = 0
                escalation = next_press_index(escalation)
        log(f"press {clicks}: {press}")
        # The proof of this attempt, for the row, the live event and the picture the admin can open.
        aim = await aim_record(page, rounds, found, press_target, landed, evidence=CLICK_EVIDENCE[0], picture=picture)
        # The next press is not on a metronome: 5 s scaled by a random amount, never below the floor.
        next_click_at = time.monotonic() + max(CLICK_INTERVAL_MIN_S, CLICK_INTERVAL_S * rng.uniform(*CLICK_INTERVAL_JITTER))
        log(
            f"challenge attempt {rounds}: click {clicks} at {int(press_target[0])} x, {int(press_target[1])} y, "
            f"{landed} under the pointer, {spot_note}; the next attempt is in "
            f"{max(0.0, next_click_at - time.monotonic()):.1f} s ({PRESS_LABELS.get(step, step)})"
        )
        emit(
            {
                "type": "challenge",
                "state": "unsolved",
                "kind": kind,
                "note": note or challenge_note(kind),
                "seconds": seconds(),
                "clicks": clicks,
                "rounds": rounds,
                "moves": MOVES[0],
                "motion": LAST_MOTION[0],
                "summary": click_line("progress"),
                "aim": aim,
                "press": press,
                "checked": (truth or {}).get("checked"),
                "token": bool((truth or {}).get("token")),
                "escalation": press_step,
            }
        )
        # The page is watched after the click, never longer than the time to the next attempt.
        if await watch_between_clicks(page, rng, min(ROUND_WATCH_S, max(0.0, next_click_at - time.monotonic()))):
            state = "solved"
            log(f"challenge cleared after click {clicks}")
            break
        if JOB.get("frames") and time.monotonic() - last_shot >= SELF_CHALLENGE_SHOT_S:
            last_shot = time.monotonic()
            await emit_frame(page, "challenge")
        continue

    if live and not human_note:
        # One sentence for the row either way: the trusted input the page saw, so a silent frame reads as silent.
        if last_click == "browser":
            human_note = "the last trusted press in the challenge was the browser's own"
        else:
            human_note, _ = await human_press()

    # The last chance for the saved source click: a page whose automatic attempt ended without a full round (the click
    # budget was already spent) still gets it, once, and only while the challenge is really up.
    if state == "unsolved" and calibration_after and not saved_applied and saved_point.get("purpose") == "challenge":
        if await challenge_present(page) and await apply_point(page, saved_point):
            saved_applied = True
            emit({"type": "calibration", "used": "challenge", "url": page.url, "timing": "after-attempt"})
            cleared = await wait_challenge_cleared(page, min(CLICK_SETTLE_S, max(0.0, deadline - time.monotonic())))
            emit(
                {
                    "type": "calibration",
                    "used": "challenge",
                    "cleared": cleared,
                    "url": page.url,
                    "timing": "after-attempt",
                }
            )
            if cleared:
                state = "solved"
                clicked = True
                reason = "the saved source click cleared it after the automatic attempt"

    if state == "unsolved" and not await challenge_present(page):
        state = "solved"
        log("challenge page disappeared after the last click")
    # `itself` is the self-resolving case: the page cleared without any click, so the row says that and not "unsolved".
    if state == "solved":
        return finish("click" if clicked else "itself")
    return finish("none" if state == "none" else "unsolved")


async def _viewport(page) -> tuple[float, float]:
    """The size the page really lays out in, in CSS pixels.

    `viewport_size` is None unless the caller set one (Camoufox does not), and the old fallback of 1280x720 was wrong on
    every window that is not exactly that size: a saved click or a ring drawn from a fraction landed tens of pixels away,
    and a box the owner had hit by hand was missed in the run. The page's own `innerWidth`/`innerHeight` is the truth, in
    the same CSS pixels as `clientX`/`clientY`, so no device-pixel scaling applies.
    """
    size = page.viewport_size or {}
    width, height = size.get("width"), size.get("height")
    if width and height:
        return float(width), float(height)
    try:
        inner = await page.evaluate("() => [window.innerWidth, window.innerHeight]")
        if isinstance(inner, (list, tuple)) and len(inner) == 2 and inner[0] and inner[1]:
            return float(inner[0]), float(inner[1])
    except Exception:  # noqa: BLE001 - a page mid-navigation reports no size
        pass
    return 1280.0, 720.0


class PageClosed(RuntimeError):
    """The page or browser went away while the run was still working: no click can be sent into it."""


# Why the page is gone, when it went without us closing it. Written from the browser's own close event, so the row can say
# the real reason instead of a bare `Mouse.click` error.
PAGE_CLOSED = [""]


def page_alive(page) -> bool:
    """True while this page can still take a click. A closed page or browser is never clicked into."""
    try:
        return not page.is_closed()
    except Exception:  # noqa: BLE001 - a page with no connection is not alive
        return False


def page_gone_reason() -> str:
    """The sentence for a page that went away: the browser's own word, or a plain fallback."""
    return PAGE_CLOSED[0] or "the page was closed while the browser was still working"


def watch_page_close(page) -> None:
    """Record the moment the page closes under the run, so a click never finds out first.

    The close can come from the browser process going away (a crash, a killed child, the container taking memory back).
    `Mouse.click` on a closed page throws `TargetClosedError`, and that used to reach the row as if it were the reason the
    challenge failed. From here the close is the reason, and it stops the click path instead of being thrown at it.
    """

    def closed(_page=None) -> None:
        if not PAGE_CLOSED[0]:
            PAGE_CLOSED[0] = "the page was closed while the browser was still working"
            log("the page closed under the run: no more clicks are sent")

    try:
        page.on("close", closed)
    except Exception:  # noqa: BLE001 - a page object already closed has no event emitter
        pass


async def closed_just_after(page, seconds: float = 1.0) -> bool:
    """Did the page close just after an error?

    A browser that dies reports the failing call first and its close event a moment later, so an error alone cannot tell a
    real failure from a dead page. This waits that moment out and answers with the page's state, so the reason that travels
    to the row is the close and not the protocol error it produced.
    """
    if PAGE_CLOSED[0] or not page_alive(page):
        return True
    end = time.monotonic() + max(0.0, seconds)
    while time.monotonic() < end:
        await asyncio.sleep(0.1)
        if PAGE_CLOSED[0] or not page_alive(page):
            return True
    return False


async def send_click(
    page,
    x: float,
    y: float,
    rng: random.Random | None = None,
    hold: tuple[float, float] | None = None,
) -> None:
    """One press, the way the script that ticks the box does it.

    Three tiny moves on a 1.5 px circle around the point, 40-90 ms apart, then a move onto the point, the button down, a
    hold of 60-180 ms, up, and a 200-500 ms rest. That is the working recipe: a pointer that settles on the box and a press
    that keeps the button down, never an instant down and up. Every wait is jittered, and the whole press is one guarded
    call, so a page or browser that closes under the press still becomes `PageClosed` and not a mouse error.
    """
    if not page_alive(page):
        raise PageClosed(page_gone_reason())
    rng = rng or PRESS_RNG
    settle = rng.uniform(*PRESS_SETTLE_S)
    down_for = rng.uniform(*(hold or PRESS_HOLD_S))
    rest = rng.uniform(*PRESS_REST_S)
    try:
        # Three tiny moves around the point: the hand settles onto the box before it presses it.
        for i in range(PRESS_CIRCLE_STEPS):
            angle = (i / PRESS_CIRCLE_STEPS) * math.pi * 2
            await page.mouse.move(
                x + math.cos(angle) * PRESS_CIRCLE_R,
                y + math.sin(angle) * PRESS_CIRCLE_R,
                steps=1,
            )
            await asyncio.sleep(rng.uniform(*PRESS_CIRCLE_GAP_S))
        # Onto the exact point, a rest, then the button. Nothing goes down until the pointer has settled on the box.
        await page.mouse.move(x, y, steps=2)
        await asyncio.sleep(settle)
        await page.mouse.down()
        await asyncio.sleep(down_for)
        await page.mouse.up()
    except Exception as e:  # noqa: BLE001 - the page or the browser closed under this press
        if not page_alive(page) or "has been closed" in str(e):
            PAGE_CLOSED[0] = PAGE_CLOSED[0] or "the page was closed while the browser was clicking"
            raise PageClosed(PAGE_CLOSED[0]) from e
        raise
    # The hand comes off the box and rests: the script that ticks it waits 200-500 ms before it looks again.
    await asyncio.sleep(rest)
    PRESS_LAST[0] = {
        "settle": round(settle, 3),
        "down": round(down_for, 3),
        "circle": PRESS_CIRCLE_STEPS,
        "rest": round(rest, 3),
    }


async def apply_point(page, point: dict) -> bool:
    """Click a saved point, given as a fraction of the frame. False when the point is not usable."""
    try:
        x = float(point.get("x"))
        y = float(point.get("y"))
    except (TypeError, ValueError):
        return False
    if not (0.0 <= x <= 1.0 and 0.0 <= y <= 1.0):
        return False
    if not page_alive(page):
        raise PageClosed(page_gone_reason())
    width, height = await _viewport(page)
    # Move like a person first, so the ring in the next frame sits where the click lands, then flash it.
    try:
        await page.mouse.move(x * width, y * height, steps=6)
    except Exception:  # noqa: BLE001 - a page mid-navigation has no pointer target
        pass
    # Only a live page takes the click: a page that closed raises `PageClosed`, which names the close.
    await send_click(page, x * width, y * height)
    try:
        await place_pointer(page, x, y)
        await page.evaluate("() => { if (window.__riftPointerFlash) window.__riftPointerFlash(); }")
    except Exception:  # noqa: BLE001
        pass
    log(f"clicked the saved point ({x:.3f}, {y:.3f}) of the frame")
    return True


async def wait_click(seconds: float) -> dict | None:
    """Wait for one click command from the admin. None when the time runs out."""
    if seconds <= 0:
        return None
    try:
        return await asyncio.wait_for(CLICKS.get(), timeout=seconds)
    except asyncio.TimeoutError:
        return None


def pending_click() -> dict | None:
    """The admin's click if one is waiting right now. Never blocks: this runs between other work."""
    try:
        return CLICKS.get_nowait()
    except asyncio.QueueEmpty:
        return None


async def poll_admin_click(page, purpose: str) -> bool:
    """Apply an admin click that is already waiting, without blocking. True when one went into the page.

    A live session must stay clickable while the browser does its own work: the owner's click wins whenever it lands.
    The empty check costs nothing when no click is waiting, so this is called between rounds and between clicks.
    """
    cmd = pending_click()
    if not cmd:
        return False
    if not await apply_point(page, cmd):
        emit({"type": "calibrate", "phase": "rejected", "url": page.url, "purpose": purpose, "reason": "the point is outside the frame"})
        log("the click point was outside the frame: ignored")
        return False
    emit({"type": "calibrate", "phase": "clicked", "url": page.url, "purpose": purpose})
    return True


async def live_click(page, rng: random.Random, deadline: float, purpose: str) -> str:
    """Wait for the admin's click, and keep watching the page while the wait runs.

    The page moves under the owner: Cloudflare shows a spinner first and mounts the tick box seconds later. A wait that
    only reads the click queue leaves him watching a box nobody presses, so every short poll looks at the page too, the
    hand keeps drifting, and the spinner's motion says when the widget is ready.

    Returns `admin` (his click went into the page), `vnc` (a real click on the shared screen cleared the challenge),
    `widget` (a real tick box is on the page now: the normal click path takes it from here, with the same measured box,
    rounds and budget), `rejected` or `timeout`.
    """
    emit({"type": "calibrate", "phase": "waiting", "url": page.url, "purpose": purpose})
    log(f"waiting for the admin's click ({purpose}); the page is watched too")
    end = time.monotonic() + min(120.0, max(0.0, deadline - time.monotonic()))
    rejected = False
    next_motion = time.monotonic()
    while time.monotonic() < end:
        # The owner can close the page (or its browser can go away) while he decides: the wait then ends with the reason.
        if not page_alive(page):
            raise PageClosed(page_gone_reason())
        cmd = pending_click()
        if cmd:
            if not await apply_point(page, cmd):
                emit({"type": "calibrate", "phase": "rejected", "url": page.url, "purpose": purpose, "reason": "the point is outside the frame"})
                log("the click point was outside the frame: ignored")
                rejected = True
            else:
                emit({"type": "calibrate", "phase": "clicked", "url": page.url, "purpose": purpose})
                return "admin"
        # A person pressing the tick box through VNC sends no click command: the page clears instead. That moment is when
        # the wait ends, so his click is named and its spot kept while the page still remembers it. The press record says
        # whether a real press did it: a page that cleared itself is not his click, and nothing is saved in his name.
        if purpose == "challenge" and await challenge_gone(page):
            top_events, frame_events = await press_events(page)
            if any(item.get("trusted") for item in frame_events + top_events):
                log("the challenge cleared while the admin was looking: a real click on the shared screen did it")
                return "vnc"
            log("the challenge cleared while the admin was looking, and no press reached the page: it cleared itself")
            return "itself"
        # Between two polls: is there a tick box to click now? A spinner page grows one at a random moment, and the
        # spinner's motion is what says the widget has finished loading.
        if purpose == "challenge":
            try:
                if await widget_point(page) is not None:
                    log("a tick box is on the page: the browser clicks it while the admin still decides")
                    return "widget"
            except Exception:  # noqa: BLE001 - a page mid-navigation has no DOM
                pass
            if time.monotonic() >= next_motion:
                motion = await spinner_motion(page)
                next_motion = time.monotonic() + LIVE_CLICK_MOTION_S
                if motion["state"] == "stopped":
                    log("the spinner stopped moving: the widget is ready, so the box is looked for now")
            # The hand is not still while he decides: a frozen pointer looked like a frozen browser.
            await drift(page, rng)
        await asyncio.sleep(LIVE_CLICK_POLL_S)
    emit({"type": "calibrate", "phase": "timeout", "url": page.url, "purpose": purpose})
    log("no click arrived: the calibration session ends")
    return "rejected" if rejected else "timeout"


async def handoff(page, requests: list[dict], rng: random.Random, state: str) -> str:
    """Pause a REAL job on the frame, apply the owner's click, and see whether that clears the page.

    The same browser page stays open: after a click that works, the media request and the HTML come from this page, so the
    row carries on where it stopped instead of starting again. Returns the challenge state after the handoff. Never raises.
    """
    total = max(0.0, float(JOB.get("handoffMs") or 0) / 1000.0)
    if total <= 0:
        return state
    purpose = "challenge" if state == "unsolved" else "extract"
    began = time.monotonic()
    end = began + total

    def left() -> int:
        return max(0, int(round(end - time.monotonic())))

    shot = None
    try:
        shot = base64.b64encode(await grab_frame(page)).decode("ascii")
    except Exception as e:  # noqa: BLE001 - a failed shot is reported, never a silent blank
        emit({"type": "frame-error", "error": str(e) or "unknown reason", "url": safe_url(page), "step": "handoff"})
    emit(
        {
            "type": "handoff",
            "phase": "waiting",
            "url": safe_url(page),
            "purpose": purpose,
            "secondsLeft": left(),
            "challenge": state,
            "frame": shot,
        }
    )
    log(f"handoff: the page needs a click: waiting up to {int(total)} s ({purpose})")

    while time.monotonic() < end:
        cmd = await wait_click(min(1.0, max(0.0, end - time.monotonic())))
        if not cmd:
            continue
        if not await apply_point(page, cmd):
            emit({"type": "handoff", "phase": "rejected", "url": safe_url(page), "purpose": purpose,
                  "reason": "the point is outside the frame", "secondsLeft": left()})
            continue
        emit({"type": "handoff", "phase": "clicked", "url": safe_url(page), "purpose": purpose, "secondsLeft": left()})
        # Give the page its time: the challenge script runs, then the player asks for the file. A source call has no
        # player: there the click is done when the challenge page is gone and the JSON is in the document.
        attempt_end = min(end, time.monotonic() + 12.0)
        while time.monotonic() < attempt_end and not requests:
            if purpose == "challenge" and not await challenge_present(page):
                break
            await asyncio.sleep(0.5)
        if requests or (purpose == "challenge" and not await challenge_present(page)):
            state = "solved"
            took = round(time.monotonic() - began, 1)
            emit({"type": "handoff", "phase": "cleared", "url": safe_url(page), "purpose": purpose,
                  "seconds": took, "secondsLeft": left()})
            log(f"handoff: cleared by hand after {took} s; the same page goes on")
            return state
        cleared = not await challenge_present(page)
        reason = (
            "the page cleared but the player asked for no file"
            if cleared
            else "the page did not clear after that click"
        )
        emit({"type": "handoff", "phase": "rejected", "url": safe_url(page), "purpose": purpose,
              "reason": reason, "secondsLeft": left()})
        log(f"handoff: {reason}: waiting for another click")

    emit({"type": "handoff", "phase": "timeout", "url": safe_url(page), "purpose": purpose, "secondsLeft": 0})
    log("handoff: no click came in time")
    return state


async def extra_media_wait(page, requests: list[dict], seconds: float, rng: random.Random) -> None:
    """Listen a little longer for the media request a click is expected to trigger."""
    end = time.monotonic() + max(0.0, seconds)
    while time.monotonic() < end:
        if requests:
            return
        await human_idle(page, rng)
        await asyncio.sleep(rng.uniform(0.4, 1.0))


class FrameError(RuntimeError):
    """The browser could not take a screenshot. The message is shown to the admin, never swallowed."""


async def wait_for_paint(page, cap_s: float = FRAME_PAINT_CAP_S, settle_s: float = FRAME_PAINT_SETTLE_S) -> None:
    """Wait for the document to finish loading (capped), then let it paint. A page that never finishes still gets a shot."""
    try:
        await page.wait_for_function("() => document.readyState === 'complete'", timeout=int(max(0.2, cap_s) * 1000))
    except Exception:  # noqa: BLE001 - a challenge page that keeps loading is still worth a picture
        pass
    await asyncio.sleep(max(0.0, settle_s))


# Why the last shot failed, "" when it worked. `grab_frame` and `emit_frame` both write it, so the pump can tell a shot
# that failed on a live page (a JPEG error) from a page that went away.
SHOT_REASON = [""]


async def grab_frame(page) -> bytes:
    """One JPEG of what the page shows, taken by the browser itself (works under Xvfb and headless), retried once.

    A page that closed is named as closed, apart from a shot that really failed: the two used to look the same, and the
    panel then said `Page.screenshot: Target page, context or browser has been closed` with no page behind it.
    """
    if not page_alive(page):
        SHOT_REASON[0] = "the page was closed while the frame was taken"
        raise FrameError(SHOT_REASON[0])
    await wait_for_paint(page)
    # The ring goes back to where the pointer last was, so a frame taken after a navigation still shows it.
    await place_pointer(page)
    reason = "no reason given"
    for attempt in (1, 2):
        try:
            box = page.viewport_size or {}
            width = int(box.get("width") or 0)
            # Keep the frame about 1280 px wide: the panel and the saved click both work on this picture.
            clip = {"x": 0, "y": 0, "width": FRAME_MAX_WIDTH, "height": int(box.get("height") or 800)} if width > FRAME_MAX_WIDTH else None
            shot = await page.screenshot(type="jpeg", quality=60, timeout=8000, scale="css", animations="disabled", clip=clip)
            if shot:
                SHOT_REASON[0] = ""
                return shot
            reason = "the screenshot call returned no bytes"
        except Exception as e:  # noqa: BLE001 - the reason goes to the admin
            reason = (str(e) or e.__class__.__name__).strip().splitlines()[0][:200]
            # The page went during the shot: that is the reason, not the protocol error under it.
            if not page_alive(page):
                reason = "the page was closed while the frame was taken"
                break
        if attempt == 1:
            await asyncio.sleep(0.3)
    SHOT_REASON[0] = reason
    raise FrameError(reason)


async def emit_frame(page, step: str = "") -> bool:
    """Send one frame, or one `frame capture failed: <reason>` event. Never raises, never leaves a silent blank."""
    try:
        shot = await grab_frame(page)
    except Exception as e:  # noqa: BLE001
        reason = str(e) or "unknown reason"
        SHOT_REASON[0] = reason
        emit({"type": "frame-error", "error": reason, "url": safe_url(page), "step": step})
        return False
    emit({"type": "frame", "data": base64.b64encode(shot).decode("ascii"), "url": safe_url(page), "step": step})
    return True


# A page that never fires `load` is normal for a challenge: watch for a positive sign instead of waiting for an event.
CONTENT_SIGNAL_MAX_S = 15.0
CONTENT_SIGNAL_POLL_S = 0.25
CONTENT_SELECTORS = ("video", "video source", "source[src]", 'a[href*=".mp4"]', 'a[href*="/file/"]')


def emit_stage(stage: str, url: str, reason: str) -> None:
    """One line per failed stage, so a row names nav, challenge or extraction instead of only a killed process."""
    emit({"type": "stage", "stage": stage, "url": url, "reason": reason})


async def content_signal(page) -> str:
    """`player`, `link`, `challenge` or `''`: the first positive sign the page is worth working on."""
    try:
        for selector in CONTENT_SELECTORS:
            if await page.locator(selector).count() > 0:
                return "player" if selector.startswith("video") else "link"
    except Exception:  # noqa: BLE001 - a page mid-navigation has no DOM yet
        pass
    try:
        if await challenge_present(page):
            return "challenge"
    except Exception:  # noqa: BLE001
        pass
    return ""


async def wait_for_content(page, bound_s: float, rng: random.Random | None = None) -> tuple[str, float]:
    """Poll for a content signal until the bound. Returns (signal, seconds waited); `''` means nothing appeared.

    With `rng`, the hand moves between two looks, never before the first one: a page that changes in its first moment (a
    gate that clears itself, a spinner that appears) must be seen as it is now, or the signal is missed by a slow move.
    """
    started = time.monotonic()
    bound = max(1.0, bound_s)
    # The first 1.5 s belong to the page: a gate that clears itself leaves a signal there for less than a second, and a
    # slow move must never be the reason that signal is missed. After that, the hand moves between two looks.
    next_move = started + 1.5
    while time.monotonic() - started < bound:
        # A page that closed has no content and never will: end the wait with the close as the reason, not a full budget.
        if not page_alive(page):
            raise PageClosed(page_gone_reason())
        signal = await content_signal(page)
        if signal:
            return signal, round(time.monotonic() - started, 1)
        if rng is not None and time.monotonic() >= next_move:
            next_move = time.monotonic() + 1.5
            await drift(page, rng)
        await asyncio.sleep(CONTENT_SIGNAL_POLL_S)
    return "", round(time.monotonic() - started, 1)


def safe_url(page) -> str:
    """The URL to show for this page: the API endpoint in API mode, else the page's own URL. Always masked."""
    if API_ENDPOINT:
        return API_ENDPOINT
    try:
        return mask_url(page.url)
    except Exception:  # noqa: BLE001 - a closed page has no URL
        return ""


async def await_page(session, stop: asyncio.Event, timeout_s: float = 60.0) -> bool:
    """Wait for the job's next page, so the frames come back on their own. False when the job stopped instead."""
    end = time.monotonic() + timeout_s
    while not stop.is_set() and not session.over and time.monotonic() < end:
        if session.page is not None and page_alive(session.page):
            return True
        await asyncio.sleep(0.2)
    return False


async def pump_frames(page, stop: asyncio.Event, session=None) -> None:
    """Emit a JPEG frame about twice a second until `stop` is set.

    A closed page is a reason for the row, never the end of the pump. With a `session` the pump waits for the job's next
    page and the frames resume on their own, so the panel shows live again. A shot that fails with the same reason twice
    in a row on a page that is up is logged once per job, so a JPEG error is not hidden behind a closed-page line.
    """
    reported = False
    while not stop.is_set():
        current = session.page if session is not None else page
        if current is None or not page_alive(current):
            if session is not None:
                # One reason for the row the first time the page is found gone: it was closed, never a silent panel.
                if not reported and session.page is not None:
                    reported = True
                    await emit_frame(session.page)
                if await await_page(session, stop):
                    reported = False
                    continue
            return
        if session is not None and session.live:
            # The owner's own press is kept while the page is still here, so a close cannot lose his spot.
            await sample_vnc(session, current)
        if await emit_frame(current):
            SHOT_FAILS[0] = ""
        else:
            reason = SHOT_REASON[0] or "unknown reason"
            after = session.page if session is not None else page
            if after is None or not page_alive(after):
                # The page went while the shot was taken: the close is the reason, and the next page brings frames back.
                log(f"frame capture stopped with the page: {reason}")
                if session is not None and await await_page(session, stop):
                    continue
                return
            if SHOT_FAILS[0] == reason and reason not in SHOTS_LOGGED:
                SHOTS_LOGGED.add(reason)
                log(f"frame capture fails on a live page with the same reason twice: {reason}")
            SHOT_FAILS[0] = reason
        try:
            await asyncio.wait_for(stop.wait(), timeout=FRAME_INTERVAL_S)
        except asyncio.TimeoutError:
            pass


def parse_cookie_header(value: str, domain: str) -> list[dict]:
    """Cookie header -> Playwright cookie list for one origin. A value the site cannot use is simply skipped."""
    cookies: list[dict] = []
    for pair in str(value or "").split(";"):
        if "=" in pair and domain:
            name, val = pair.split("=", 1)
            name, val = name.strip(), val.strip()
            if name:
                cookies.append({"name": name, "value": val, "domain": domain, "path": "/"})
    return cookies


# ---------------------------------------------------------------- One page can go away; the job must not
#
# A page that closes under a live view used to end the frames for the rest of the attempt: the panel died, and the row only
# said `frame capture failed`. From here the close is named once (page, context or browser, with the browser's exit code and
# the end of its stderr), and the job carries on: a fresh page in the live browser, or one fresh browser per job at most.
MAX_RELAUNCHES = 2
MAX_REOPENS = 3
RELAUNCHES = [0]                 # fresh browsers this job started after the first one went
REOPENS = [0]                    # fresh pages this job opened inside a live browser
LOST_PAGE = [""]                 # the last loss sentence, for the row
SHOTS_LOGGED: set[str] = set()   # shot reasons already logged once for this job
SHOT_FAILS = [""]                # the reason the last shot failed, "" when it worked


def browser_process(browser):
    """The browser's own process, when this build exposes it. Camoufox keeps it behind Playwright: never raises."""
    for owner in (browser, getattr(browser, "_impl_obj", None)):
        if owner is None:
            continue
        for name in ("process", "_process", "_browser_process"):
            item = getattr(owner, name, None)
            if item is not None and (hasattr(item, "poll") or hasattr(item, "returncode")):
                return item
    return None


def process_tail(proc, limit: int = 2048) -> str:
    """The last `limit` bytes the browser wrote on stderr. Empty when this build gives no pipe to read."""
    stream = getattr(proc, "stderr", None)
    try:
        fd = stream.fileno()
    except Exception:  # noqa: BLE001 - no pipe, a closed pipe, a stream without a file: no tail to read
        return ""
    try:
        os.set_blocking(fd, False)
        chunks: list[bytes] = []
        while True:
            try:
                part = os.read(fd, 8192)
            except (BlockingIOError, OSError):
                break
            if not part:
                break
            chunks.append(part)
        return b"".join(chunks)[-limit:].decode("utf-8", "replace").strip()
    except Exception:  # noqa: BLE001 - a tail that cannot be read is said so, never guessed
        return ""


def browser_state(browser) -> dict:
    """Is the browser process still running? When it is gone: its exit code and the end of its stderr."""
    info = {"connected": False, "running": None, "pid": None, "code": None, "stderr": ""}
    try:
        info["connected"] = bool(browser.is_connected())
    except Exception:  # noqa: BLE001 - a browser object with no connection is not alive
        info["connected"] = False
    proc = browser_process(browser) if browser is not None else None
    if proc is None:
        # No process handle in this build: the connection is the only truth there is.
        info["running"] = info["connected"]
        return info
    info["pid"] = getattr(proc, "pid", None)
    try:
        info["code"] = proc.poll()
    except Exception:  # noqa: BLE001
        info["code"] = getattr(proc, "returncode", None)
    info["running"] = info["code"] is None
    if not info["running"]:
        info["stderr"] = process_tail(proc)
    return info


def loss_reading(what: str, state: dict) -> str:
    """One sentence that tells a killed browser from a page that moved on, in the row's own words."""
    if what == "browser":
        code = state.get("code")
        if code is None:
            return "the browser went away; its process was not readable, so no exit code is known"
        if int(code) in (-9, 137):
            return f"the browser was killed (exit code {code}: out of memory or a stop), so no page can be clicked"
        return f"the browser exited (exit code {code}) while this job was still working"
    where = "the browser is still running" if state.get("running") else "the browser's own state could not be read"
    return f"the {what} closed; {where}"


async def page_loss(page, context, browser, reason: str = "") -> dict:
    """What went away, why, and one event for the row. Never raises."""
    try:
        url = safe_url(page) or ""
    except Exception:  # noqa: BLE001 - a closed page has no URL
        url = ""
    state = browser_state(browser)
    what = "page"
    if browser is None or not state.get("connected"):
        what = "browser"
    else:
        # A context that refuses a cookie read is a context that closed, not only the tab.
        try:
            await context.cookies()
        except Exception:  # noqa: BLE001
            what = "context"
    sentence = loss_reading(what, state)
    details = f"{sentence} (page {url or 'unknown'})" if url else sentence
    if reason:
        details += f"; the browser said: {reason[:200]}"
    if what == "browser" and state.get("stderr"):
        details += "; last stderr: " + state["stderr"][-400:].replace("\n", " | ")
    LOST_PAGE[0] = details
    return {
        "sentence": details,
        "what": what,
        "event": {
            "type": "page-lost",
            "what": what,
            "url": url,
            "running": state.get("running"),
            "pid": state.get("pid"),
            "code": state.get("code"),
            "stderr": (state.get("stderr") or "")[-2048:],
            "reason": reason[:200],
        },
    }


def hold_seconds() -> float:
    """How long a watched page stays open after its attempt ends: `WEB_DL_HANDOFF_SECONDS`, as the row passes it."""
    raw = JOB.get("handoffMs")
    try:
        seconds = float(raw) / 1000.0 if raw else 0.0
    except (TypeError, ValueError):
        seconds = 0.0
    if seconds <= 0:
        try:
            seconds = float(os.environ.get("WEB_DL_HANDOFF_SECONDS") or 0)
        except ValueError:
            seconds = 0.0
    if seconds <= 0:
        seconds = 120.0
    return max(0.0, min(600.0, seconds))


async def sample_vnc(session, page) -> None:
    """Keep the owner's real press on the shared screen, so a page that closes right after it does not lose his spot."""
    try:
        _note, spot = await press_spot(page)
    except Exception:  # noqa: BLE001 - a page mid-navigation has no press record
        return
    if spot:
        session.vnc_point = spot


class Session:
    """The one browser a job keeps, so a lost page or a dead browser does not end the run.

    A page that closed inside a live browser is replaced by a fresh context and page, with the cookies and the user agent
    this job already had, on the same URL. A browser that died is started again with the same launch settings, at most
    `MAX_RELAUNCHES` times per job. The frames follow the current page, so the panel comes back on its own.
    """

    def __init__(self, launch: dict, url: str, start: float, rng: random.Random, frames: bool = False,
                 cookie_header: str = "", user_agent: str = ""):
        self.launch = launch
        self.url = url
        self.start = start
        self.rng = rng
        self.frames = frames
        self.user_agent = user_agent
        self.browser = None
        self.context = None
        self.page = None
        self.cookies = parse_cookie_header(cookie_header, urlparse(url).hostname or "")
        self.relaunches = 0
        self.reopens = 0
        self.browser_gone = False
        self.over = False
        self.on_response = None
        # The owner's press on the shared screen, kept the moment the page shows it, so a reopen never loses his spot.
        self.vnc_point: dict | None = None

    @property
    def live(self) -> bool:
        """The owner is watching this page (a calibration session): it is never closed under his hand."""
        return bool(JOB.get("calibrate"))

    async def open_page(self) -> None:
        """A fresh context and page in the current browser, with the cookies and user agent this job already had."""
        context_args: dict = {"service_workers": "allow"} if JOB.get("generic") else {}
        if self.user_agent:
            context_args["user_agent"] = self.user_agent
        # The page viewport the working script uses. A page sees it, and it is the size its tick box was found at. A generic
        # capture keeps the window's own size: its ranking is about answers, not about a click.
        if not JOB.get("generic"):
            context_args["viewport"] = {"width": CHALLENGE_VIEWPORT[0], "height": CHALLENGE_VIEWPORT[1]}
        self.context = await self.browser.new_context(**context_args)
        if self.cookies:
            try:
                await self.context.add_cookies(self.cookies)
                log(
                    f"restored {len(self.cookies)} cookie(s) from the saved clearance "
                    f"(user agent {'replayed' if self.user_agent else 'default'})"
                )
            except Exception:  # noqa: BLE001 - a cookie this browser refuses is not a reason to stop
                pass
        # The NopeCHA addon solves the image challenge a headed browser can meet, but it must hold the key before the
        # challenge page is opened. A failed setup is logged and never stops the capture.
        addon_ready = os.path.isfile(os.path.join(nopecha_path(), "manifest.json"))
        if nopecha_configured() and addon_ready:
            try:
                nopecha = await setup_nopecha(self.context)
                emit({"type": "nopecha", **nopecha})
            except Exception as e:  # noqa: BLE001
                log(f"nopecha setup failed: {type(e).__name__}: {e}")
                emit({"type": "nopecha", "loaded": False, "detail": f"setup failed: {str(e).splitlines()[0][:160]}"})
        else:
            detail = (
                "NOPECHA_KEY is not set"
                if not nopecha_configured()
                else f"no manifest.json in {nopecha_path()}"
            )
            log(f"nopecha: not loaded ({detail})")
            emit({"type": "nopecha", "loaded": False, "detail": detail})

        self.page = await self.context.new_page()
        # A fresh page starts with no close behind it, and the close of this page is news from the first moment.
        PAGE_CLOSED[0] = ""
        LOST_PAGE[0] = ""
        watch_page_close(self.page)
        emit_browser_started()
        await install_pointer(self.page)
        if self.on_response is not None:
            self.page.on("response", lambda r: asyncio.create_task(self.on_response(r)))
            if JOB.get("generic"):
                # Page code in a worker or a service worker makes requests the document never sees: take them too.
                self.context.on("response", lambda r: asyncio.create_task(self.on_response(r)))

    async def remember_cookies(self) -> None:
        """Keep this context's cookies, so a fresh page continues where the closed one was."""
        try:
            found = await self.context.cookies()
        except Exception:  # noqa: BLE001 - a closed context has no cookies to read
            return
        if found:
            self.cookies = found

    async def drop_context(self) -> None:
        """Close the closed page's context, so the job never holds two."""
        try:
            await self.context.close()
        except Exception:  # noqa: BLE001 - a context that is already gone needs no close
            pass
        self.context = None
        self.page = None

    async def recover(self, reason: str) -> bool:
        """Name what went away, then open a fresh page (or relaunch the browser). False when this job is done."""
        loss = await page_loss(self.page, self.context, self.browser, reason)
        emit(loss["event"])
        log(loss["sentence"])
        self.browser_gone = loss["what"] == "browser"
        if self.browser_gone:
            if self.relaunches >= MAX_RELAUNCHES:
                log(f"no more browsers for this job: {self.relaunches} relaunch(es) already (the cap)")
                self.over = True
                return False
            self.relaunches += 1
            RELAUNCHES[0] = self.relaunches
            emit({
                "type": "recovery",
                "mode": "relaunch",
                "relaunches": self.relaunches,
                "reopens": self.reopens,
                "cap": MAX_RELAUNCHES,
                "url": mask_url(self.url),
            })
            log(
                f"launching the browser again ({self.relaunches} of {MAX_RELAUNCHES} for this job), the same settings, "
                f"back to {mask_url(self.url)}"
            )
            return True
        if self.reopens >= MAX_REOPENS:
            log(f"no more pages for this job: {self.reopens} fresh page(s) already (the cap)")
            self.over = True
            return False
        await self.remember_cookies()
        # The owner's press on the shared screen is kept before the old page is dropped: his spot is not lost.
        if self.live and self.vnc_point:
            emit({
                "type": "calibrate",
                "phase": "clicked",
                "url": safe_url(self.page) or self.url,
                "purpose": str(JOB.get("calibrate") or "challenge"),
                "point": self.vnc_point,
                "source": "vnc",
            })
            log("the spot the owner pressed on the shared screen is kept for this host, across the reopened page")
            self.vnc_point = None
        self.reopens += 1
        REOPENS[0] = self.reopens
        emit({
            "type": "recovery",
            "mode": "reopen",
            "relaunches": self.relaunches,
            "reopens": self.reopens,
            "cap": MAX_REOPENS,
            "url": mask_url(self.url),
        })
        await self.drop_context()
        log(f"opening a fresh page in the same browser ({self.reopens} of {MAX_REOPENS}) at {mask_url(self.url)}")
        return True

    async def attempt(self, requests: list[dict], budget_s: float, settle_ms: int, click_text: list[str]) -> dict:
        """Load, solve, listen, and return the attempt data. Raises `PageClosed` when the page went away."""
        try:
            return await watch_page(
                self.page, self.context, self.url, self.start, requests, budget_s, settle_ms, click_text, self.rng,
                play=self.frames, frames=self.frames,
            )
        except PageClosed:
            raise
        except Exception as e:  # noqa: BLE001 - a broken page names its stage instead of killing the process
            # When the page is gone, that is the reason: the error under it is only a symptom (a goto or a click on a
            # graph that no longer exists says "Invalid url" or "Mouse.click", and neither names the close).
            if await closed_just_after(self.page):
                raise PageClosed(page_gone_reason()) from e
            reason = f"{type(e).__name__}: {str(e).splitlines()[0][:200]}"
            emit_stage("extraction", safe_url(self.page) or self.url, reason)
            log(f"stage extraction ({self.url}): {reason}")
            return attempt_failure(self.page, requests, self.start, reason, "extraction", self.url)

    async def hold_page(self) -> None:
        """Keep the page open for the owner after a live attempt ends, so his click on the shared screen still counts."""
        total = hold_seconds()
        if total <= 0 or not page_alive(self.page):
            return
        emit({"type": "calibrate", "phase": "holding", "url": safe_url(self.page), "seconds": int(total)})
        log(f"the page stays open {int(total)} s for the owner: a click on the shared screen still counts")
        try:
            await install_press_events(self.page)
        except Exception:  # noqa: BLE001 - a page mid-navigation takes no listener, and the hold still runs
            pass
        end = time.monotonic() + total
        while time.monotonic() < end:
            if not page_alive(self.page):
                log("the page closed while it was held open for the owner")
                return
            # A click from the frame page still goes into the page while it is held.
            if pending_click():
                await poll_admin_click(self.page, str(JOB.get("calibrate") or "challenge"))
            _note, spot = await press_spot(self.page)
            if spot:
                emit({
                    "type": "calibrate",
                    "phase": "clicked",
                    "url": safe_url(self.page),
                    "purpose": str(JOB.get("calibrate") or "challenge"),
                    "point": spot,
                    "source": "vnc",
                })
                log(
                    f"the owner pressed the shared screen after the session ended: {spot['x']:.3f}, {spot['y']:.3f} "
                    "of the page is kept for this host"
                )
                return
            await asyncio.sleep(0.5)


async def press_spot(page) -> tuple[str, dict | None]:
    """The last real press the page saw, and the spot it landed on as a fraction of the page.

    A live calibration is the one place where a person presses the page himself, through VNC. Those presses are real
    to the browser, so the same listener the window-system press uses records them. A press inside the challenge frame
    is moved onto the page with that frame's own rectangle, because the saved spot is a fraction of the page and that
    is the space every later press uses.
    """
    width = height = 0.0
    try:
        width, height = await _viewport(page)
    except Exception:  # noqa: BLE001 - a page mid-navigation reports no size
        pass

    def fraction(x: float, y: float) -> dict | None:
        if not width or not height or not (0.0 <= x <= width and 0.0 <= y <= height):
            return None
        return {"x": round(x / width, 4), "y": round(y / height, 4), "width": int(width), "height": int(height)}

    frames: list[str] = []
    top: list[str] = []
    spot: dict | None = None
    for place in _child_frames(page)[:8]:
        try:
            found = await place.evaluate("() => window.__riftPressEvents || []")
        except Exception:  # noqa: BLE001 - a frame that went away took its record with it
            continue
        if not isinstance(found, list):
            continue
        seen = [item for item in found if isinstance(item, dict)]
        if not seen:
            continue
        frames.append(event_summary(seen))
        if spot is not None:
            continue
        for item in reversed(seen):
            if not item.get("trusted") or item.get("type") not in ("mousedown", "click"):
                continue
            try:
                handle = await place.frame_element()
                box = await handle.bounding_box()
            except Exception:  # noqa: BLE001 - a detached frame has no box
                box = None
            if not box:
                continue
            spot = fraction(
                float(item.get("x") or 0) + float(box.get("x") or 0),
                float(item.get("y") or 0) + float(box.get("y") or 0),
            )
            if spot:
                break
    try:
        found = await page.evaluate("() => window.__riftPressEvents || []")
    except Exception:  # noqa: BLE001 - a closed page has no record
        found = None
    if isinstance(found, list):
        seen = [item for item in found if isinstance(item, dict)]
        if seen:
            top.append(event_summary(seen))
            if spot is None:
                for item in reversed(seen):
                    if not item.get("trusted") or item.get("type") not in ("mousedown", "click"):
                        continue
                    spot = fraction(float(item.get("x") or 0), float(item.get("y") or 0))
                    if spot:
                        break
    if frames:
        return f"a trusted press reached the challenge frame ({frames[-1]})", spot
    if top:
        return f"no trusted press reached the challenge frame; the page saw {top[-1]}", spot
    return "no trusted press reached the page", spot


async def run_attempt(
    launch: dict, url: str, budget_s: float, settle_ms: int, click_text: list[str], rng: random.Random,
    frames: bool = False, cookie_header: str = "", user_agent: str = "",
) -> dict:
    """One job's browser: load, solve the challenge, wait for media. A lost page or browser does not end the run."""
    from camoufox.async_api import AsyncCamoufox

    start = time.monotonic()
    requests: list[dict] = []

    generic = bool(JOB.get("generic"))
    # Both listeners (page and context) can report the same response: the set is checked before any await, so one request
    # is never recorded twice.
    seen_urls: set[str] = set()

    async def handle_response(response) -> None:
        request = response.request
        target = request.url
        if target in seen_urls:
            return
        seen_urls.add(target)
        # A normal capture keeps the media requests only. The generic engine keeps the whole session: every request, with
        # its content type and its real size, so it can rank what the page asked for on a host it has never seen.
        if generic:
            if len(requests) >= GENERIC_MAX_REQUESTS:
                return
        elif not MEDIA_RE.search(target):
            return
        headers = dict(response.headers)
        info = {
            "type": "request",
            "url": target,
            "method": request.method,
            "status": response.status,
            "resourceType": request.resource_type,
            "requestHeaders": dict(request.headers),
            "responseHeaders": headers,
            "at": now_ms(start),
        }
        content_type = (headers.get("content-type") or headers.get("Content-Type") or "").split(";")[0].strip()
        if content_type:
            info["contentType"] = content_type
        try:
            declared = int(headers.get("content-length") or 0)
        except ValueError:
            declared = 0
        if declared:
            info["bytes"] = declared
        if generic:
            redirect = request.redirected_from
            if redirect is not None:
                info["redirectedFrom"] = redirect.url
        playlist = PLAYLIST_RE.search(target) or (
            generic and ("mpegurl" in content_type.lower() or "dash+xml" in content_type.lower())
        )
        if playlist:
            try:
                body = (await response.text())[:MAX_BODY]
                info["body"] = body
                if not declared:
                    info["bytes"] = len(body)
            except Exception:
                pass
        requests.append(info)

    session = Session(launch, url, start, rng, frames, cookie_header, user_agent)
    session.on_response = handle_response
    RELAUNCHES[0] = 0
    REOPENS[0] = 0
    LOST_PAGE[0] = ""
    while True:
        # One pass per browser: a browser that died is started again here, with the same launch settings.
        async with AsyncCamoufox(**launch) as browser:
            session.browser = browser
            while True:
                # One pass per page in this browser: a page that closed is replaced, and the run goes on from its URL.
                stop_frames = asyncio.Event()
                frame_task = None
                try:
                    await session.open_page()
                    if frames:
                        frame_task = asyncio.create_task(pump_frames(session.page, stop_frames, session))
                    try:
                        result = await session.attempt(requests, budget_s, settle_ms, click_text)
                        if session.live:
                            # The owner is watching: the page is held open for him, never closed under his hand.
                            await session.hold_page()
                        return result
                    except PageClosed as e:
                        reason = str(e) or page_gone_reason()
                        if not await session.recover(reason):
                            emit_stage("extraction", safe_url(session.page) or url, reason)
                            emit({"type": "error", "message": reason})
                            log(f"stage extraction ({url}): {reason}")
                            return attempt_failure(session.page, requests, start, reason, "extraction", url)
                        if session.browser_gone:
                            break  # out of this browser: the next pass launches one again
                        continue   # the browser is up: a fresh page carries on with the same run
                finally:
                    stop_frames.set()
                    if frame_task is not None:
                        await frame_task
            if session.over:
                break
    return attempt_failure(None, requests, start, LOST_PAGE[0] or "the page was never captured", "extraction", url)

def attempt_failure(page, requests: list[dict], start: float, reason: str, stage: str, url: str) -> dict:
    """A failed attempt with a named stage: same shape as a good one, so the caller never needs a special case."""
    return {
        "requests": requests,
        "finalUrl": safe_url(page) or url,
        "title": "",
        "html": "",
        "challenge": "unknown",
        "userAgent": "",
        "cookies": "",
        "reason": reason,
        "media": len(requests),
        "bodyText": "",
        "challengeClicked": False,
        "stage": {"stage": stage, "url": url, "reason": reason},
        "seconds": round(time.monotonic() - start, 1),
    }


async def start_video(page) -> bool:
    """Ask the page's own video element to play. True when there was one. Never raises."""
    try:
        return bool(
            await page.evaluate(
                "() => { const v = document.querySelector('video'); if (!v) return false;"
                " v.muted = true; const p = v.play(); if (p && p.catch) p.catch(() => {}); return true; }"
            )
        )
    except Exception:  # noqa: BLE001 - a page without a video, or a page mid-navigation
        return False


async def generic_session(page, requests: list[dict], seconds: float, rng: random.Random) -> None:
    """Record the whole play session for the generic engine: start the video, then keep the pointer alive and listening.

    A page that plays through a blob url asks for the segments from its own code, one after the other, and the requests keep
    coming for as long as the video runs. Stopping at the first media request would keep only the first seconds.
    """
    began = time.monotonic()
    playing = await start_video(page)
    log(
        f"generic capture: {'the video is playing' if playing else 'no video element to start'}; "
        f"recording {int(max(1.0, seconds))} s of the session"
    )
    end = began + max(1.0, seconds)
    while time.monotonic() < end:
        await human_idle(page, rng)
        await asyncio.sleep(rng.uniform(0.6, 1.2))
    log(f"generic capture: {len(requests)} request(s) recorded in {round(time.monotonic() - began, 1)} s")


async def watch_page(
    page, context, url: str, start: float, requests: list[dict], budget_s: float, settle_ms: int,
    click_text: list[str], rng: random.Random, play: bool = False, frames: bool = False,
) -> dict:
    """Load, solve, listen for media, and return the attempt data (frames are pumped around this call).

    The navigation is bounded by the attempt's own budget and never waits for the `load` event: a challenge page never fires
    it. Instead the page must show a positive sign (a player, a direct file link, or a challenge widget) within a short
    bound, and a page with none of those ends the attempt with a named stage.
    """
    started = time.monotonic()
    nav_ms = int(max(3.0, min(60.0, budget_s)) * 1000)
    response = None
    try:
        response = await page.goto(url, wait_until="domcontentloaded", timeout=nav_ms)
    except Exception as e:  # noqa: BLE001 - a nav timeout is a reason, not a crash
        # A page that closed under the navigation is named as closed: the protocol error under it only says "Invalid url".
        reason = (
            page_gone_reason()
            if await closed_just_after(page)
            else f"navigation failed after {round(time.monotonic() - started, 1)} s: {str(e).splitlines()[0][:200]}"
        )
        emit_stage("nav", url, reason)
        log(f"stage nav ({url}): {reason}")
        return attempt_failure(page, requests, started, reason, "nav", url)
    log(f"loaded {page.url}")
    await place_pointer(page)
    # The first picture of the page: the panel shows the site, not an empty box, even while it still loads.
    if frames:
        await emit_frame(page, "open")

    deadline = time.monotonic() + budget_s
    # The answer is checked before anything is extracted. A 403, a `cf-mitigated: challenge` header or a Cloudflare
    # challenge page means the same thing on every page — this video host, a host link page, the source URL — and the same
    # handler clears it: one shared challenge path with its measured box, its 5 s cadence and its retries. A new host that
    # shows a Turnstile needs no adapter of its own, and a block is never left to fail later as an empty capture.
    state, click_reason = "none", ""
    blocked = await blocked_answer(page, response)
    if blocked:
        log(f"the page answered with a block ({blocked}): the challenge handler runs before any extraction")
        state, click_reason, _how, _secs = await solve_challenge(page, rng, deadline)
        log(f"the challenge {state} ({click_reason or 'no reason given'}); the page is read from here")
    # A positive content signal, bounded by the budget: an empty page must not eat the whole attempt.
    content_budget = min(CONTENT_SIGNAL_MAX_S, max(1.0, deadline - time.monotonic()))
    # The click the owner saved for this host and page goes down first, before any automatic attempt and before any
    # hand-off: one saved click that matches must never cost him a second wait.
    signal, waited = "", 0.0
    saved_point = JOB.get("calibration") or {}
    # A source call never puts the point down here: it waits for its own attempt to fail (see solve_challenge). A live
    # calibration session never replays it either: the stored point is exactly what the admin is there to replace.
    if (
        saved_point.get("purpose") in ("challenge", "extract")
        and not JOB.get("calibrationAfter")
        and not JOB.get("calibrate")
        and await apply_point(page, saved_point)
    ):
        signal, waited = await wait_for_content(page, min(10.0, content_budget), rng)
        if signal:
            # The purpose the owner saved it for, not a guess: a row and the self check both read this.
            emit({"type": "calibration", "used": saved_point.get("purpose"), "url": page.url})
            log(f"the saved click opened the page after {waited} s: no automatic attempt, no hand-off")
    if not signal:
        # The hand moves between two looks here, from the first moment the page is interactive.
        signal, waited = await wait_for_content(page, content_budget, rng)
    if not signal:
        # A bare page with no player and no challenge can still be one the owner opens with a click. A real job asks him
        # before it gives up; a capture with no handoff (self check, test mode) keeps the old, fast answer.
        if JOB.get("handoffMs") and not JOB.get("calibrate"):
            emit_stage("extraction", page.url, "page had no player and no challenge: waiting for your click")
            log(f"stage extraction ({page.url}): no content signal after {waited} s, asking the owner for a click")
            state = await handoff(page, requests, rng, state)
            if not requests:
                reason = "page had no player and no challenge"
                emit_stage("extraction", page.url, reason)
                log(f"stage extraction ({page.url}): {reason} after the handoff")
                return attempt_failure(page, requests, started, reason, "extraction", page.url)
            signal = "clicked by hand"
        elif JOB.get("generic"):
            # A page with no player and no challenge can still ask for a stream later, from its own code: the generic
            # engine records the session and says what it saw. It never waits for the owner here.
            log(f"generic capture: no content signal after {waited} s; recording the session anyway")
            signal = ""
        else:
            reason = "page had no player and no challenge"
            emit_stage("extraction", page.url, reason)
            log(f"stage extraction ({page.url}): {reason} after {waited} s")
            return attempt_failure(page, requests, started, reason, "extraction", page.url)
    log(f"content signal: {signal} after {waited} s")
    if not blocked:
        # No block on the answer: the same handler still runs, because a challenge page can be mounted without a status.
        state, click_reason, _how, _secs = await solve_challenge(page, rng, deadline)

    await click_texts(page, click_text)
    if frames:
        # After a click the page repaints: wait for that paint before the shot.
        await emit_frame(page, "click")
    if play:
        # Test mode only: start the video so the live frames really change (a paused poster would look identical).
        try:
            await page.evaluate(
                "() => { const v = document.querySelector('video'); if (v) { v.muted = true; v.play().catch(() => {}); } }"
            )
        except Exception:  # noqa: BLE001 - no video element on the page
            pass

    # Keep listening for a media request: players start on a timer, on a click, or after an ad.
    media_deadline = min(deadline, time.monotonic() + max(8.0, settle_ms / 1000 + 8))
    while time.monotonic() < media_deadline:
        if requests and (time.monotonic() - start) - requests[-1].get("at", 0) / 1000 > settle_ms / 1000:
            break
        await human_idle(page, rng)
        await asyncio.sleep(rng.uniform(0.5, 1.2))

    # The generic engine takes the session as a whole: the page plays on and every request it makes is kept. `playMs` is
    # milliseconds from the Node side; the default here is already in seconds.
    if JOB.get("generic"):
        wanted = float(JOB.get("playMs") or 0) / 1000.0
        await generic_session(page, requests, wanted if wanted > 0 else GENERIC_PLAY_S, rng)

    # No media request: a saved extraction click, a live one, or nothing. Both get the same extra wait afterwards.
    if not requests:
        saved = JOB.get("calibration") or {}
        if saved.get("purpose") == "extract" and not JOB.get("calibrationAfter") and not JOB.get("calibrate"):
            if await apply_point(page, saved):
                emit({"type": "calibration", "used": "extract", "url": page.url})
                await extra_media_wait(page, requests, (settle_ms / 1000) + 12, rng)
        elif JOB.get("calibrate") == "extract":
            if await live_click(page, rng, deadline, "extract") == "admin":
                await extra_media_wait(page, requests, (settle_ms / 1000) + 12, rng)

    # A real job that is stuck: pause on this page and let the owner click. The same page goes on afterwards.
    if not requests and not JOB.get("calibrate"):
        state = await handoff(page, requests, rng, state)

    try:
        html = (await page.content())[:MAX_HTML]
    except Exception:
        html = ""
    cookies = "; ".join(f"{c['name']}={c['value']}" for c in await context.cookies())
    try:
        user_agent = await page.evaluate("() => navigator.userAgent")
    except Exception:
        user_agent = ""

    try:
        body_text = (await page.evaluate("() => document.body ? document.body.innerText : ''"))[:MAX_BODY]
    except Exception:
        body_text = ""
    media = len(requests)
    if media:
        reason = f"{media} media request(s), challenge {state}"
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
        "media": media,
        "bodyText": body_text,
        "challengeClicked": reason.startswith("clicked"),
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


async def wait_challenge_cleared(page, seconds: float) -> bool:
    """Give a managed challenge time to pass on its own. True when the challenge page is gone."""
    end = time.monotonic() + max(0.0, seconds)
    while time.monotonic() < end:
        if not await challenge_present(page):
            return True
        await asyncio.sleep(1.0)
    return not await challenge_present(page)


async def watch_self_clear(page, rng: random.Random, seconds: float) -> tuple[bool, str]:
    """Wait for a managed challenge to clear itself, with the hand moving and the spinner watched.

    A managed challenge usually passes once its own JavaScript has run, but a spinner page can grow a tick box at any
    moment. The pointer keeps drifting, the spinner's motion is sampled, and the wait ends as soon as the page is clear
    or a real tick box is measurable, so the click path takes the box at once instead of after a fixed sleep.
    Returns (cleared, last motion reading).
    """
    end = time.monotonic() + max(0.0, seconds)
    motion = "unknown"
    next_sample = time.monotonic()
    while time.monotonic() < end:
        if await challenge_gone(page):
            return True, motion
        if await widget_point(page) is not None:
            return False, motion
        if time.monotonic() >= next_sample:
            motion = (await spinner_motion(page))["state"]
            next_sample = time.monotonic() + SPINNER_SAMPLE_EVERY_S
        await drift(page, rng)
        await asyncio.sleep(rng.uniform(0.2, 0.6))
    return await challenge_gone(page), motion


def looks_like_json(text: str) -> bool:
    head = (text or "").lstrip()[:1]
    return head in ("{", "[")


def browser_died_hard(error: Exception) -> bool:
    """Did the browser itself die (crash, SIGKILL, out of memory)?

    A retry after that only doubles the memory the first one lost, so the sidecar stops and says so instead of starting a
    second browser on the box that just failed. A navigation timeout or a challenge that stayed up is retried.
    """
    text = f"{type(error).__name__}: {error}".lower()
    marks = (
        "targetclosed",
        "target closed",
        "crashed",
        "sigkill",
        "signal 9",
        "out of memory",
        "browser has been closed",
        "has been closed",
        "browser closed",
    )
    return any(mark in text for mark in marks)


async def navigate_endpoint(page, target: str, rng: random.Random, deadline: float) -> dict:
    """Ask one endpoint for its answer: the exact URL, path and query included.

    A WAF can answer the endpoint with a redirect to the site root and a challenge there. The root is never treated as the
    answer: the endpoint URL is kept, and it is requested again once the page is cleared.
    """
    short = mask_url(target)
    if not page_alive(page):
        raise PageClosed(page_gone_reason())
    before = page.url
    response = await page.goto(target, wait_until="domcontentloaded", timeout=45_000)
    landed = page.url
    if landed.rstrip("/") != target.rstrip("/"):
        log(f"the endpoint {short} sent the browser to {mask_url(landed)}; the endpoint is kept")
    status = response.status if response else 0
    content_type = (response.headers.get("content-type") if response else "") or ""
    text = await page.evaluate("() => (document.body ? document.body.innerText : '')")
    if looks_like_json(text) or (200 <= status < 300 and "json" in content_type.lower()):
        return {"url": target, "status": status, "body": text[:MAX_BODY], "type": content_type}

    if await challenge_present(page):
        # Which Cloudflare page is this? A tick box can be clicked; a spinner-only interstitial can only clear itself.
        kind = await challenge_kind(page)
        note = challenge_note(kind)
        log(f"{short}: challenge page — {note}")
        emit({"type": "challenge", "state": "unsolved", "kind": kind, "note": note, "seconds": 0})
        click_ms = int(JOB.get("challengeClickMs") or CHALLENGE_CLICK_MS_DEFAULT)
        challenge_started = time.monotonic()
        # A managed challenge often passes by itself once its JavaScript has run: watch it before clicking anything. The
        # hand moves and the spinner is sampled, and a tick box that appears ends the wait so the click path takes it.
        cleared, motion = await watch_self_clear(
            page, rng, min(SELF_CLEAR_WAIT_S, max(0.0, deadline - time.monotonic()))
        )
        if cleared:
            log(f"{short}: the challenge cleared itself; asking the endpoint again (spinner {motion})")
            # The row and /admin/test get the case and the seconds, even when no click was ever needed.
            emit(
                {
                    "type": "challenge",
                    "state": "solved",
                    "how": "itself",
                    "seconds": round(time.monotonic() - challenge_started, 1),
                    "kind": kind,
                    "note": note,
                }
            )
        else:
            state, reason = "unsolved", ""
            # The browser's humanizer tries first: a saved click if the owner left one, then several clicks of its own
            # with human gaps, a move around, a watch, and a second round while budget is left. The owner's click in the
            # live frame is the fallback, not the first thing a job asks for. A spinner-only page gets no card at all:
            # there is nothing to click, so the wait runs to the whole budget.
            log(f"{short} answered with a challenge (HTTP {status}): the browser's humanizer takes it")
            state, reason, _how, _secs = await solve_challenge(page, rng, deadline, click_ms)
            log(f"{short}: challenge {state} ({reason or 'no click needed'})")
            if state == "unsolved" and kind == "widget" and JOB.get("handoffMs") and not JOB.get("calibrate"):
                log(f"{short}: the browser could not clear it; asking the owner for one click")
                await handoff(page, [], rng, "unsolved")
                state = "solved" if not await challenge_present(page) else "unsolved"
        # A page that closed during the challenge is named here: its next request would only fail with a protocol error.
        if not page_alive(page):
            raise PageClosed(page_gone_reason())
        # The endpoint is asked again, never the root the challenge bounced us to.
        if page.url.rstrip("/") != target.rstrip("/"):
            log(f"{short}: back to the endpoint, not {mask_url(page.url)}")
        response = await page.goto(target, wait_until="domcontentloaded", timeout=45_000)
        status = response.status if response else 0
        content_type = (response.headers.get("content-type") if response else "") or ""
        text = await page.evaluate("() => (document.body ? document.body.innerText : '')")
        if looks_like_json(text) or (200 <= status < 300 and "json" in content_type.lower()):
            return {"url": target, "status": status, "body": text[:MAX_BODY], "type": content_type}
        log(f"{short}: the endpoint answered HTTP {status} ({content_type or 'no type'}) after the challenge")

    # Not JSON in the document: ask again from inside the cleared page (same cookies and clearance), from the endpoint.
    if page.url.rstrip("/") != before.rstrip("/"):
        log(f"{short}: asking the endpoint from the page at {mask_url(page.url)}")
    try:
        results = await page.evaluate(FETCH_SAME_ORIGIN_JS, [[target], page.url])
        item = results[0]
    except Exception as e:  # noqa: BLE001
        return {"url": target, "status": 0, "body": f"{type(e).__name__}: {e}", "type": ""}
    # The answer is checked before it is read: a 403 or a 503 means the block is still up, so the same challenge handler
    # runs and the endpoint is asked again. A blocked source never fails at extraction time without one more attempt.
    try:
        answer_status = int(item.get("status") or 0)
    except (TypeError, ValueError, AttributeError):
        answer_status = 0
    if answer_status in (403, 503) and time.monotonic() < deadline:
        log(f"{short}: the answer is HTTP {answer_status}: the challenge handler runs before it is read")
        state, reason, _how, _secs = await solve_challenge(
            page, rng, deadline, int(JOB.get("challengeClickMs") or CHALLENGE_CLICK_MS_DEFAULT)
        )
        log(f"{short}: challenge {state} ({reason or 'no click needed'}) after HTTP {answer_status}")
        if not page_alive(page):
            raise PageClosed(page_gone_reason())
        try:
            results = await page.evaluate(FETCH_SAME_ORIGIN_JS, [[target], page.url])
            item = results[0]
        except Exception as e:  # noqa: BLE001
            return {"url": target, "status": 0, "body": f"{type(e).__name__}: {e}", "type": ""}
    item["strategy"] = "same-context"
    return item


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
    user_agent: str = "",
    deadline_ms: int = 0,
    frames: bool = False,
) -> int:
    """Source API mode: open the exact endpoint, pass the challenge, then ask the endpoint again for its answer.

    The browser is never parked on the origin root: `urls[0]` is the endpoint (path and query included), a redirect to the
    root is only the challenge's address, and the endpoint is requested again once the page is clear.
    """
    global API_ENDPOINT
    from camoufox.async_api import AsyncCamoufox

    # The row, the waiting card and every frame show this endpoint, masked, whatever the page does on the way.
    API_ENDPOINT = mask_url(urls[0]) if urls else ""

    # The whole link call has one budget (deadline_ms, the source challenge budget). Attempts split what is left of it,
    # so a blocked challenge answers in seconds and never multiplies the wait by the number of attempts.
    hard_end = time.monotonic() + max(4.0, (deadline_ms or timeout_ms) / 1000.0)
    # The last thing that went wrong, so a run that never answered says why instead of only "never returned JSON".
    last_failure = ""
    for n in range(1, attempts + 1):
        page = None
        left = hard_end - time.monotonic()
        if left <= 1.0:
            log("api attempts stopped: the challenge budget ran out")
            break
        # The attempts split what is left of the whole budget: one attempt on a spinner-only interstitial may use all of
        # it (up to the 90 s clamp on the Node side), three attempts get a third each.
        budget_s = max(6.0, left / (attempts - n + 1))
        log(f"api attempt {n}/{attempts} ({int(budget_s)} s, fresh context)")
        try:
            async with AsyncCamoufox(**launch) as browser:
                # The same page viewport the working script uses: the source page's tick box is found at that size.
                api_context: dict = {"viewport": {"width": CHALLENGE_VIEWPORT[0], "height": CHALLENGE_VIEWPORT[1]}}
                if user_agent:
                    api_context["user_agent"] = user_agent
                context = await browser.new_context(**api_context)
                cookies = parse_cookie_header(cookie_header, urlparse(origin_url).hostname or "")
                if cookies:
                    await context.add_cookies(cookies)
                    log(f"restored {len(cookies)} cookie(s) from the saved clearance")
                # NopeCHA is for the other captchas (hCaptcha, reCAPTCHA on the video hosts). The Cloudflare challenge on
                # this endpoint is passed by the browser's humanizer, so the addon is not in this browser at all, and the
                # row says so in plain words instead of blaming a missing addon.
                emit(
                    {
                        "type": "nopecha",
                        "loaded": False,
                        "skipped": True,
                        "detail": "the cloudflare challenge here is handled by the browser's humanizer",
                    }
                )
                log("nopecha: not used on the source endpoint (the humanizer passes the cloudflare challenge)")
                page = await context.new_page()
                PAGE_CLOSED[0] = ""
                watch_page_close(page)
                emit_browser_started()
                await install_pointer(page)
                # The source step is watched too: the owner sees the page the API call really lands on. The pump stops
                # by itself when this page closes, so a finished attempt leaves no frame task behind.
                if frames:
                    asyncio.create_task(pump_frames(page, asyncio.Event()))
                await place_pointer(page)
                # The pointer starts moving here, before the page even finishes loading its challenge.
                await drift(page, rng)
                results: list[dict] = []
                state, reason = "none", ""
                api_deadline = min(hard_end, time.monotonic() + budget_s)
                for name in strategies or ["navigate"]:
                    if name == "navigate":
                        log(f"strategy 1: navigate the tab to the endpoint {API_ENDPOINT}")
                        data = []
                        for target in urls:
                            item = await navigate_endpoint(page, target, rng, api_deadline)
                            item["strategy"] = "navigate"
                            data.append(item)
                        worked, reason = judge_api_answer(data)
                        results = data
                        state = "solved" if worked else "unsolved"
                    elif name == "same-context":
                        log(f"strategy 2: in-page fetch from the page at {mask_url(page.url)}")
                        data = await page.evaluate(FETCH_SAME_ORIGIN_JS, [urls, page.url])
                        for item in data:
                            item["strategy"] = "same-context"
                        worked, reason = judge_api_answer(data)
                        results = data
                        state = "solved" if worked else "unsolved"
                    else:
                        worked, reason = False, f"unknown strategy {name}"
                        log(f"strategy {name}: {reason}")
                        continue
                    emit({"type": "strategy", "name": name, "outcome": reason})
                    log(f"strategy {name}: {reason}")
                    if worked:
                        break

                # Only the source origin's cookies: the NopeCHA setup tab has its own, and they do not belong here.
                origin_host = urlparse(origin_url).hostname or ""
                cookies = "; ".join(
                    f"{c['name']}={c['value']}"
                    for c in await context.cookies()
                    if origin_host and (c.get("domain") or "").lstrip(".").endswith(origin_host)
                )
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
        except PageClosed as e:
            last_failure = str(e) or page_gone_reason()
            log(f"api attempt {n} failed: {last_failure}")
        except Exception as e:  # noqa: BLE001
            # A gone page is the reason; the error under it is only a symptom of the page being gone.
            gone = page is not None and await closed_just_after(page)
            last_failure = page_gone_reason() if gone else f"{type(e).__name__}: {str(e).splitlines()[0][:200]}"
            log(f"api attempt {n} failed: {last_failure}")
            if gone:
                continue
            if browser_died_hard(e):
                log("not retrying: the browser was killed (SIGKILL — out of memory); a second browser would die the same way")
                emit(
                    {
                        "type": "error",
                        "message": "the browser was killed before the source endpoint answered; not retried: a second "
                        + f"browser would need the same memory again: {type(e).__name__}: {str(e).splitlines()[0][:200]}",
                    }
                )
                return 1
    emit(
        {
            "type": "error",
            "message": "the source API never returned JSON from a cleared session"
            + (f": the last attempt failed with {last_failure}" if last_failure else ""),
        }
    )
    return 1


# ---------------------------------------------------------------- The catalogue page, read as a person reads it
#
# The source list is not fetched from an endpoint: it is read off the item page the site renders. That page's own script
# asks for the server list and writes each row's `/links/gos/<key>` into its go-link on hover, so the rows carry a link the
# page itself built. Nothing here calls the JSON endpoint; the caller keeps that as a hidden fallback.

CATALOGUE_RESULTS_JS = """
() => [...document.querySelectorAll('a[href^="/movie/"], a[href^="/tv/"]')]
  .map((a) => ({
    url: a.getAttribute('href') || '',
    title: (a.getAttribute('title') || a.textContent || '').trim().replace(/\\s+/g, ' '),
  }))
  .filter((r) => r.url && r.title)
  .slice(0, 60)
"""

CATALOGUE_ROWS_JS = """
() => [...document.querySelectorAll('table.movie_version')].map((t) => {
  const go = t.querySelector('a.go-link');
  const host = t.querySelector('.version-host');
  const quality = t.querySelector('.quality_tag');
  const views = t.querySelector('.version_veiws');
  return {
    version: go ? go.getAttribute('link_version') : null,
    host: host ? (host.textContent || '').trim().replace(/\\s+/g, ' ') : null,
    hostId: host ? host.getAttribute('host_id') : null,
    quality: quality ? (quality.textContent || '').trim() : null,
    views: views ? (views.textContent || '').trim().replace(/\\s+/g, ' ') : null,
    href: go ? go.getAttribute('href') : null,
  };
})
"""

CATALOGUE_HEADLINE_JS = """
() => {
  const h = document.querySelector('h1');
  return h ? (h.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 200) : '';
}
"""


def catalogue_words(text: str) -> list[str]:
    """The film's own words: lowercase letters and digits, with the words every page carries dropped."""
    return [w for w in re.findall(r"[a-z0-9]+", (text or "").lower()) if w not in CATALOGUE_STOP_WORDS]


def catalogue_year(text: str) -> int | None:
    """The year the site prints in a title, as `(2003)`, or None."""
    found = re.search(r"\((?:19|20)\d{2}\)", text or "")
    return int(found.group(0)[1:5]) if found else None


def choose_catalogue_result(results: list[dict], spec: dict) -> tuple[dict | None, float]:
    """The result the page's own search means: the same name wins, then the year, then the right kind of title.

    The year is a score and never a filter: when the site has no such year the best name is still returned with its own
    year, so the caller can compare it with the title it asked for and say the mismatch in plain words.
    """
    words = catalogue_words(str(spec.get("query") or ""))
    try:
        year = int(spec.get("year")) if spec.get("year") is not None else None
    except (TypeError, ValueError):
        year = None
    kind = str(spec.get("type") or "")
    best: dict | None = None
    best_score = -1.0
    for item in results:
        href = str(item.get("url") or "")
        title = str(item.get("title") or "")
        hay = set(catalogue_words(title))
        overlap = sum(1 for w in words if w in hay) / max(1, len(words))
        score = overlap * 100.0
        if words and all(w in hay for w in words):
            score += 60.0
        cand_year = catalogue_year(title)
        if year is not None and cand_year == year:
            score += 40.0
        elif year is not None and cand_year is not None:
            score -= 10.0
        if kind == "movie":
            score += 25.0 if "/movie/" in href else -25.0
        elif kind == "tv":
            score += 25.0 if "/tv/" in href else -25.0
        short = re.sub(r"\s*\((?:19|20)\d{2}\)", "", title).strip()
        if short and catalogue_words(short) == words:
            score += 50.0
        if score > best_score:
            best_score, best = score, item
    return best, best_score


def catalogue_episode_url(item_url: str, spec: dict) -> str:
    """A show's own page turned into the episode page, when the search returned the show."""
    try:
        parts = urlsplit(item_url)
    except Exception:  # noqa: BLE001
        return item_url
    season, episode = spec.get("season"), spec.get("episode")
    if season is None or episode is None:
        return item_url
    if re.search(r"-season-\d+-episode-\d+/?$", parts.path):
        return item_url
    found = re.match(r"^/tv/(\d+)-(.+?)/?$", parts.path)
    if not found:
        return item_url
    if re.search(r"-season-\d+-episode-\d+/?$", parts.path):
        return item_url
    path = f"/tv/{found.group(1)}/{found.group(2)}-season-{int(season)}-episode-{int(episode)}"
    return urlunsplit((parts.scheme, parts.netloc, path, "", ""))


async def fill_go_links(page) -> int:
    """Hover every source row's go-link so the page writes its own `/links/gos/<key>` into it. Returns how many filled.

    The page listens for `mouseenter` on `.propper-link[link_version=N]` and sets the href then, one row at a time. A
    second pass catches the rows whose list arrived late; a row that stays `#` is said so by the caller, never guessed.
    """
    links = page.locator("table.movie_version a.go-link")
    try:
        count = min(await links.count(), 60)
    except Exception:  # noqa: BLE001 - a page mid-navigation has no rows
        return 0
    for attempt in (1, 2):
        for i in range(count):
            try:
                current = await links.nth(i).get_attribute("href")
                if current and current.strip() not in ("", "#"):
                    continue
                await links.nth(i).hover(timeout=2500)
            except Exception:  # noqa: BLE001 - a row that cannot be hovered is read as it is
                continue
        if attempt == 1:
            await asyncio.sleep(1.2)
    filled = 0
    for i in range(count):
        try:
            href = await links.nth(i).get_attribute("href")
            if href and href.strip() not in ("", "#"):
                filled += 1
        except Exception:  # noqa: BLE001
            continue
    return filled


async def read_catalogue_rows(page) -> list[dict]:
    """Every source row the item page shows, with its gos link made absolute, and a key when the link has one."""
    try:
        raw = await page.evaluate(CATALOGUE_ROWS_JS)
    except Exception:  # noqa: BLE001 - a page mid-navigation has no rows
        raw = []
    origin = f"{urlparse(page.url).scheme}://{urlparse(page.url).netloc}"
    rows: list[dict] = []
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, dict):
            continue
        href = str(item.get("href") or "").strip()
        if href.startswith("/"):
            href = f"{origin}{href}"
        if not href.lower().startswith("http") or "/links/gos/" not in href:
            href = ""
        key = href.rstrip("/").rsplit("/links/gos/", 1)[-1].split("?")[0] if href else ""
        rows.append(
            {
                "version": item.get("version"),
                "host": str(item.get("host") or "").strip(),
                "hostId": item.get("hostId"),
                "quality": str(item.get("quality") or "").strip(),
                "views": str(item.get("views") or "").strip(),
                "href": href,
                "key": key,
            }
        )
    return rows


async def run_catalogue_main(launch: dict, spec: dict, timeout_ms: int, frames: bool = False) -> int:
    """Read the source table off the item page the site renders: search in the page, open the match, hover every row.

    The search runs here because the site's own script adds the `ds` token to `/filter`; a plain request without it is
    answered with 401. The item page is then read as it is, with the go-links the page itself fills, and the rows travel
    back with the page title so the caller can check the film it really got. Never calls the JSON endpoint.
    """
    from camoufox.async_api import AsyncCamoufox

    rng = random.Random()
    started = time.monotonic()
    hard_end = started + max(20.0, (timeout_ms or 90_000) / 1000.0)
    query = str(spec.get("query") or "").strip()
    root = str(spec.get("root") or CATALOGUE_ROOT)

    def report(stage: str, **fields) -> None:
        event = {
            "type": "catalogue",
            "stage": stage,
            "query": query,
            "year": spec.get("year"),
            "media": spec.get("type"),
            "seconds": round(time.monotonic() - started, 1),
            **fields,
        }
        emit(event)

    def no_page(reason: str) -> None:
        """A page event even when the run failed, so a caller that waits for one gets the reason, not an empty capture."""
        emit(
            {
                "type": "page",
                "finalUrl": "",
                "title": "",
                "html": f"<!-- catalogue: {reason[:300]} -->",
                "challenge": "unknown",
                "userAgent": "",
                "cookies": "",
            }
        )

    if not query:
        report("error", error="no title was given to search the catalogue for")
        return 2

    async with AsyncCamoufox(**launch) as browser:
        context = await browser.new_context()
        page = await context.new_page()
        PAGE_CLOSED[0] = ""
        watch_page_close(page)
        emit_browser_started()
        await install_pointer(page)
        if frames:
            asyncio.create_task(pump_frames(page, asyncio.Event()))
        await place_pointer(page)
        emit(
            {
                "type": "nopecha",
                "loaded": False,
                "skipped": True,
                "detail": "the catalogue page is read by the browser's humanizer, not the addon",
            }
        )
        try:
            # 1. The site's own search box, in the site's own page.
            log(f"catalogue: opening the site root {mask_url(root)}")
            response = await page.goto(root, wait_until="domcontentloaded", timeout=45_000)
            blocked = await blocked_answer(page, response)
            if blocked:
                log(f"catalogue: the root answered with a block ({blocked}): the challenge handler runs")
                await solve_challenge(page, rng, hard_end)
            await page.wait_for_selector("#search_term", timeout=15_000)
            log(f"catalogue: searching for {query!r} in the page's own search box")
            await page.fill("#search_term", query)
            await page.press("#search_term", "Enter")
            await page.wait_for_function("() => location.href.includes('/filter')", timeout=25_000)
            try:
                await page.wait_for_load_state("domcontentloaded", timeout=15_000)
            except Exception:  # noqa: BLE001 - a results page that keeps loading is still readable
                pass
            await asyncio.sleep(1.0)
            if await challenge_present(page):
                log("catalogue: the search page is a challenge: the shared handler runs")
                state, _reason, _how, _secs = await solve_challenge(page, rng, hard_end)
                log(f"catalogue: search challenge {state}")
            try:
                body_head = (await page.evaluate("() => document.body ? document.body.innerText : ''"))[:200]
            except Exception:  # noqa: BLE001
                body_head = ""
            if "unauthorized" in body_head.lower():
                # The site's own submit event adds `ds`; a search page without it is asked again from the root.
                log("catalogue: the search page said Unauthorized: searching again from the site root")
                await page.goto(root, wait_until="domcontentloaded", timeout=45_000)
                await page.wait_for_selector("#search_term", timeout=15_000)
                await page.fill("#search_term", query)
                await page.press("#search_term", "Enter")
                await page.wait_for_function("() => location.href.includes('/filter')", timeout=25_000)
                await asyncio.sleep(1.5)
            raw_results = await page.evaluate(CATALOGUE_RESULTS_JS)
            origin = f"{urlparse(page.url).scheme}://{urlparse(page.url).netloc}"
            results: list[dict] = []
            seen: set[str] = set()
            for item in raw_results if isinstance(raw_results, list) else []:
                if not isinstance(item, dict):
                    continue
                href = str(item.get("url") or "").strip()
                title = str(item.get("title") or "").strip()
                if not href or not title:
                    continue
                url = f"{origin}{href}" if href.startswith("/") else href
                if url in seen:
                    continue
                seen.add(url)
                results.append({"url": url, "title": title})
                if len(results) >= CATALOGUE_RESULT_LIMIT:
                    break
            chosen, score = choose_catalogue_result(results, spec)
            log(
                f"catalogue: {len(results)} result(s); chose {chosen['url'] if chosen else 'nothing'} "
                f"({chosen['title'] if chosen else 'no title'}, score {score:g})"
            )
            report(
                "search",
                url=page.url,
                pageTitle=await page.title(),
                results=results,
                chosen=chosen["url"] if chosen else "",
                chosenTitle=chosen["title"] if chosen else "",
                score=round(score, 1),
            )
            if not chosen:
                report("error", url=page.url, pageTitle=await page.title(), results=results,
                       error="the site's search returned no result for this title")
                no_page("the site's search returned no result for this title")
                return 1

            # 2. The item page itself, with its own source table.
            item_url = catalogue_episode_url(str(chosen["url"]), spec)
            log(f"catalogue: opening the item page {mask_url(item_url)}")
            response = await page.goto(item_url, wait_until="domcontentloaded", timeout=45_000)
            blocked = await blocked_answer(page, response)
            if blocked:
                log(f"catalogue: the item page answered with a block ({blocked}): the challenge handler runs")
                await solve_challenge(page, rng, hard_end)
                response = await page.goto(item_url, wait_until="domcontentloaded", timeout=45_000)
            try:
                await page.wait_for_selector("table.movie_version", timeout=int(CATALOGUE_ITEM_WAIT_S * 1000))
            except Exception:  # noqa: BLE001 - a page with no table is a real answer, read below
                log("catalogue: the item page shows no source table")
            filled = await fill_go_links(page)
            rows = await read_catalogue_rows(page)
            with_link = [row for row in rows if row["href"]]
            headline = ""
            try:
                headline = str(await page.evaluate(CATALOGUE_HEADLINE_JS))
            except Exception:  # noqa: BLE001
                pass
            page_title = await page.title()
            log(
                f"catalogue: {len(rows)} row(s), {len(with_link)} with a gos link ({filled} filled on hover); "
                f"page title {page_title!r}"
            )
            report(
                "item",
                url=page.url,
                pageTitle=page_title,
                headline=headline,
                results=results,
                chosen=chosen["url"],
                chosenTitle=chosen["title"],
                rows=rows,
                total=len(rows),
                filled=len(with_link),
                error="" if with_link else "no source row carried a /links/gos link",
            )
            # A page event too: the caller keeps the page it read, and a run that read a table is never an empty capture.
            try:
                html = (await page.content())[:MAX_HTML]
            except Exception:  # noqa: BLE001
                html = ""
            emit(
                {
                    "type": "page",
                    "finalUrl": page.url,
                    "title": page_title,
                    "html": html,
                    "challenge": "solved" if with_link else "unknown",
                    "userAgent": "",
                    "cookies": "",
                }
            )
            return 0 if with_link else 1
        except PageClosed as e:
            reason = str(e) or page_gone_reason()
            report("error", url=safe_url(page), error=reason)
            no_page(reason)
            return 1
        except Exception as e:  # noqa: BLE001 - a broken page names its reason instead of killing the run
            reason = f"{type(e).__name__}: {str(e).splitlines()[0][:200]}"
            log(f"catalogue: {reason}")
            report("error", url=safe_url(page), error=reason)
            no_page(reason)
            return 1


async def run_follow_main(launch: dict, url: str, timeout_ms: int, frames: bool = False) -> int:
    """Open a `/links/gos/<key>` page and follow it to the host page it redirects to.

    The page solves its own Turnstile — the same shared handler, with the same measured box and presses — and then its own
    script asks the site for the host link and navigates. The run ends when the page is on another host, and says so even
    when it never moves.
    """
    from camoufox.async_api import AsyncCamoufox

    rng = random.Random()
    started = time.monotonic()
    hard_end = started + max(15.0, (timeout_ms or 90_000) / 1000.0)
    start_host = (urlparse(url).hostname or "").lower()
    state = "none"

    async with AsyncCamoufox(**launch) as browser:
        context = await browser.new_context()
        page = await context.new_page()
        PAGE_CLOSED[0] = ""
        watch_page_close(page)
        emit_browser_started()
        await install_pointer(page)
        if frames:
            asyncio.create_task(pump_frames(page, asyncio.Event()))
        await place_pointer(page)
        final = url
        redirected = False
        try:
            log(f"follow: opening {mask_url(url)}")
            await page.goto(url, wait_until="domcontentloaded", timeout=45_000)
            await asyncio.sleep(1.0)
            solved_once = False
            while time.monotonic() < hard_end:
                current = page.url
                if current and (urlparse(current).hostname or "").lower() not in (start_host, ""):
                    final = current
                    redirected = True
                    log(f"follow: the page went to {mask_url(current)}")
                    break
                if not solved_once and (await challenge_present(page) or await challenge_kind(page) == "widget"):
                    solved_once = True
                    log("follow: a turnstile is on the redirect page: the shared challenge handler takes it")
                    state, reason, _how, _secs = await solve_challenge(page, rng, hard_end)
                    log(f"follow: challenge {state} ({reason or 'no reason given'})")
                    continue
                await asyncio.sleep(0.7)
        except PageClosed as e:
            log(f"follow: {str(e) or page_gone_reason()}")
        except Exception as e:  # noqa: BLE001
            log(f"follow: {type(e).__name__}: {str(e).splitlines()[0][:200]}")
        try:
            final = page.url or final
        except Exception:  # noqa: BLE001
            pass
        redirected = redirected or (urlparse(final).hostname or "").lower() not in (start_host, "")
        chrono = round(time.monotonic() - started, 1)
        log(f"follow: {'reached ' + mask_url(final) if redirected else 'the page never left ' + mask_url(url)} in {chrono} s")
        emit(
            {
                "type": "follow",
                "url": url,
                "finalUrl": final,
                "redirected": redirected,
                "challenge": state,
                "seconds": chrono,
            }
        )
        try:
            html = (await page.content())[:MAX_HTML]
            title = await page.title()
        except Exception:  # noqa: BLE001
            html, title = "", ""
        emit(
            {
                "type": "page",
                "finalUrl": final,
                "title": title,
                "html": html,
                "challenge": state,
                "userAgent": "",
                "cookies": "",
            }
        )
        return 0


def start_command_reader(loop) -> None:
    """Read click commands on stdin while the browser runs. The job line came first; this thread takes what follows."""

    def run() -> None:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                command = json.loads(line)
            except json.JSONDecodeError:
                log("ignored a stdin line that is not JSON")
                continue
            if command.get("type") == "click":
                loop.call_soon_threadsafe(CLICKS.put_nowait, command)

    threading.Thread(target=run, daemon=True, name="stdin-clicks").start()


async def main() -> int:
    # One job per process, on one line. The pipe stays open after it so a calibration session can take clicks.
    raw = sys.stdin.readline()
    try:
        job = json.loads(raw or "{}")
    except json.JSONDecodeError:
        emit({"type": "error", "message": "invalid job JSON on stdin"})
        return 2
    JOB.clear()
    JOB.update(job if isinstance(job, dict) else {})
    start_command_reader(asyncio.get_running_loop())

    url = job.get("url") or ""
    # The catalogue mode starts at the site root, so it may come with no `url` of its own.
    catalogue_spec = job.get("catalogue") if isinstance(job.get("catalogue"), dict) else None
    if not url and not catalogue_spec:
        emit({"type": "error", "message": "no url in the job"})
        return 2
    timeout_ms = int(job.get("timeoutMs") or 90_000)
    settlement = int(job.get("settleMs") or 5_000)
    click_text = list(job.get("clickText") or [])
    proxy = job.get("proxy")
    locale = job.get("locale") or "en-US"
    humanize = bool(job.get("humanize", True))
    # `false` (or the string "false") opens a real window; anything else stays headless.
    raw_headless = job.get("headless", True)
    if isinstance(raw_headless, str):
        headless = raw_headless.strip().lower() != "false"
    else:
        headless = bool(raw_headless)
    cookie_header = str(job.get("cookies") or "")
    user_agent = str(job.get("userAgent") or "")
    attempts = min(MAX_ATTEMPTS, max(1, int(job.get("attempts") or 3)))
    if job.get("calibrate"):
        attempts = 1
    frames = bool(job.get("frames", False))
    # The source endpoint asks for JSON. Its Cloudflare challenge is passed by Camoufox's own humanizer, never by NopeCHA,
    # so the addon stays out of that browser and the humanizer is forced on for it.
    json_urls = [str(u) for u in (job.get("jsonUrls") or []) if u]
    # Every page this sidecar must read past a Turnstile is the humanizer's job, never the addon's.
    if json_urls or catalogue_spec or job.get("follow"):
        humanize = True

    try:
        from camoufox.async_api import AsyncCamoufox  # noqa: F401 - checked here for the error message below
    except Exception as e:  # noqa: BLE001
        emit({"type": "error", "message": f"camoufox is not installed: {e}"})
        return 3

    rng = random.Random()
    start = time.monotonic()
    # The first line of the run: which display the browser will use. The Node side repeats it if the sidecar dies.
    emit_start(headless)
    launch: dict = {"headless": headless, "humanize": humanize, "locale": locale}
    # The canvas is drawn on this machine, so its readback stays stock (`canvas_noise=False`) and the identity claims this
    # machine's own OS: a randomised canvas is what makes a browser read as a privacy-hardened Firefox, which Cloudflare
    # treats as a reason to challenge. Nothing else about the fingerprint changes.
    launch["canvas_noise"] = False
    host_os = {"linux": "linux", "windows": "windows", "darwin": "macos"}.get(platform.system().lower())
    if host_os:
        launch["os"] = host_os
    canvas_note = "stock (no noise)" if launch.get("canvas_noise") is False else "Camoufox default"
    BROWSER_IDENTITY[0] = (
        f"browser identity: {host_os or 'camoufox default'}, canvas readback {canvas_note}, "
        f"viewport {CHALLENGE_VIEWPORT[0]}x{CHALLENGE_VIEWPORT[1]}"
    )
    log(BROWSER_IDENTITY[0])
    # A small box must still hold one browser: no GPU work, no /dev/shm for shared surfaces, and a cache with a hard cap.
    # Without these a headed Camoufox grows until the container kills it (SIGKILL — "out of memory").
    launch["args"] = ["--disable-dev-shm-usage", "--disable-gpu"]
    launch["firefox_user_prefs"] = {
        "browser.cache.disk.enable": False,
        "browser.cache.disk.capacity": 51_200,
        "browser.cache.memory.capacity": 32_768,
        "media.memory_cache_max_size": 16_384,
        "browser.sessionhistory.max_total_viewers": 0,
        "browser.tabs.unloadOnLowMemory": True,
    }
    if not headless:
        # A real desktop window, not a fixed viewport: Camoufox then leaves the page at the window size it draws.
        launch["window"] = (1280, 800)
        log("headed window 1280x800")
    log(f"camoufox humanizer: {'on' if humanize else 'off'}" + (" (the source cloudflare challenge is passed by it)" if json_urls else ""))
    # NopeCHA is for the other captchas (hCaptcha, reCAPTCHA, a Turnstile widget on a video host). The source endpoint's
    # Cloudflare challenge is the humanizer's job, so the addon is never loaded for that call.
    addons = [] if (json_urls or catalogue_spec or job.get("follow")) else addon_dirs()
    if addons:
        launch["addons"] = addons
        log(f"addons: {', '.join(addons)}")
    else:
        log("addons: none, running without extensions")
    if proxy:
        launch["proxy"] = {"server": proxy}
        log("using the configured proxy")

    if catalogue_spec:
        return await run_catalogue_main(launch, catalogue_spec, timeout_ms, frames)
    if job.get("follow"):
        return await run_follow_main(launch, url, timeout_ms, frames)

    if json_urls:
        strategies = [str(s) for s in (job.get("strategies") or ["same-context"]) if s]
        return await run_api_main(
            launch,
            url,
            json_urls,
            timeout_ms,
            attempts,
            random.Random(),
            cookie_header,
            strategies,
            user_agent,
            int(job.get("deadlineMs") or 0),
            frames,
        )

    # Every attempt needs its own slice of the Node-side budget.
    # A short job means a short attempt: a blocked challenge must fail in seconds, not hold the whole run.
    budget_s = max(8.0, (timeout_ms / 1000) / attempts)
    results: list[dict] = []
    reasons: list[str] = []

    for n in range(1, attempts + 1):
        log(f"attempt {n}/{attempts} ({int(budget_s)} s, fresh context)")
        try:
            result = await run_attempt(launch, url, budget_s, settlement, click_text, rng, frames, cookie_header, user_agent)
        except Exception as e:  # noqa: BLE001
            reason = f"{type(e).__name__}: {e}"
            reasons.append(f"attempt {n}: {reason}")
            log(f"attempt {n} failed: {reason}")
            if browser_died_hard(e):
                log("not retrying: the browser was killed (SIGKILL — out of memory); a second browser would die the same way")
                emit(
                    {
                        "type": "error",
                        "message": f"the browser was killed; not retried: a second browser would need the same memory again: {reason}",
                    }
                )
                return 1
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
    # A run that captured no page at all is a failure, never a success with an empty answer. Exit 0 here is what made a
    # dead run read as "sidecar exited 0 before stage extraction": the exit code and the row must both say it failed.
    if not best["html"] and not best["requests"]:
        reason = (best.get("stage") or {}).get("reason") or best["reason"] or "the page was never captured"
        log(f"no page was captured: {reason}")
        emit({"type": "error", "message": reason})
        return 1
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
            "bodyText": best.get("bodyText", ""),
            "challengeClicked": best.get("challengeClicked", False),
            "stage": best.get("stage"),
        }
    )
    log(f"captured {best['media']} media request(s) in {((time.monotonic() - start)):.1f} s; {'; '.join(reasons)}")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
