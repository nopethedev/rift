/**
 * The click cadence, and the curved move that ends on the box.
 *
 * The owner met this on his real `/l` page: the pointer circled about and the tick box was never pressed, because a
 * motion reading held the click. The rule now is one attempt every 5 s, each one a curved move that ends on a click, and
 * nothing in front of it. These tests check the sidecar source, because the sidecar is where the browser decides when to
 * click: a spinner hold, or a movement loop that runs in front of a click, must fail here rather than look healthy on the
 * admin page.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const py = readFileSync(path.join(process.cwd(), "scripts", "camoufox", "capture.py"), "utf8");
const selfcheck = readFileSync(path.join(process.cwd(), "src", "server", "webdl", "selfcheck.ts"), "utf8");
const fixture = readFileSync(path.join(process.cwd(), "scripts", "fixtures", "host-server.mjs"), "utf8");

/** The click cadence block: from the first budget check to the last-chance saved click below it. */
const cadence = py.slice(py.indexOf("if now >= click_end:"), py.indexOf("# The last chance for the saved source click:"));

describe("one attempt every 5 s", () => {
  it("keeps clicking on the interval until the page clears or the budget ends", () => {
    expect(py).toContain("CLICK_INTERVAL_S = 5.0");
    expect(cadence).toContain("if now >= click_end:");
    // Never a metronome: 5 s scaled by a random amount, never below the floor.
    expect(cadence).toContain(
      "next_click_at = time.monotonic() + max(CLICK_INTERVAL_MIN_S, CLICK_INTERVAL_S * rng.uniform(*CLICK_INTERVAL_JITTER))",
    );
    // The click budget ends the loop; nothing else does while the page is still a challenge.
    expect(cadence).toContain('reason = click_line("unsolved")');
    expect(cadence).toContain("break");
  });

  it("never lets the spinner reading, a screenshot or the movement gate a click", () => {
    // The cadence block itself reads no motion at all: the reading sits in the wait between two clicks.
    expect(cadence.includes("spinner_motion(")).toBe(false);
    expect(py).toContain("async def watch_between_clicks(page, rng: random.Random, seconds: float) -> bool");
    expect(py).toContain("motion_due and end - time.monotonic() >= CLICK_MOTION_ROOM_S");
    // The wait is never longer than the time to the next attempt, so it cannot delay one.
    expect(py).toContain("wait_s = min(next_click_at, click_end, loop_end) - now");
  });

  it("measures the box afresh, then falls back to the last spot, then to the saved point", () => {
    // The verified target is the one the cadence clicks: a spot the page does not call the challenge is re-measured.
    expect(cadence).toContain("found = await verified_target(page)");
    expect(cadence).toContain("target = fresh");
    expect(cadence).toContain("target = last_point or await saved_spot()");
    expect(py).toContain("async def saved_spot() -> tuple[float, float] | None");
    // The words the row shows for each case.
    expect(cadence).toContain('spot_note = "the box was measured" if fresh is not None else "the box was not measurable, used the last spot"');
    expect(cadence).toContain('"the tick box was never found, and no spot was saved for this page"');
  });
});

