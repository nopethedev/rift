/**
 * The waiting rows of a real job: the frame, the time left, the click that goes into the page, the clear, the refusal and
 * the timeout. No browser and no database here: the manager test covers the row lines.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  clearHandoffs,
  clickHandoff,
  handoffFor,
  handoffSeconds,
  openHandoff,
  HANDOFF_DEFAULT_SECONDS,
  HANDOFF_MAX_SECONDS,
  HANDOFF_MIN_SECONDS,
} from "./handoff";

const FRAME = { data: "aGVsbG8=", url: "https://host.example/e/abc" };

function open(seconds = 120) {
  const clicks: Array<{ x: number; y: number }> = [];
  const handle = openHandoff({
    jobId: "job1",
    host: "host.example",
    pageUrl: "https://host.example/e/abc",
    purpose: "extract",
    seconds,
    sendClick: (p) => clicks.push(p),
  });
  return { handle, clicks };
}

afterEach(() => clearHandoffs());

describe("a handoff in a real job", () => {
  it("offers the row with the frame and the time left", () => {
    const { handle } = open();
    handle.offer();
    handle.ready(FRAME);
    const view = handoffFor("job1")!;
    expect(view.state).toBe("waiting");
    expect(view.note).toBe("waiting for your click");
    expect(view.frame).toEqual(FRAME);
    expect(view.secondsLeft).toBeGreaterThan(100);
    expect(view.secondsLeft).toBeLessThanOrEqual(HANDOFF_DEFAULT_SECONDS);
    expect(handle.view().host).toBe("host.example");
    expect(handle.lastPoint()).toBeNull();
  });

  it("forwards the click as a fraction and keeps waiting until the page says it cleared", () => {
    const { handle, clicks } = open();
    handle.offer();
    const afterClick = clickHandoff("job1", { x: 0.103, y: 0.201, width: 1280, height: 720 });
    expect(clicks).toEqual([{ x: 0.103, y: 0.201 }]);
    expect(afterClick.state).toBe("waiting");
    expect(afterClick.note).toContain("your click went into the browser");
    expect(handle.lastPoint()).toMatchObject({ x: 0.103, y: 0.201 });

    handle.cleared(31);
    const cleared = handoffFor("job1")!;
    expect(cleared.state).toBe("cleared");
    expect(cleared.note).toBe("cleared by hand after 31 s");
    expect(cleared.seconds).toBe(31);
  });

  it("says plainly that a click did not clear the page", () => {
    const { handle } = open();
    handle.offer();
    clickHandoff("job1", { x: 0.1, y: 0.2, width: 1280, height: 720 });
    handle.rejected("the page did not clear after that click");
    expect(handoffFor("job1")!.note).toBe("the page did not clear after that click");
    expect(handoffFor("job1")!.state).toBe("waiting");
  });

  it("stops taking clicks when the time runs out and says no click came", () => {
    const { handle } = open();
    handle.offer();
    handle.failed("challenge: unsolved after 120 s — no click came");
    const view = handoffFor("job1")!;
    expect(view.state).toBe("timeout");
    expect(view.note).toBe("challenge: unsolved after 120 s — no click came");
    expect(view.secondsLeft).toBe(0);
    expect(() => clickHandoff("job1", { x: 0.1, y: 0.2, width: 1280, height: 720 })).toThrow(/not waiting/);
  });

  it("refuses a click for a row that is not waiting", () => {
    expect(() => clickHandoff("missing", { x: 0.1, y: 0.2, width: 1280, height: 720 })).toThrow(/not waiting/);
  });

  it("refuses a point outside the frame", () => {
    const { handle } = open();
    handle.offer();
    expect(() => clickHandoff("job1", { x: 1.4, y: 0.2, width: 1280, height: 720 })).toThrow();
  });

  it("keeps answering after the browser is gone", () => {
    const { handle } = open();
    handle.offer();
    handle.cleared(12);
    handle.close();
    expect(handoffFor("job1")!.state).toBe("cleared");
    // Closing an entry that still waits tells the row what happened.
    const second = openHandoff({ jobId: "job2", host: "h", pageUrl: "https://h/x", purpose: "challenge", seconds: 60, sendClick: () => {} });
    second.offer();
    second.close();
    expect(handoffFor("job2")).toMatchObject({ state: "failed", note: "no click came" });
  });

  it("reads the time from WEB_DL_HANDOFF_SECONDS, clamped 30..600, default 120", () => {
    const before = process.env.WEB_DL_HANDOFF_SECONDS;
    delete process.env.WEB_DL_HANDOFF_SECONDS;
    expect(handoffSeconds()).toBe(120);
    process.env.WEB_DL_HANDOFF_SECONDS = "5";
    expect(handoffSeconds()).toBe(HANDOFF_MIN_SECONDS);
    process.env.WEB_DL_HANDOFF_SECONDS = "9999";
    expect(handoffSeconds()).toBe(HANDOFF_MAX_SECONDS);
    process.env.WEB_DL_HANDOFF_SECONDS = "45";
    expect(handoffSeconds()).toBe(45);
    if (before === undefined) delete process.env.WEB_DL_HANDOFF_SECONDS;
    else process.env.WEB_DL_HANDOFF_SECONDS = before;
  });
});
