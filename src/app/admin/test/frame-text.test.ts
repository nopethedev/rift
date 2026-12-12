import { describe, expect, it } from "vitest";
import { NO_FRAME, frameErrorLine, framePoint, panelFrameText, stepFrameText } from "./frame-text";

describe("the frame panel text", () => {
  it("says `no frame yet` when a browser step has no picture", () => {
    const text = panelFrameText({ running: true, activeTitle: "Source lookup", activeOpensBrowser: true });
    expect(text.startsWith(NO_FRAME)).toBe(true);
    expect(NO_FRAME).toBe("no frame yet");
    expect(text).not.toMatch(/^\s*$/);
  });

  it("says `no frame yet` for a step that opens no browser, and for a finished run", () => {
    expect(panelFrameText({ running: true, activeTitle: "Probe the media URL", activeOpensBrowser: false })).toBe(
      "no frame yet — this step opens no browser.",
    );
    expect(panelFrameText({ running: false, activeTitle: null, activeOpensBrowser: false })).toBe(
      "no frame yet — the last run left none.",
    );
  });

  it("reports the reason a screenshot failed, never a blank", () => {
    expect(frameErrorLine("the page was closed")).toBe("frame capture failed: the page was closed");
    expect(frameErrorLine("   ")).toBe("frame capture failed: unknown reason");
    expect(panelFrameText({ running: true, activeTitle: "Pick the host", activeOpensBrowser: true, reason: "timeout 8000s" })).toBe(
      "frame capture failed: timeout 8000s",
    );
    expect(
      stepFrameText({ hasFrame: false, error: "the page was closed", state: "running", opensBrowser: true }),
    ).toBe("frame capture failed: the page was closed");
  });

  it("keeps one answer per step: frame, reason, or `no frame yet`", () => {
    expect(stepFrameText({ hasFrame: true, state: "pass", opensBrowser: true })).toBe("browser seen in the panel");
    expect(stepFrameText({ hasFrame: false, state: "pending", opensBrowser: true })).toBe("nothing to show yet");
    expect(stepFrameText({ hasFrame: false, state: "running", opensBrowser: true })).toBe("no frame yet — the browser is starting.");
    // A source lookup that came from the cache never opened a browser: it says so, not "starting".
    expect(stepFrameText({ hasFrame: false, state: "pass", opensBrowser: true })).toBe("no frame yet — this step opened no browser.");
    expect(stepFrameText({ hasFrame: false, state: "info", opensBrowser: false })).toBe("no frame yet — this step opened no browser.");
  });
});

describe("the click fraction of a scaled frame", () => {
  // The same picture in the panel (531x266) and in the browser (1280x720): one fraction for both.
  const small = { left: 100, top: 50, width: 531, height: 266 };
  const big = { left: 0, top: 0, width: 1280, height: 720 };

  it("gives the same fraction for the same spot of the picture", () => {
    const a = framePoint(100 + small.width * 0.1, 50 + small.height * 0.2, small);
    const b = framePoint(big.width * 0.1, big.height * 0.2, big);
    expect(a.x).toBeCloseTo(0.1, 6);
    expect(a.y).toBeCloseTo(0.2, 6);
    expect(b.x).toBeCloseTo(a.x, 6);
    expect(b.y).toBeCloseTo(a.y, 6);
  });

  it("maps a click back to the right pixel of the page, at either size", () => {
    // The page is 1280x720; the panel shows it at 531x266. A click at 10 % / 20 % of the picture must reach the pixel
    // at 10 % / 20 % of the page, whatever size it was shown at.
    const click = (rect: typeof small, fx: number, fy: number) =>
      framePoint(rect.left + fx * rect.width, rect.top + fy * rect.height, rect);
    for (const rect of [small, big]) {
      const f = click(rect, 0.1, 0.2);
      expect(Math.round(f.x * 1280)).toBe(128);
      expect(Math.round(f.y * 720)).toBe(144);
    }
  });

  it("clamps a click on the border of the picture to 0..1", () => {
    expect(framePoint(0, 0, small)).toEqual({ x: 0, y: 0 });
    expect(framePoint(small.left + small.width + 40, small.top + small.height + 40, small)).toEqual({ x: 1, y: 1 });
    expect(framePoint(10, 10, { left: 0, top: 0, width: 0, height: 0 })).toEqual({ x: 0, y: 0 });
  });
});
