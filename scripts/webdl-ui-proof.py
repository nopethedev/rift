"""Click-through of the From-an-ID wizard against a real local server with Playwright (Camoufox build, Firefox engine).

The source lookup, the TMDB search and the start call are stubbed: no challenge is involved and no download is started.
Every step asserts an element, screenshots it to perf/webdl-ui/, and the console is checked for errors at the end.
"""
import json
import os
import sys

from camoufox.sync_api import Camoufox

BASE = os.environ.get("UI_URL", "http://127.0.0.1:3123")
OUT = os.environ.get("UI_OUT", "perf/webdl-ui")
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


with Camoufox(headless=True, i_know_what_im_doing=True) as browser:
    page = browser.new_page(viewport={"width": 1280, "height": 900})
    page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
    page.on("pageerror", lambda e: page_errors.append(str(e)))
    page.route("**/api/admin/tmdb/search**", on_tmdb)
    page.route("**/api/admin/downloads/host", on_host)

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
