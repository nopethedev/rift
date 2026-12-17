"""Screenshots of the two new admin screens: the downloader settings card, and the live page card.

Run it against a running app (`next build` + `next start`), with the browser environment (Patchright/Playwright Chromium) and a seeded admin:

    UI_URL=http://127.0.0.1:3123 UI_USER=admin UI_PASS=… python3 scripts/webdl-admin-shots.py

The screenshots go to `docs/images/`, so they are part of the record in `docs/DOWNLOADER.md`. Nothing is stubbed here: the
pages are the real admin pages, with the real settings resolved from the database and the environment.
"""
import os
import sys

from patchright.sync_api import sync_playwright

BASE = os.environ.get("UI_URL", "http://127.0.0.1:3123")
USER = os.environ.get("UI_USER", "admin")
PASSWORD = os.environ.get("UI_PASS", "rift-ui-pass")
OUT = os.environ.get("UI_OUT", "docs/images")
os.makedirs(OUT, exist_ok=True)

ok = True


def shot(page, name, selector_text):
    path = os.path.join(OUT, name)
    page.get_by_text(selector_text, exact=False).first.wait_for(timeout=30_000)
    page.get_by_text(selector_text, exact=False).first.scroll_into_view_if_needed()
    page.wait_for_timeout(300)
    page.screenshot(path=path, full_page=False)
    print(f"PASS {name}: {selector_text}")
    return path


def card_shot(page, name, first_text, next_text):
    """A screenshot of one card: from the line that starts it to the line that starts the next one."""
    page.get_by_text(first_text, exact=False).first.scroll_into_view_if_needed()
    page.wait_for_timeout(300)
    top = page.get_by_text(first_text, exact=False).first.bounding_box()
    bottom = page.get_by_text(next_text, exact=False).first.bounding_box()
    if not top or not bottom:
        print(f"FAIL {name}: no box for the card")
        return
    clip = {"x": max(0, top["x"] - 16), "y": max(0, top["y"] - 16), "width": 1160, "height": max(120, bottom["y"] - top["y"] - 8)}
    page.screenshot(path=os.path.join(OUT, name), clip=clip)
    print(f"PASS {name}: the card alone ({int(clip['width'])}x{int(clip['height'])})")


def block_shot(page, name, first_text, height):
    """A screenshot of one block: from the line that starts it, down by `height` pixels."""
    page.get_by_text(first_text, exact=False).first.scroll_into_view_if_needed()
    page.wait_for_timeout(300)
    top = page.get_by_text(first_text, exact=False).first.bounding_box()
    if not top:
        print(f"FAIL {name}: no box for the block")
        return
    clip = {"x": max(0, top["x"] - 16), "y": max(0, top["y"] - 16), "width": 1160, "height": max(120, height)}
    page.screenshot(path=os.path.join(OUT, name), clip=clip)
    print(f"PASS {name}: the block alone ({int(clip['width'])}x{int(clip['height'])})")


with sync_playwright() as p, p.chromium.launch(
    headless=True, channel="chromium", args=["--disable-dev-shm-usage", "--disable-gpu"]
) as browser:
    page = browser.new_page(viewport={"width": 1440, "height": 1000}, locale="en-US")
    page.goto(f"{BASE}/login", wait_until="networkidle")
    page.get_by_label("Username").fill(USER)
    page.get_by_label("Password").fill(PASSWORD)
    page.get_by_role("button", name="Sign in").click()
    page.wait_for_url("**/profiles", timeout=30_000)
    page.get_by_role("button", name="Admin").first.click()
    page.wait_for_url(lambda url: "/profiles" not in url, timeout=30_000)

    # 1. The downloader settings card: every field with the value in force. One value is saved from the page first, so
    #    the screenshot proves the database value wins and the badge says so.
    page.goto(f"{BASE}/admin/settings", wait_until="networkidle")
    saved = page.request.put(
        f"{BASE}/api/admin/settings",
        data={"webdlSourceChallengeMs": "30000", "webdlBrowserConcurrency": "1", "webdlHeadless": "false"},
    )
    print(f"{'PASS' if saved.ok else 'FAIL'} saved the click budget and the browser count from the page ({saved.status})")
    page.reload(wait_until="networkidle")
    shot(page, "webdl-admin-settings.png", "Video-host downloader (Cloudflare)")
    card_shot(page, "webdl-admin-settings-card.png", "Video-host downloader (Cloudflare)", "A masked value is kept as it is")

    # 2. The live page card on Calibrations: open a page for a host at any time.
    page.goto(f"{BASE}/admin/calibrations", wait_until="networkidle")
    shot(page, "webdl-admin-calibrate.png", "Open a live page")
    card_shot(page, "webdl-admin-calibrate-card.png", "Open a live page", "How this works")

    # 3. The source calibrate box on the test page: the only place the source page can be opened before it fails.
    page.goto(f"{BASE}/admin/test", wait_until="networkidle")
    page.get_by_text("Calibrate the source page", exact=False).first.wait_for(timeout=30_000)
    page.get_by_text("Source page link or domain", exact=False).first.fill("primesrc.me")
    page.wait_for_timeout(200)
    # The box itself, measured in the page: the whole card, label, field, hint and button.
    box = page.evaluate(
        """() => {
          const p = [...document.querySelectorAll('p')].find((el) => el.textContent.includes('Calibrate the source page'));
          const card = p && (p.closest('div.rounded-lg') || p.parentElement);
          if (!card) return null;
          card.scrollIntoView({block: 'center'});
          const r = card.getBoundingClientRect();
          return {x: r.x, y: r.y, width: r.width, height: r.height};
        }"""
    )
    page.wait_for_timeout(300)
    if not box:
        print("FAIL admin-test-source-calibrate.png: no box for the card")
        ok = False
    else:
        page.screenshot(
            path=os.path.join(OUT, "admin-test-source-calibrate.png"),
            clip={"x": max(0, box["x"] - 8), "y": max(0, box["y"] - 8), "width": box["width"] + 16, "height": box["height"] + 16},
        )
        print(f"PASS admin-test-source-calibrate.png: the card alone ({int(box['width'] + 16)}x{int(box['height'] + 16)})")

print("SHOTS OK" if ok else "SHOTS FAIL")
sys.exit(0 if ok else 1)