describe("the click is the end of a curved path", () => {
  it("builds an arc with an overshoot that ends on the measured centre", () => {
    expect(py).toContain("def curved_path(start: tuple[float, float], target: tuple[float, float], rng: random.Random)");
    expect(py).toContain("bow = rng.uniform(0.12, 0.28)");
    expect(py).toContain("points.append((tx, ty))");
    expect(py).toContain(
      "async def click_onto(page, rng: random.Random, target: tuple[float, float], budget_s: float, step: str = \"plain\") -> str",
    );
    // The click is sent after the pointer reached the target: never mid-path.
    const finalHop = py.indexOf("await asyncio.wait_for(pointer_move(page, x, y, rng, steps=2), MOVEMENT_GUARD_S)");
    const click = py.indexOf("await send_click(page, x, y, rng)");
    expect(finalHop).toBeGreaterThan(-1);
    expect(click).toBeGreaterThan(finalHop);
  });

  it("caps the move so the click always goes down on the interval", () => {
    expect(py).toContain("CLICK_PATH_MAX_S = 2.0");
    expect(cadence).toContain("min(CLICK_PATH_MAX_S, max(0.6, min(click_end, loop_end) - now))");
    // The path stops at the cap and the pointer goes straight onto the box: the click is never swallowed.
    expect(py).toContain("        if end - time.monotonic() <= 0:\n            break");
  });

  it("checks the pixel the click lands on, in the frame the box was measured in", () => {
    // The page itself says what is under the pointer: an element name, or `nothing`.
    expect(py).toContain("async def pointer_target(page, x: float, y: float) -> str");
    expect(py).toContain("document.elementFromPoint(p[0], p[1])");
    // The pixel facts are logged, so a missed click is explainable: ratio, viewport and scroll.
    expect(py).toContain("async def pixel_scale(page) -> str");
    expect(py).toContain("window.devicePixelRatio");
    // A box in a cross-origin frame is measured through its own frame, in page pixels.
    expect(py).toContain("async def frame_widget_point(page) -> tuple[float, float] | None");
    expect(cadence).toContain("await pixel_scale(page)");
  });

  it("guards each move, so a hung one can never stall the cadence", () => {
    expect(py).toContain("MOVEMENT_GUARD_S = 1.5");
    expect(py).toContain("await asyncio.wait_for(pointer_move(page, x, y, rng, steps=rng.randint(2, 4)), MOVEMENT_GUARD_S)");
    expect(py).toContain("await asyncio.wait_for(drift(page, rng), MOVEMENT_GUARD_S)");
    expect(py).toContain("MOVES[0] += 1");
  });

  it("keeps the spinner reading as row text only", () => {
    expect(py).toContain("async def spinner_motion(page)");
    expect(py).toContain('animations="allow"');
    // The old hold on the spinner is gone: no wait for the motion to stop stands in front of a click.
    expect(py.includes("SPINNER_READY_WAIT_S")).toBe(false);
    expect(py.includes("spinner_ready_by")).toBe(false);
  });
});

describe("a run that never clicked says why", () => {
  it("puts the count, the interval and the outcome in the row", () => {
    expect(py).toContain("def click_line(how: str) -> str:");
    // The row begins with what the press really did to the box, then the interval it keeps, jittered.
    expect(py).toContain('bits = [press or f"{clicks} click{plural}, the box was not read back"]');
    expect(py).toContain('bits.append(f"on a jittered {CLICK_INTERVAL_S:g} s interval, after a curved move onto the box")');
    expect(py).toContain('"the click budget ended with the page still up"');
    expect(py).toContain('"the click budget ended with no tick box found"');
    expect(py).toContain('"the outer limit ended with the box still unchecked"');
    expect(py).toContain('"summary": click_line(how) if how != "none" else ""');
  });

  it("carries it into the row text and the admin row", () => {
    expect(selfcheck).toContain('id: "spinner-motion"');
    expect(selfcheck).toContain("moves < 5");
    expect(selfcheck).toContain("/curved move onto the box/i.test(info.summary");
  });
});

describe("the fixture for the owner's real page shape", () => {
  it("animates the loading icon forever while a clickable tick box sits on the page", () => {
    expect(fixture).toContain('const foreverSpin = gate === "forever";');
    expect(fixture).toContain("const widget = foreverSpin ? `${spinner}${tick}`");
    expect(fixture).toContain('foreverSpin\n        ? "hot.addEventListener(\'click\', clearIt);"');
    expect(fixture).toContain('foreverSpinLinkUrl: (key = "forever1")');
  });

  it("has a page with no box at all, so the honest row can be seen", () => {
    expect(fixture).toContain('const stuckSpin = gate === "stuck";');
    expect(fixture).toContain('stuckLinkUrl: (key = "stuck1")');
  });
});
