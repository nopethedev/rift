/**
 * A page that closes while the browser is still working.
 *
 * A real run on the owner's server ended with `Mouse.click: Target page, context or browser has been closed` in the row,
 * and the sidecar exited 0 over a run that captured nothing. Two rules come out of it, checked here at the sidecar source:
 * a click never runs against a closed page, and a run that captured no page exits non-zero and says why.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const py = readFileSync(path.join(process.cwd(), "scripts", "browser", "capture.py"), "utf8");

describe("a click never runs against a closed page", () => {
  it("checks the page before every click, and names a close instead of throwing Mouse.click", () => {
    expect(py).toContain("class PageClosed(RuntimeError)");
    expect(py).toContain("def page_alive(page) -> bool:");
    expect(py).toContain("async def send_click(");
    expect(py).toContain("raise PageClosed(page_gone_reason())");
    // The one click site left is the saved/admin point: the tick box is no longer clicked by this browser at all.
    expect(py).toContain("await send_click(page, x * width, y * height)");
    // No instant down and up is left anywhere: every press goes down, holds and comes up inside `send_click`.
    expect(py.split("await page.mouse.click(").length - 1).toBe(0);
    expect(py).toContain("await page.mouse.down()");
    expect(py).toContain("await page.mouse.up()");
  });

  it("hears the close itself, on both browser paths, before a click finds out", () => {
    expect(py).toContain("def watch_page_close(page) -> None:");
    expect(py).toContain('page.on("close", closed)');
    // The automatic attempt and the source endpoint both register it, and both start each attempt with no close behind.
    expect(py.split("watch_page_close(page)").length - 1).toBeGreaterThanOrEqual(3);
    expect(py.split('PAGE_CLOSED[0] = ""').length - 1).toBeGreaterThanOrEqual(2);
  });

  it("ends the wait with the reason instead of clicking a page that is gone", () => {
    // A closed page has no title and no widget, which would read as "cleared": liveness is checked first, and again after
    // the solver's click, so a close during the wait ends the run with the close and not with a quiet pass.
    expect(py).toContain('log(f"challenge: {reason}; the solver stops")');
    expect(py).toContain("raise PageClosed(reason)");
    // The live wait for the admin's click ends with the same sentence.
    expect(py).toContain("        if not page_alive(page):\n            raise PageClosed(page_gone_reason())");
    // A challenge path that no longer clicks on a timer: the aim/cadence machinery is gone, and the token path starts
    // with the page's own liveness check so a closed page is still a reason and never a silent pass.
    expect(py.includes("async def click_onto(")).toBe(false);
    expect(py.includes("def curved_path(")).toBe(false);
    expect(py).toContain("if not page_alive(page):\n        raise PageClosed(page_gone_reason())");
  });
});

describe("a run that captured no page says it failed", () => {
  it("exits non-zero when the page was never captured", () => {
    expect(py).toContain('if not best["html"] and not best["requests"]:');
    expect(py).toContain('emit({"type": "error", "message": reason})\n        return 1');
  });

  it("carries the real reason into the row", () => {
    // The close is an error event with its own sentence, so the row names it instead of "sidecar exited 0".
    expect(py).toContain('emit({"type": "error", "message": reason})');
    expect(py).toContain("the page was closed while the browser was still working");
    // The source endpoint keeps the last failure in its own sentence too.
    expect(py).toContain(": the last attempt failed with {last_failure}");
  });
});

describe("the browser is Chromium: Patchright first, Playwright as the fallback", () => {
  it("launches Chromium and leaves no Camoufox/EzSolver launch or token code behind", () => {
    expect(py).not.toMatch(/camoufox|firefox|ezsolver/i);
    expect(py).toContain('for kind in ("patchright", "playwright"):');
    expect(py).toContain("from patchright.async_api import async_playwright");
    expect(py).toContain("from playwright.async_api import async_playwright");
    expect(py).toContain('options["channel"] = "chromium"');
    expect(py).toContain('launch: dict = {"headless": headless, "locale": locale}');
    expect(py).toContain('launch["args"] = ["--disable-dev-shm-usage", "--disable-gpu"]');
    expect(py).toContain('if not headless:\n        launch["args"].append("--window-size=1280,800")');
  });
});
