/**
 * The page a calibrate action opens for a host, and the plain words a saved click is shown with.
 *
 * The owner opens a live page at any time, so Rift must find the right page by itself: the newest row of that host first,
 * the newest saved click for it after that, and a clear refusal when it has no page at all.
 */
import { describe, expect, it } from "vitest";
import { calibrationPurposeLabel } from "./calibration";
import { startCalibrationForHost } from "./calibrate";
import { hostPageLine, lastPageForHost, pageFromPattern, pageUrlFromMagnet, type HostPageDeps } from "./calibrate-page";

/** A deps set with no database: `hostOf` reads the domain the way the real adapter registry does. */
const deps = (o: {
  pages?: (string | null)[];
  saved?: { domain: string; pattern: string }[];
}): Partial<HostPageDeps> => ({
  downloads: async () => (o.pages ?? []).map((magnet) => ({ magnet })),
  calibrations: async () => o.saved ?? [],
  hostOf: (url) => {
    const host = new URL(url).hostname;
    return host === "voe.sx" ? "voe" : host === "dood.to" ? "dood" : null;
  },
});

describe("the page behind a host row", () => {
  it("is the URL the manager stored after the webdl: prefix", () => {
    expect(pageUrlFromMagnet("webdl:https://voe.sx/e/x63dioldjm1y")).toBe("https://voe.sx/e/x63dioldjm1y");
  });

  it("is never a torrent magnet or a broken value", () => {
    expect(pageUrlFromMagnet("magnet:?xt=urn:btih:abc")).toBeNull();
    expect(pageUrlFromMagnet(null)).toBeNull();
    expect(pageUrlFromMagnet("webdl:")).toBeNull();
    expect(pageUrlFromMagnet("webdl:not a url")).toBeNull();
    expect(pageUrlFromMagnet("webdl:ftp://voe.sx/e/x")).toBeNull();
  });
});

describe("the page of a saved click", () => {
  it("keeps the domain and the first path segment", () => {
    expect(pageFromPattern("voe.sx", "voe.sx/e/*")).toBe("https://voe.sx/e");
    expect(pageFromPattern("dood.to", "dood.to/*")).toBe("https://dood.to");
  });

  it("says nothing when there is nothing to build it from", () => {
    expect(pageFromPattern("", "")).toBeNull();
  });
});

describe("the page a calibrate action opens", () => {
  it("is the newest row of that host, not a row of another host", async () => {
    const page = await lastPageForHost(
      "voe",
      deps({ pages: ["webdl:https://dood.to/f/1vlrn34et6o8z3", "webdl:https://voe.sx/e/newest", "webdl:https://voe.sx/e/older"] }),
    );
    expect(page).toEqual({ pageUrl: "https://voe.sx/e/newest", host: "voe", from: "download" });
    expect(hostPageLine(page!)).toBe("the page of the last voe row");
  });

  it("falls back to the newest saved click of that host", async () => {
    const page = await lastPageForHost("voe", deps({ pages: ["magnet:?xt=urn:btih:abc"], saved: [{ domain: "voe.sx", pattern: "voe.sx/e/*" }] }));
    expect(page?.pageUrl).toBe("https://voe.sx/e");
    expect(page?.from).toBe("calibration");
    expect(hostPageLine(page!)).toBe("the page of the last saved voe click");
  });

  it("is null when Rift has never seen a page for that host", async () => {
    expect(await lastPageForHost("voe", deps({ pages: ["webdl:https://dood.to/f/1"] }))).toBeNull();
    expect(await lastPageForHost("voe", deps({}))).toBeNull();
  });

  it("refuses an empty host before any lookup", async () => {
    await expect(lastPageForHost("  ", deps({}))).rejects.toThrow(/needs a host/);
  });
});

describe("the calibrate action for a host", () => {
  it("says no page is known, instead of opening a wrong one", async () => {
    await expect(
      startCalibrationForHost({ host: "voe", purpose: "challenge", deps: deps({ pages: [] }) }),
    ).rejects.toThrow(/No page is known for voe yet/);
  });
});

describe("what a saved click is for, in plain words", () => {
  it("names the challenge and the player", () => {
    expect(calibrationPurposeLabel("challenge")).toBe("get past the captcha");
    expect(calibrationPurposeLabel("extract")).toBe("start the video");
  });
});
