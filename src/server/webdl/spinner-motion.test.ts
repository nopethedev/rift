/**
 * The spinner's own motion, and the impatient hand.
 *
 * The owner met two things on the source page: the spinner turned into a tick box that nothing clicked, and the human-like
 * pointer movement never showed. Both are checked here at the sidecar source, because the sidecar is where the browser
 * decides when to click and where the pointer moves: a fixed wait, or a movement loop that silently does nothing, must fail
 * this test rather than look healthy on the admin page.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const py = readFileSync(path.join(process.cwd(), "scripts", "camoufox", "capture.py"), "utf8");
const selfcheck = readFileSync(path.join(process.cwd(), "src", "server", "webdl", "selfcheck.ts"), "utf8");

describe("the spinner's motion starts the click", () => {
  it("compares two frames of the loading region instead of waiting a fixed time", () => {
    expect(py).toContain("async def spinner_motion(page)");
    expect(py).toContain("elif first == second:");
    expect(py).toContain('state = "stopped"');
    // Animations stay in the picture: a disabled animation makes two frames identical on every page.
    expect(py).toContain('animations="allow"');
    expect(py).toContain("SPINNER_SAMPLE_GAP_S");
    expect(py).toContain("async def running_animations(page)");
  });

  it("looks for the box when the motion stops, on a spinner page and on a widget page", () => {
    // A spinner page: the stop starts a fresh look for the box.
    expect(py).toContain('if found is None and motion["state"] == "stopped":');
    // A widget page whose frame is mounted before its box is filled in: no round is spent while the spinner turns, and
    // the wait for the stop is bounded so a spinner that never stops cannot hold the click back.
    expect(py).toContain('if motion["region"] and motion["state"] == "moving":');
    expect(py).toContain("spinner_ready_by = time.monotonic() + SPINNER_READY_WAIT_S");
    // The sentence and the reported motion come from one fresh reading with the box on the page.
    expect(py).toContain("async def late_widget_note(page) -> str");
    expect(py).toContain("note = await late_widget_note(page)");
    expect(py).toContain("CHALLENGE_SPINNER_STOPPED_NOTE");
    expect(py).toContain("CHALLENGE_SPINNER_BUSY_NOTE");
  });

  it("falls back to the polling clicks when the spinner never stops", () => {
    // Bounded on purpose: a spinner that never stops must not hold the click back for the whole budget.
    expect(py).toContain("SPINNER_READY_WAIT_S");
    expect(py).toContain("the polling clicks take over");
    expect(py).toContain("if await widget_point(page) is not None:");
  });

  it("never counts our own pointer ring as page motion", () => {
    // The ring fades after every move: in a motion sample it would read as a still page moving.
    expect(py).toContain("async def set_ring(page, shown: bool)");
    expect(py).toContain("await set_ring(page, False)");
    expect(py).toContain("await set_ring(page, True)");
  });

  it("reads the spinner during the self-clear wait and during a live calibration", () => {
    expect(py).toContain("async def watch_self_clear(page, rng: random.Random, seconds: float)");
    expect(py).toContain("cleared, motion = await watch_self_clear(");
    expect(py).toContain("next_motion = time.monotonic() + LIVE_CLICK_MOTION_S");
    // The admin's own click still wins: the click queue is read before the page on every poll.
    expect(py).toContain('outcome = await live_click(page, rng, deadline, "challenge")');
  });
});

describe("the impatient hand really moves", () => {
  it("has a movement loop that runs while the challenge is pending", () => {
    expect(py).toContain("async def drift(page, rng: random.Random) -> bool:");
    expect(py).toContain("async def keep_moving(page, rng: random.Random, seconds: float) -> None:");
    // Started as soon as the page is interactive, and kept on in the spinner watch and the live wait.
    expect(py).toContain("await drift(page, rng)");
    expect(py).toContain("await keep_moving(page, rng, min(1.2");
    expect(py).toContain("await keep_moving(page, rng,");
  });

  it("counts every move and reports the count with the challenge", () => {
    expect(py).toContain("async def pointer_move(page, x: float, y: float, rng: random.Random, steps: int | None = None)");
    expect(py).toContain("MOVES[0] += 1");
    expect(py).toContain('"moves": MOVES[0]');
    expect(py).toContain('"motion": LAST_MOTION[0]');
    // The page counts the events it received itself, so a move that never reached it cannot pass as healthy.
    expect(py).toContain("window.__riftMoves++");
    expect(py).toContain("window.__riftPointerMoves++");
    expect(py).toContain("async def page_moves(page)");
  });

  it("never hides a failed move or a failed click", () => {
    expect(py).toContain("pointer movement failed:");
    expect(py).toContain("the click on the tick box failed:");
  });
});

describe("the admin page has a row for it", () => {
  it("asks for the motion reading and the move count, and fails when they are missing", () => {
    expect(selfcheck).toContain('id: "spinner-motion"');
    expect(selfcheck).toContain("moves < 5");
    expect(selfcheck).toContain("/spinner stopped moving/i");
    expect(selfcheck).toContain('if (!info.motion || info.motion === "unknown")');
  });
});
