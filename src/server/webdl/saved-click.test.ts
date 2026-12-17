/**
 * One saved click, used before anything else. These tests fail when a matching saved click exists and the engine still
 * starts a manual hand-off, and when a second source parser appears beside the one in `sources/types.ts`.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { saveCalibration } from "./calibration";
import { savedClickFor } from "./resolve";

const PAGE = "http://127.0.0.1:8899/v/abZBM?gate=1";
const OTHER_PAGE = "http://127.0.0.1:8899/other/zzz";

beforeEach(async () => {
  await db.calibration.deleteMany({});
});

describe("a saved click that matches", () => {
  it("is found by the page's host name, the way the waiting row saves it", async () => {
    const saved = await saveCalibration({ host: "127.0.0.1", url: PAGE, purpose: "challenge", point: { x: 0.1, y: 0.2, width: 1280, height: 720 } });
    const hit = await savedClickFor({ id: "fixture" }, PAGE);
    expect(hit?.id).toBe(saved.id);
    expect(hit?.purpose).toBe("challenge");
  });

  it("is still found when an older row used the adapter id as its host", async () => {
    const saved = await saveCalibration({ host: "fixture", url: PAGE, purpose: "extract", point: { x: 0.1, y: 0.2, width: 1280, height: 720 } });
    expect((await savedClickFor({ id: "fixture" }, PAGE))?.id).toBe(saved.id);
  });

  it("does not match another page on the same host", async () => {
    await saveCalibration({ host: "127.0.0.1", url: PAGE, purpose: "challenge", point: { x: 0.1, y: 0.2, width: 1280, height: 720 } });
    expect(await savedClickFor({ id: "fixture" }, OTHER_PAGE)).toBeNull();
  });
});

describe("the sidecar uses the saved click before any hand-off", () => {
  const source = readFileSync(path.join(process.cwd(), "scripts", "browser", "capture.py"), "utf8");
  const watch = source.slice(source.indexOf("async def watch_page("), source.indexOf("async def attempt_page("));

  it("puts the saved click down before it waits for a content signal", () => {
    const click = watch.indexOf("apply_point(page, saved_point)");
    // The hand moves between two looks, so the wait carries the rng; the saved click still goes down before it.
    const wait = watch.indexOf("await wait_for_content(page, content_budget, rng)");
    expect(click).toBeGreaterThan(-1);
    expect(wait).toBeGreaterThan(-1);
    expect(click).toBeLessThan(wait);
  });

  it("never opens the hand-off before the saved click was tried", () => {
    const click = watch.indexOf("apply_point(page, saved_point)");
    const handoff = watch.indexOf("await handoff(page");
    expect(click).toBeGreaterThan(-1);
    expect(handoff).toBeGreaterThan(-1);
    expect(click).toBeLessThan(handoff);
  });
});

describe("the source answer has one parser", () => {
  it("is the only place in sources/ that calls JSON.parse", () => {
    const dir = path.join(process.cwd(), "src/server/webdl/sources");
    const callers = readdirSync(dir)
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
      .filter((name) => readFileSync(path.join(dir, name), "utf8").includes("JSON.parse("));
    expect(callers).toEqual(["types.ts"]);
  });

  it("reads the owner's bare array through that one parser", async () => {
    const { parseProviderJson } = await import("./sources/types");
    const out = parseProviderJson(
      { body: JSON.stringify([{ link: "https://lplaygo.com/e/o786oxjyk46z", host: "luluvdoo.com", host_id: 68 }]), status: 200 },
      "link",
    );
    expect(JSON.stringify(out)).toContain("lplaygo.com/e/o786oxjyk46z");
  });
});
