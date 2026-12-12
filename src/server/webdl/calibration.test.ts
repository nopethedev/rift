/**
 * Saved manual clicks: a click is applied for its own host and page only, only when the automatic attempt failed, never
 * after the owner deletes it, and a bad point is refused before anything is saved or clicked.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import {
  calibrationPattern,
  calibrationPurposeFor,
  deleteCalibration,
  findCalibration,
  listCalibrations,
  markCalibrationUsed,
  patternMatches,
  readPoint,
  saveCalibration,
} from "./calibration";

const VOE = "https://voe.sx/e/x63dioldjm1y";
const VOE_OTHER = "https://voe.sx/e/aaaaaaaaaaaa";
const MIXDROP = "https://mixdrop.to/f/1vlrn34et6o8z3";

beforeEach(async () => {
  await db.calibration.deleteMany({});
});

describe("the pattern of a page", () => {
  it("keeps the host and the first path segment", () => {
    expect(calibrationPattern(VOE)).toBe("voe.sx/e/*");
    expect(calibrationPattern("https://dood.to/")).toBe("dood.to/*");
  });

  it("covers the same page shape and nothing else", () => {
    expect(patternMatches("voe.sx/e/*", VOE)).toBe(true);
    expect(patternMatches("voe.sx/e/*", VOE_OTHER)).toBe(true);
    expect(patternMatches("voe.sx/e/*", "https://voe.sx/d/x63dioldjm1y")).toBe(false);
    expect(patternMatches("voe.sx/e/*", MIXDROP)).toBe(false);
    expect(patternMatches("voe.sx/e/*", "not a url")).toBe(false);
  });
});

describe("a click point", () => {
  it("must sit inside the frame", () => {
    expect(() => readPoint({ x: -0.1, y: 0.5, width: 1280, height: 720 })).toThrow(/inside the frame/);
    expect(() => readPoint({ x: 0.5, y: 1.2, width: 1280, height: 720 })).toThrow(/inside the frame/);
    expect(() => readPoint({ x: 0.5, y: 0.5, width: 0, height: 720 })).toThrow(/at least 1 pixel/);
    expect(() => readPoint({ x: Number.NaN, y: 0.5, width: 1280, height: 720 })).toThrow(/two numbers/);
    expect(readPoint({ x: 0.25, y: 0.75, width: 1280, height: 720 })).toEqual({ x: 0.25, y: 0.75, width: 1280, height: 720 });
  });
});

describe("when a saved click is offered", () => {
  it("never when the automatic attempt worked", () => {
    expect(calibrationPurposeFor({ found: true, challenge: "solved" })).toBeNull();
    expect(calibrationPurposeFor({ found: true, challenge: "unsolved" })).toBeNull();
  });

  it("for the captcha when the challenge stayed up, for the player when no link came out", () => {
    expect(calibrationPurposeFor({ found: false, challenge: "unsolved" })).toBe("challenge");
    expect(calibrationPurposeFor({ found: false, challenge: "solved" })).toBe("extract");
    expect(calibrationPurposeFor({ found: false, challenge: "none" })).toBe("extract");
  });
});

describe("a saved calibration", () => {
  it("is applied for its own host only", async () => {
    const saved = await saveCalibration({ host: "voe", url: VOE, purpose: "challenge", point: { x: 0.3, y: 0.4, width: 1280, height: 720 } });
    expect(saved.pattern).toBe("voe.sx/e/*");
    expect((await findCalibration({ host: "voe", url: VOE_OTHER, purpose: "challenge" }))?.id).toBe(saved.id);
    // Another host never gets it, even when the page URL is the same.
    expect(await findCalibration({ host: "mixdrop", url: VOE, purpose: "challenge" })).toBeNull();
    expect(await findCalibration({ host: "voe", url: MIXDROP, purpose: "challenge" })).toBeNull();
  });

  it("is kept apart by purpose: a challenge click never runs as an extract click", async () => {
    const click = await saveCalibration({ host: "voe", url: VOE, purpose: "challenge", point: { x: 0.3, y: 0.4, width: 1280, height: 720 } });
    expect((await findCalibration({ host: "voe", url: VOE, purpose: "challenge" }))?.id).toBe(click.id);
    expect(await findCalibration({ host: "voe", url: VOE, purpose: "extract" })).toBeNull();
  });

  it("is gone the moment the owner deletes it", async () => {
    const saved = await saveCalibration({ host: "voe", url: VOE, purpose: "extract", point: { x: 0.8, y: 0.2, width: 1280, height: 720 } });
    expect(await deleteCalibration(saved.id)).toBe(true);
    expect(await findCalibration({ host: "voe", url: VOE, purpose: "extract" })).toBeNull();
    expect(await deleteCalibration(saved.id)).toBe(false);
    expect(await listCalibrations("voe")).toEqual([]);
  });

  it("replaces the older click for the same host, pattern and purpose", async () => {
    await saveCalibration({ host: "voe", url: VOE, purpose: "challenge", point: { x: 0.1, y: 0.1, width: 1280, height: 720 } });
    await saveCalibration({ host: "voe", url: VOE_OTHER, purpose: "challenge", point: { x: 0.9, y: 0.9, width: 800, height: 600 } });
    const all = await listCalibrations("voe");
    expect(all).toHaveLength(1);
    expect(all[0].x).toBe(0.9);
  });

  it("counts a use only when a run really applies it", async () => {
    const saved = await saveCalibration({ host: "voe", url: VOE, purpose: "challenge", point: { x: 0.3, y: 0.4, width: 1280, height: 720 } });
    expect(saved.uses).toBe(0);
    // Looking it up is not a use: an automatic success must not raise the counter.
    await findCalibration({ host: "voe", url: VOE, purpose: "challenge" });
    expect((await listCalibrations("voe"))[0].uses).toBe(0);
    await markCalibrationUsed(saved.id);
    const after = (await listCalibrations("voe"))[0];
    expect(after.uses).toBe(1);
    expect(after.lastUsedAt).toBeTruthy();
  });

  it("refuses a bad point before it saves anything", async () => {
    await expect(
      saveCalibration({ host: "voe", url: VOE, purpose: "challenge", point: { x: 2, y: 0.4, width: 1280, height: 720 } }),
    ).rejects.toThrow(/inside the frame/);
    expect(await listCalibrations()).toEqual([]);
  });
});
