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

const py = readFileSync(path.join(process.cwd(), "scripts", "camoufox", "capture.py"), "utf8");

describe("a click never runs against a closed page", () => {
  it("checks the page before every click, and names a close instead of throwing Mouse.click", () => {
    expect(py).toContain("class PageClosed(RuntimeError)");
    expect(py).toContain("def page_alive(page) -> bool:");
    expect(py).toContain("async def send_click(");
    expect(py).toContain("raise PageClosed(page_gone_reason())");
    // The two click sites go through it: the saved/admin point and the tick box rounds.
    expect(py).toContain("await send_click(page, x * width, y * height)");
    expect(py).toContain("await send_click(page, x, y, rng)");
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
    // The challenge loop would read a closed page as "cleared" (no title, no widget), so liveness comes first.
    expect(py).toContain("if not page_alive(page):\n            reason = page_gone_reason()");
    // The live wait for the admin's click ends with the same sentence.
    expect(py).toContain("        if not page_alive(page):\n            raise PageClosed(page_gone_reason())");
    // The click of a cadence attempt goes through the same fence, so a close under it ends the run with the sentence.
    expect(py).toContain("landed = await click_onto(\n            page, rng, press_target, min(CLICK_PATH_MAX_S");
    expect(py).toContain(
      "async def click_onto(page, rng: random.Random, target: tuple[float, float], budget_s: float, step: str = \"plain\") -> str",
    );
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

describe("the browser identity is the machine's own", () => {
  it("keeps the canvas readback stock and does not claim another OS", () => {
    expect(py).toContain('launch["canvas_noise"] = False');
    expect(py).toContain('launch["os"] = host_os');
    expect(py).toContain('{"linux": "linux", "windows": "windows", "darwin": "macos"}');
    // The rest of the launch is untouched: the humanizer, the locale and the memory limits stay as they were.
    expect(py).toContain('launch: dict = {"headless": headless, "humanize": humanize, "locale": locale}');
  });
});
