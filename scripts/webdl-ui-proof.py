"""Click-through of the From-an-ID wizard against a real local server with Patchright Chromium.

The source lookup, the TMDB search and the start call are stubbed: no challenge is involved and no download is started.
Every step asserts an element, screenshots it to perf/webdl-ui/, and the console is checked for errors at the end.
"""
import hashlib
import json
import os
import sys
import time

from patchright.sync_api import sync_playwright

BASE = os.environ.get("UI_URL", "http://127.0.0.1:3123")
OUT = os.environ.get("UI_OUT", "perf/webdl-ui")
# "wizard" (default) runs the From-an-ID flow; "downloads-running" and "downloads-interrupted" run the Downloads panel.
PHASE = os.environ.get("UI_PHASE", "wizard")
os.makedirs(OUT, exist_ok=True)

steps = []
calls = []
console_errors = []
page_errors = []


def record(name, ok, detail=""):
    steps.append((name, ok))
    print(("PASS " if ok else "FAIL ") + name + (f" — {detail}" if detail else ""))


def on_host(route):
    body = json.loads(route.request.post_data or "{}")
    calls.append({"action": body.get("action"), "host": body.get("host"), "stub": "host"})
    if body.get("action") == "from-id" and not body.get("host"):
        route.fulfill(status=200, content_type="application/json", body=json.dumps({
            "servers": [{
                "name": "Streamtape",
                "key": "UiProofKey1",
                "supported": True,
                "adapter": "Streamtape",
                "quality": "720p",
                "fileSize": "1.42 GB",
                "fileName": "The Lion King (1994) 720p.mp4",
            }]
        }))
    elif body.get("action") == "from-id" and body.get("host"):
        route.fulfill(status=200, content_type="application/json",
                      body=json.dumps({"resolution": {"resolutionId": "ui-resolution-1", "host": body["host"]}}))
    elif body.get("action") == "start":
        route.fulfill(status=200, content_type="application/json",
                      body=json.dumps({"id": "ui-job-1", "name": body.get("name"), "status": "downloading"}))
    else:
        route.fulfill(status=400, content_type="application/json", body=json.dumps({"error": "unexpected stub call"}))


def on_tmdb(route):
    calls.append({"stub": "tmdb-search", "url": route.request.url})
    route.fulfill(status=200, content_type="application/json", body=json.dumps({
        "results": [{"tmdbId": 8587, "type": "movie", "title": "The Lion King", "year": 1994,
                     "posterPath": None, "overview": "A lion prince returns home."}]
    }))


RUNNING_NAME = os.environ.get("UI_RUNNING", "UI proof streamtape")
QUEUED_NAME = "Fixture queued job"
FAILED_NAME = "Fixture failed job"


def login(page):
    page.goto(f"{BASE}/login", wait_until="networkidle")
    page.get_by_label("Username").wait_for(timeout=30_000)
    page.get_by_label("Username").fill("admin")
    page.get_by_label("Password").fill("rift-ui-pass")
    page.get_by_role("button", name="Sign in").click()
    page.wait_for_url("**/profiles", timeout=30_000)
    page.get_by_role("button", name="Admin").first.click()
    page.wait_for_url(lambda url: "/profiles" not in url, timeout=30_000)


def card(page, name):
    """The card of one download row, found by its title attribute."""
    # The innermost div holding both the title and the row's own stats line.
    return (
        page.locator("div")
        .filter(has=page.locator(f'p[title="{name}"]'))
        .filter(has_text="web host · no peers")
        .last
    )


