import { describe, expect, it } from "vitest";
import { chase, nearestOffset } from "./glide";

describe("nearestOffset", () => {
  it("does not move for something already inside the margins", () => expect(nearestOffset(500, 300, 500, 1000, 200, 200, 5000)).toBe(500));
  it("moves just enough at either end", () => {
    expect(nearestOffset(500, 900, 1100, 1000, 200, 200, 5000)).toBe(800);
    expect(nearestOffset(500, 50, 250, 1000, 200, 200, 5000)).toBe(350);
  });
  it("shows the start of something that doesn't fit, and stays inside the page", () => {
    expect(nearestOffset(0, 300, 2000, 1000, 200, 200, 5000)).toBe(100);
    expect(nearestOffset(100, -500, -300, 1000, 200, 200, 5000)).toBe(0);
    expect(nearestOffset(4900, 900, 1300, 1000, 200, 200, 5000)).toBe(5000);
  });
});

describe("chase", () => {
  it("always arrives, also with whole-pixel scrolling", () => {
    let at = 0, frames = 0;
    while (at !== 1000 && frames < 200) { at = Math.round(chase(at, 1000, 16)); frames++; }
    expect(at).toBe(1000);
    expect(frames).toBeLessThan(60);
  });
  it("never overshoots", () => expect(chase(0, -100, 50)).toBeGreaterThan(-100));
});
