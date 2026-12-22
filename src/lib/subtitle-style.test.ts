import { describe, expect, it } from "vitest";
import { DEFAULT_STYLE, HEIGHTS, SIZES, bottomPx, cleanDelay, cleanStyle, delayLabel, fontPx, pictureRect, shiftCues, step } from "./subtitle-style";

describe("cleanStyle", () => {
  it("fills in what is missing or unknown", () => {
    expect(cleanStyle(undefined)).toEqual(DEFAULT_STYLE);
    expect(cleanStyle({ size: 150, height: 999, color: "pink", background: "none" })).toEqual({ ...DEFAULT_STYLE, size: 150, background: "none" });
  });
  it("has its defaults among the steps", () => {
    expect(SIZES).toContain(DEFAULT_STYLE.size);
    expect(HEIGHTS).toContain(DEFAULT_STYLE.height);
  });
});

it("step stays within the list", () => {
  expect(step(SIZES, 100, 1)).toBe(125);
  expect(step(SIZES, 200, 1)).toBe(200);
  expect(step(SIZES, 60, -1)).toBe(60);
});

describe("placement", () => {
  it("finds the picture between the black bars", () => {
    expect(pictureRect(1920, 1080, 1920, 1080)).toEqual({ left: 0, top: 0, width: 1920, height: 1080 });
    const wide = pictureRect(1920, 1080, 1920, 800);
    expect(wide.top).toBe(140);
    expect(pictureRect(1000, 500, 0, 0)).toEqual({ left: 0, top: 0, width: 1000, height: 500 }); // not loaded yet
  });
  it("measures the height from the picture, not from the screen", () => {
    expect(bottomPx(pictureRect(1920, 1080, 1920, 1080), 1080, 10, 0)).toBe(108);
    expect(bottomPx(pictureRect(1920, 1080, 1920, 800), 1080, 10, 0)).toBe(220);
    // phone held upright: right under the small picture, not at the bottom of the screen
    expect(bottomPx(pictureRect(390, 844, 1920, 1080), 844, 0, 100)).toBeGreaterThan(300);
  });
  it("moves above the controls", () => expect(bottomPx(pictureRect(1920, 1080, 1920, 1080), 1080, 4, 130)).toBe(130));
  it("keeps the text readable on a phone and the same on a wide film", () => {
    expect(fontPx(pictureRect(390, 844, 1920, 1080), 844, 100)).toBe(16);
    expect(fontPx(pictureRect(1920, 1080, 1920, 800), 1080, 100)).toBe(fontPx(pictureRect(1920, 1080, 1920, 1080), 1080, 100));
    expect(fontPx(pictureRect(1920, 1080, 1920, 1080), 1080, 200)).toBeCloseTo(103.68);
  });
});

describe("timing", () => {
  it("shifts from the original times, however often it runs", () => {
    const cues = [{ startTime: 1, endTime: 2 }, { startTime: 3, endTime: 4 }];
    shiftCues(cues, 0.5); shiftCues(cues, 0.5); shiftCues(cues, -0.75);
    expect(cues).toEqual([{ startTime: 0.25, endTime: 1.25 }, { startTime: 2.25, endTime: 3.25 }]);
    shiftCues(cues, 0);
    expect(cues).toEqual([{ startTime: 1, endTime: 2 }, { startTime: 3, endTime: 4 }]);
    expect(() => shiftCues(null, 1)).not.toThrow();
  });
  it("rounds and limits the delay", () => {
    expect(cleanDelay(0.3)).toBe(0.25);
    expect(cleanDelay(-500)).toBe(-60);
    expect(cleanDelay(Number.NaN)).toBe(0);
    expect([delayLabel(0), delayLabel(0.5), delayLabel(-1.25)]).toEqual(["0 s", "+0.5 s", "−1.25 s"]);
  });
});