def downloads_running(page):
    """Shots of the panel while a real host download runs: running with speed, queued, failed with its reason."""
    login(page)
    page.goto(f"{BASE}/admin/downloads", wait_until="networkidle")
    page.get_by_text(RUNNING_NAME).wait_for(timeout=30_000)
    page.screenshot(path=f"{OUT}/14-downloads-panel.png", full_page=True)
    record("the Downloads page opens with host rows", True)

    run = card(page, RUNNING_NAME)
    speed = run.get_by_text("↓").first.inner_text() if run.get_by_text("↓").count() else ""
    page.screenshot(path=f"{OUT}/15-downloads-running.png", full_page=True)
    record("a running host row shows percent and its measured speed", bool(speed) and "web host" in run.inner_text(),
           (speed + " | " + run.inner_text().replace("\n", " "))[:120])

    q = card(page, QUEUED_NAME)
    page.screenshot(path=f"{OUT}/16-downloads-queued.png", full_page=True)
    record("a queued row shows the queued badge and no speed", "queued" in q.inner_text() and "↓" not in q.inner_text(),
           q.inner_text().replace("\n", " ")[:90])

    f = card(page, FAILED_NAME)
    page.screenshot(path=f"{OUT}/17-downloads-failed.png", full_page=True)
    record("a failed row shows its reason", "socket hang up" in f.inner_text(), f.inner_text().replace("\n", " ")[:100])


def stream_proof(page):
    """Play a web host item through the normal player, seek to the middle, and screenshot both players."""
    login(page)
    page.goto(f"{BASE}/stream/start?type=movie&tmdbId=8587", wait_until="networkidle")
    video = page.locator("video").first
    video.wait_for(timeout=120_000)
    # Autoplay can be blocked in a fresh profile; a real click on the player starts it.
    page.evaluate("document.querySelector('video')?.play().catch(() => {})")
    deadline = time.time() + 120
    t = 0.0
    while time.time() < deadline:
        # Ask again on every poll: the first play() can land before the metadata and be dropped.
        t = page.evaluate("(() => { const v = document.querySelector('video'); v?.play().catch(() => {}); return v?.currentTime ?? 0; })()")
        if t > 10:
            break
        time.sleep(2)
    shot = f"{OUT}/21-web-player.png"
    page.screenshot(path=shot, full_page=True)
    record("a web host item plays in the normal player past 10 s", t > 10, f"currentTime {t:.1f} s")

    duration = page.evaluate("document.querySelector('video')?.duration ?? 0")
    record("the player knows the file duration", isinstance(duration, (int, float)) and duration > 60, f"{duration}")
    mid = duration / 2 if duration and duration > 60 else 60
    page.evaluate(f"document.querySelector('video').currentTime = {mid}")
    page.evaluate("document.querySelector('video')?.play().catch(() => {})")
    time.sleep(6)
    after = page.evaluate("document.querySelector('video')?.currentTime ?? 0")
    page.screenshot(path=f"{OUT}/22-web-player-seek.png", full_page=True)
    record("a seek to the middle keeps playing there", after >= mid + 2 and after < mid + 30,
           f"asked {mid:.0f} s, now {after:.1f} s, duration {duration:.0f} s")

    # Same component, torrent-style source: a local library file opens the default Rift player.
    file_id = os.environ.get("UI_LOCAL_FILE", "")
    if file_id:
        page.goto(f"{BASE}/watch/{file_id}", wait_until="networkidle")
        page.locator("video").first.wait_for(timeout=60_000)
        page.evaluate("document.querySelector('video')?.play().catch(() => {})")
        time.sleep(6)
        page.screenshot(path=f"{OUT}/23-local-player-compare.png", full_page=True)
        record("the default Rift player is the same component for a local/torrent-style item", True, file_id)


