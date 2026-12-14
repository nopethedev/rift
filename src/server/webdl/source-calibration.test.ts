/**
 * The source page as a calibration target.
 *
 * The source endpoint (`primesrc.me/api/v1/l?key=…`) sits behind Cloudflare and fails before any host row exists, so it
 * must be calibratable on its own: opened with purpose `challenge`, saved under the host name `source`, found only for
 * its own domain and page, and applied only AFTER its own automatic attempt failed.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { calibrationTarget } from "./calibrate";
import { findCalibration, saveCalibration, SOURCE_CALIBRATION_HOST } from "./calibration";
import { forgetSourceKey, isSourcePage, lastSourceKey, rememberSourceKey, sourcePageUrl } from "./sources/page";
import { sourceCaptureOptions, SOURCE_CLICK_CLEARED, SOURCE_CLICK_STILL_UP } from "./sources/session";

const SOURCE = "https://primesrc.test/api/v1";
const LINK = `${SOURCE}/l?key=abc123`;
const OTHER = "https://other-mirror.test/api/v1/l?key=abc123";

const withEnv = async <T>(base: string, run: () => Promise<T>): Promise<T> => {
  const previous = process.env.WEB_DL_SOURCE_URL;
  process.env.WEB_DL_SOURCE_URL = base;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.WEB_DL_SOURCE_URL;
    else process.env.WEB_DL_SOURCE_URL = previous;
  }
};

beforeEach(async () => {
  forgetSourceKey();
  await db.calibration.deleteMany({});
});

describe("the source page is a target of its own", () => {
  it("accepts the full /l link and saves it under the source host name", async () => {
    await withEnv(SOURCE, async () => {
      const target = calibrationTarget({ host: "", pageUrl: LINK });
      expect(target.host).toBe(SOURCE_CALIBRATION_HOST);
      expect(target.sourcePage).toBe(true);
      // It is not a video host: no adapter is looked for, and there is no player to click.
      expect(target.clickText).toEqual([]);
    });
  });

  it("is recognised by the configured source host and by the /l shape", async () => {
    await withEnv(SOURCE, async () => {
      expect(isSourcePage(LINK)).toBe(true);
      // Any mirror with the endpoint shape counts: the owner's link is never tied to one domain.
      expect(isSourcePage(OTHER)).toBe(true);
      expect(isSourcePage("https://voe.sx/e/abc")).toBe(false);
      expect(isSourcePage("not a url")).toBe(false);
    });
  });

  it("opens the configured /l page from the source domain alone, with the key it saw last", async () => {
    await withEnv(SOURCE, async () => {
      // No key seen yet and no link: nothing to open, and the caller says so in plain words.
      expect(sourcePageUrl("")).toBeNull();
      rememberSourceKey(LINK);
      expect(lastSourceKey()).toBe("abc123");
      expect(sourcePageUrl("")).toBe(`${SOURCE}/l?key=abc123`);
      expect(sourcePageUrl("primesrc.test")).toBe(`${SOURCE}/l?key=abc123`);
      // The full link is kept exactly as pasted.
      expect(sourcePageUrl(LINK)).toBe(LINK);
    });
  });
});

describe("a saved source click", () => {
  it("is found for its own page, and never for a host page or another domain", async () => {
    await withEnv(SOURCE, async () => {
      const saved = await saveCalibration({
        host: SOURCE_CALIBRATION_HOST,
        url: LINK,
        purpose: "challenge",
        point: { x: 0.5, y: 0.4, width: 1280, height: 720 },
      });
      expect(saved.host).toBe("source");
      expect(saved.pattern).toBe("primesrc.test/api/*");
      // Its own page: found.
      expect((await findCalibration({ host: "source", url: LINK, purpose: "challenge" }))?.id).toBe(saved.id);
      // Another domain: never.
      expect(await findCalibration({ host: "source", url: OTHER, purpose: "challenge" })).toBeNull();
      // A video host row looks under its own domain name, so it can never pick this point up.
      expect(await findCalibration({ host: "primesrc.test", url: LINK, purpose: "challenge" })).toBeNull();
    });
  });

  it("tells the source call to apply it after the automatic attempt, not before", () => {
    const options = sourceCaptureOptions({ url: LINK, origin: SOURCE, strategies: ["same-context"] });
    expect(options.calibrationAfter).toBe(true);
  });
});

describe("the sidecar applies the source click after its own attempt", () => {
  const py = readFileSync(path.join(process.cwd(), "scripts", "camoufox", "capture.py"), "utf8");

  it("keeps the early click for host pages only", () => {
    // The early block in `solve_challenge` is skipped for a source call, and for a live calibration session: the stored
    // point is exactly what the admin is there to replace.
    expect(py).toContain('if saved_point.get("purpose") == "challenge" and not calibration_after and not live:');
    // So is the one that opens a host page before its own attempt.
    expect(py).toContain('and not JOB.get("calibrationAfter")');
    expect(py).toContain('and not JOB.get("calibrate")');
  });

  it("holds a saved host click until a tick box is really on the page", () => {
    // A spinner page has nothing to hit: the point goes down only once a box is measurable, and the row says it waits.
    expect(py).toContain("if await widget_point(page) is None:");
    expect(py).toContain('log("the saved click waits: this page shows no tick box yet")');
  });

  it("puts the point down once the automatic attempt has failed, then re-checks the page", () => {
    // The automatic attempt is the solver's token now: the saved source click runs after it, once, while the page is
    // really a challenge.
    expect(py).toContain("if calibration_after and saved_point.get(\"purpose\") == \"challenge\":");
    expect(py).toContain('emit({"type": "calibration", "used": "challenge", "url": page.url, "timing": "after-attempt"})');
    // The page is re-checked after the click, and the answer travels to the row.
    expect(py).toContain("await wait_challenge_cleared(page, min(CLICK_SETTLE_S");
    expect(py).toContain('"cleared": cleared');
  });
});

describe("the row wording", () => {
  it("says the page cleared, or names the setting that gives the next try more time", () => {
    expect(SOURCE_CLICK_CLEARED).toContain("used the saved source click");
    expect(SOURCE_CLICK_CLEARED).toContain("the page cleared");
    expect(SOURCE_CLICK_STILL_UP).toContain("still showing");
    expect(SOURCE_CLICK_STILL_UP).toContain("Cloudflare click budget in settings");
  });
});