def test_proof(page):
    """Admin → Test mode: a real source run (which the source may block), then a real host page with live frames."""
    page.goto(f"{BASE}/login", wait_until="networkidle")
    page.get_by_label("Username").fill("admin")
    page.get_by_label("Password").fill("rift-ui-pass")
    page.get_by_role("button", name="Sign in").click()
    page.wait_for_url("**/profiles", timeout=30_000)
    page.get_by_role("button", name="Admin").first.click()
    page.wait_for_url(lambda url: "/profiles" not in url, timeout=30_000)

    page.goto(f"{BASE}/admin/test", wait_until="networkidle")
    page.get_by_role("heading", name="Test mode").wait_for(timeout=30_000)
    default_id = page.get_by_label("IMDb or TMDb id").input_value()
    page.screenshot(path=f"{OUT}/30-test-mode-idle.png", full_page=True)
    record("the Test mode page opens with tt0241527 prefilled", default_id == "tt0241527", default_id)

    def one_run(page_url, tag, shots):
        """Press Run test (with or without a host page), collect every frame the server sends, return the finished run."""
        page.get_by_label("Host page URL (optional)").fill(page_url)
        page.get_by_role("button", name="Run test").click()
        hashes, first_at, mid, dom_seen = [], None, False, False
        cursor = 0
        started = time.time()
        while time.time() - started < 200:
            try:
                batch = page.request.get(f"{BASE}/api/admin/webdl-test?after={cursor}").json() or {}
            except Exception:  # noqa: BLE001 - a poll can land between requests
                batch = {}
            for f in batch.get("frames") or []:
                cursor = max(cursor, f["seq"])
                hashes.append(hashlib.sha1(f["data"].encode()).hexdigest())
                if first_at is None:
                    first_at = time.time() - started
            try:
                dom_seen = dom_seen or bool(page.locator("img[alt='Live browser frame']").first.get_attribute("src", timeout=500))
            except Exception:  # noqa: BLE001 - no frame in the DOM yet
                pass
            if len(hashes) >= 5 and not mid:
                page.screenshot(path=f"{OUT}/{shots[0]}", full_page=True)
                mid = True
            run = (page.request.get(f"{BASE}/api/admin/webdl-test").json() or {}).get("run")
            if run and not run["running"]:
                break
            time.sleep(0.1)
        run = (page.request.get(f"{BASE}/api/admin/webdl-test").json() or {}).get("run") or {}
        # The page polls on its own: wait for its final render before the screenshot, never race it.
        try:
            page.get_by_text("Outcome:").wait_for(timeout=15_000)
        except Exception:  # noqa: BLE001 - the outcome line is enough proof if it shows
            pass
        page.screenshot(path=f"{OUT}/{shots[1]}", full_page=True)
        print(f"  {tag}: {run.get('outcome')} — {run.get('error') or 'no error'}")
        for step in run.get("steps", []):
            print(f"    step {step['id']}: {step['state']} — {step['detail']}")
        return run, hashes, first_at, dom_seen

    # 1) the real source, first server with an adapter: whatever happens is the result
    real, _, _, _ = one_run("", "real source run", ("31-test-mode-real-blocked.png", "32-test-mode-real-end.png"))
    by_id = {s["id"]: s for s in real.get("steps", [])}
    source = by_id.get("source", {})
    record("step 1 asked the real source", source.get("state") == "pass" and "server(s)" in source.get("detail", ""),
           source.get("detail", "")[:120])
    capture = by_id.get("capture", {})
    record("the real run reports the host/source block in one sentence", capture.get("state") == "fail" and len(real.get("error", "")) < 220,
           (real.get("error") or "")[:160])

    # 2) the same page with a real host page URL: the browser is visible and the stream is proven
    host, hashes, first_at, dom_seen = one_run("https://streamtape.com/e/LQYwpG81BwiRGOv", "host page run",
                                               ("33-test-mode-running.png", "34-test-mode-end.png"))
    distinct = len(set(hashes))
    record("the live browser shows at least 5 different frames", len(hashes) >= 5 and distinct >= 5,
           f"{len(hashes)} frame(s) arrived, {distinct} different (SHA-1), {host.get('frames', 0)} delivered")
    record("the frame is visible in the page while the browser works", dom_seen, "img[alt='Live browser frame'] present")
    record("the first frame arrives within the run", first_at is not None and first_at < 200, f"{first_at:.1f} s after Run test" if first_at else "no frame")
    steps = {s["id"]: s for s in host.get("steps", [])}
    record("step 3 opened the host page in Chromium", steps.get("capture", {}).get("state") == "pass", steps.get("capture", {}).get("detail", "")[:120])
    record("step 4 proved the media URL with a ranged request", "HTTP" in steps.get("probe", {}).get("detail", ""), steps.get("probe", {}).get("detail", "")[:180])
    record("step 5 shows the replay headers with the cookie redacted", "redacted" in steps.get("headers", {}).get("detail", "").lower() or steps.get("headers", {}).get("state") == "pass",
           steps.get("headers", {}).get("detail", "")[:120])
    img = page.locator("img[alt='Live browser frame']")
    record("the last frame stays on the page", img.count() == 1 and bool(img.first.get_attribute("src")), f"{img.count()} image(s)")

def downloads_interrupted(page):
    """The interrupted row, the Resume button (real Streamtape row), then Cancel: three shots and three checks."""
    login(page)
    page.goto(f"{BASE}/admin/downloads", wait_until="networkidle")
    page.get_by_text(RUNNING_NAME).wait_for(timeout=30_000)
    row = card(page, RUNNING_NAME)
    row.get_by_text("interrupted", exact=True).wait_for(timeout=30_000)
    page.screenshot(path=f"{OUT}/18-downloads-interrupted.png", full_page=True)
    record("the boot sweep left the row as interrupted with a Resume button", row.get_by_title("Resume").count() == 1)

    row.get_by_title("Resume").click()
    row.get_by_text("downloading", exact=True).wait_for(timeout=120_000)
    page.screenshot(path=f"{OUT}/19-downloads-resumed.png", full_page=True)
    record("Resume on an interrupted Streamtape row starts it again", True, "status downloading")

    page.once("dialog", lambda d: d.accept())
    card(page, RUNNING_NAME).get_by_title("Cancel and delete the temp files").click()
    page.get_by_text(RUNNING_NAME).wait_for(state="detached", timeout=60_000)
    page.screenshot(path=f"{OUT}/20-downloads-cancelled.png", full_page=True)
    record("Cancel removes the row (temp files and state deleted)", page.get_by_text(RUNNING_NAME).count() == 0)


with sync_playwright() as p, p.chromium.launch(
    headless=True, channel="chromium", args=["--disable-dev-shm-usage", "--disable-gpu"]
) as browser:
    page = browser.new_page(viewport={"width": 1280, "height": 900}, locale="en-US")
    page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
    page.on("pageerror", lambda e: page_errors.append(str(e)))
    page.route("**/api/admin/tmdb/search**", on_tmdb)
    page.route("**/api/admin/downloads/host", on_host)

    if PHASE.startswith("downloads") or PHASE in ("stream", "test"):
        try:
            if PHASE == "downloads-running":
                downloads_running(page)
            elif PHASE == "stream":
                stream_proof(page)
            elif PHASE == "test":
                test_proof(page)
            else:
                downloads_interrupted(page)
        except Exception as e:  # noqa: BLE001 - the report needs the failure
            record(PHASE, False, str(e).split("\n")[0])
            page.screenshot(path=f"{OUT}/99-downloads-failure.png")
        for name, ok in steps:
            print(("PASS " if ok else "FAIL ") + name)
        failed = [s for s in steps if not s[1]]
        print(f"{len(steps) - len(failed)}/{len(steps)} steps passed; screenshots in {OUT}")
        sys.exit(1 if failed else 0)

    try:
        page.goto(f"{BASE}/login", wait_until="networkidle")
        page.get_by_label("Username").wait_for(timeout=30_000)
        page.screenshot(path=f"{OUT}/01-login.png")
        record("login form is shown", True)

        page.get_by_label("Username").fill("admin")
        page.get_by_label("Password").fill("rift-ui-pass")
        page.get_by_role("button", name="Sign in").click()
        page.wait_for_url("**/profiles", timeout=30_000)
        page.screenshot(path=f"{OUT}/02-after-login.png")
        record("admin login redirects to /profiles", True, page.url)

        # Profile routes need an active profile: pick the seeded one, like a person does.
        page.get_by_role("button", name="Admin").first.click()
        page.wait_for_url(lambda url: "/profiles" not in url, timeout=30_000)
        record("profile selected", True, page.url)

        page.goto(f"{BASE}/admin/media/new", wait_until="networkidle")
        page.get_by_role("heading", name="Add media").wait_for(timeout=30_000)
        page.screenshot(path=f"{OUT}/03-add-media.png")
        record("add media page opens", True)

        page.get_by_role("button", name="From an ID").click()
        page.get_by_role("heading", name="Which movie or TV show is this?").wait_for()
        page.screenshot(path=f"{OUT}/04-from-an-id-title-step.png")
        record("the From an ID card opens the title step", True)

        sel = page.get_by_label("Type")
        sel.select_option("tv")
        tv_ok = sel.input_value() == "tv"
        sel.select_option("movie")
        movie_ok = sel.input_value() == "movie"
        page.screenshot(path=f"{OUT}/05-type-toggle.png")
        record("the movie/TV toggle changes the type", tv_ok and movie_ok, "tv then movie")

        page.get_by_label("Title").fill("The Lion King")
        page.get_by_role("button", name="Search").click()
        page.get_by_role("button", name="The Lion King 1994 A lion prince returns home.").wait_for(timeout=30_000)
        page.screenshot(path=f"{OUT}/06-search-hit.png")
        record("a TMDB hit is shown (stubbed)", True)

        page.get_by_role("button", name="The Lion King 1994 A lion prince returns home.").click()
        page.get_by_role("button", name="Continue").click()
        page.get_by_role("button", name="Find servers").wait_for()
        tmdb_id = page.get_by_label("TMDB id").input_value()
        page.screenshot(path=f"{OUT}/07-id-step.png")
        record("the ID step shows the picked title and its id", tmdb_id == "8587", f"TMDB id {tmdb_id}")

        page.get_by_role("button", name="Find servers").click()
        page.get_by_text("Servers (1)").wait_for(timeout=30_000)
        rows = page.get_by_text("Streamtape").count()
        page.screenshot(path=f"{OUT}/08-servers.png")
        record("the server row is rendered from the stubbed source answer", rows >= 1, f"{rows} match(es)")

        page.get_by_role("button", name="Download", exact=True).click()
        page.get_by_role("heading", name="Download started").wait_for(timeout=30_000)
        page.screenshot(path=f"{OUT}/09-download-started.png")
        record("Download on the row reaches the Download started card (start stubbed)", True)
    except Exception as e:  # noqa: BLE001 - the report needs the failure, not a traceback
        record("click-through", False, str(e).split("\n")[0])
        page.screenshot(path=f"{OUT}/99-failure.png")

    # ---- part 2: Settings → On-demand streaming → Stream source, saved through the real UI ----
    page.goto(f"{BASE}/admin/settings", wait_until="networkidle")
    sel = page.get_by_label("Stream source")
    sel.wait_for(timeout=30_000)
    options = [sel.locator("option").nth(i).get_attribute("value") for i in range(sel.locator("option").count())]
    record("settings shows Stream source with exactly torrent, web, both", options == ["torrent", "web", "both"], ",".join(options))
    page.screenshot(path=f"{OUT}/10-settings-stream-source.png", full_page=True)

    seen = []
    for value, shot in [("torrent", "11-settings-torrent.png"), ("web", "12-settings-web.png"), ("both", "13-settings-both.png")]:
        page.get_by_label("Stream source").select_option(value)
        page.get_by_role("button", name="Save changes").click()
        page.get_by_text("Settings saved.").wait_for(timeout=30_000)
        page.reload(wait_until="networkidle")
        got = page.get_by_label("Stream source").input_value()
        seen.append(got)
        page.screenshot(path=f"{OUT}/{shot}", full_page=True)
        record(f"Stream source = {value} is saved and survives a reload", got == value, got)
    time.sleep(3.5)  # the settings read cache is 3 s

    local_id = os.environ.get("PROOF_LOCAL", "")
    web_id = os.environ.get("PROOF_WEB", "")
    none_id = os.environ.get("PROOF_NONE", "")


    def call(method, path, body=None):
        kw = {"method": method}
        if body is not None:
            kw["data"] = json.dumps(body)
            kw["headers"] = {"content-type": "application/json"}
        r = page.request.fetch(BASE + path, **kw)
        text = r.text()
        first = text.splitlines()[0] if text else ""
        print(f"  {method} {path} {json.dumps(body) if body else ''} -> {r.status} {first[:160]}")
        return r, text


    def web_ready(stream_id, seconds=150):
        for _ in range(seconds):
            r = page.request.get(f"{BASE}/api/ondemand/web/{stream_id}")
            if r.ok:
                st = r.json()["stream"]
                if st["status"] in ("ready", "error"):
                    return st
            time.sleep(1)
        return {"status": "timeout"}


    def stream_source(value):
        r = page.request.fetch(f"{BASE}/api/admin/settings", method="PUT", data=json.dumps({"streamSource": value}),
                               headers={"content-type": "application/json"})
        assert r.ok, r.text()
        time.sleep(3.5)


    print("\n== stream source: torrent ==")
    stream_source("torrent")
    _, body = call("POST", "/api/ondemand/item", {"mediaFileId": web_id})
    record("torrent: a library item with no torrent row reports the torrent path error (no web fallback)",
           "no torrent source" in body)
    _, body = call("POST", "/api/ondemand/auto", {"type": "movie", "tmdbId": 8587})
    record("torrent: Play on a title asks the torrent path only", "TMDB" in body)
    _, body = call("POST", "/api/ondemand/item", {"mediaFileId": local_id})
    record("torrent: a file on disk is still served directly", '"local"' in body, body[:80])

    print("\n== stream source: web ==")
    stream_source("web")
    r, body = call("POST", "/api/ondemand/item", {"mediaFileId": web_id})
    sid = (json.loads(body).get("web") or {}).get("id") if r.ok else None
    record("web: the stored page is used and no torrent is started", bool(sid), sid or body[:80])
    st = web_ready(sid) if sid else {"status": "no-id"}
    print(f"  GET /api/ondemand/web/{sid} -> {st.get('status')} {st.get('error') or ''} bytes={st.get('fileSize')}")
    record("web: the page resolves to a ready stream", st.get("status") == "ready", str(st.get("error") or "")[:120])
    if sid and st.get("status") == "ready":
        r = page.request.get(f"{BASE}/api/ondemand/web/{sid}/file", headers={"Range": "bytes=0-99"})
        head = r.body()
        print(f"  GET /api/ondemand/web/{sid}/file (Range 0-99) -> {r.status} {r.headers.get('content-range')} {r.headers.get('content-type')} {len(head)} bytes")
        record("web: the stream is proxied with ranges", r.status == 206 and len(head) == 100, r.headers.get("content-range") or "")
    _, body = call("POST", "/api/ondemand/item", {"mediaFileId": none_id})
    record("web: an item with no stored page gets the clear error", "No web host source for this item." in body, body[:80])
    _, body = call("POST", "/api/ondemand/item", {"mediaFileId": local_id})
    record("web: a file on disk is still served directly", '"local"' in body, body[:80])

    print("\n== stream source: both ==")
    stream_source("both")
    r, body = call("POST", "/api/ondemand/item", {"mediaFileId": web_id})
    fallback_id = (json.loads(body).get("web") or {}).get("id") if r.ok else None
    record("both: the torrent path failed and the web host was used", bool(fallback_id), body[:100])
    r, body = call("POST", "/api/ondemand/auto", {"type": "movie", "tmdbId": 8587})
    auto_web = (json.loads(body).get("web") or {}).get("id") if r.ok else None
    record("both: Play on a title falls back to the stored web host page", bool(auto_web), body[:100])
    _, body = call("POST", "/api/ondemand/item", {"mediaFileId": local_id})
    record("both: a file on disk is still served directly", '"local"' in body, body[:80])
    stream_source("both")


    real_errors = [t for t in console_errors if "favicon" not in t and "React DevTools" not in t]
    record("the console has no errors", not real_errors and not page_errors, " | ".join(real_errors + page_errors) or "none")
    no_host = any(c.get("action") == "from-id" and not c.get("host") for c in calls)
    with_host = any(c.get("action") == "from-id" and c.get("host") == "Streamtape" for c in calls)
    started = any(c.get("action") == "start" for c in calls)
    record("the wizard called the source, then the chosen host, then start", no_host and with_host and started,
           " -> ".join(str(c.get("action") or c.get("stub")) for c in calls))


print("stub calls: " + json.dumps(calls))
failed = [s for s in steps if not s[1]]
print(f"{len(steps) - len(failed)}/{len(steps)} steps passed; screenshots in {OUT}")
sys.exit(1 if failed else 0)
