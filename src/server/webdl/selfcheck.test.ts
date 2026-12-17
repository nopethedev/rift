import { beforeEach, describe, expect, it } from "vitest";
import { HttpError } from "@/server/api";
import {
  SELF_CHECK_CAP_MS,
  selfCheckPath,
  selfCheckSettled,
  selfCheckView,
  startSelfCheck,
  stopSelfCheck,
  type SelfCheckEnv,
  type SelfCheckView,
} from "./selfcheck";

const env: SelfCheckEnv = {
  headless: "false",
  display: ":99",
  browser: "playwright-captcha 0.1.5 · patchright 1.64.4 · playwright 1.66.0",
  ffmpeg: "ffmpeg version 7.0.2-static",
  nopecha: "not loaded · not used (Chromium loads no browser addon; playwright-captcha handles challenges)",
  solver: "solver: healthy (0 solving, 0 queued) at http://127.0.0.1:8191",
  commit: "ed00038",
  image: "ghcr.io/nopethedev/rift:sha-ed00038",
  node: "v22.0.0",
};

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Stop anything left over, so one test cannot see another test's run. */
beforeEach(async () => {
  if (selfCheckView().running) {
    stopSelfCheck("test reset");
    await selfCheckSettled(2000);
  }
});

describe("the self check runner", () => {
  it("keeps a pass and a fail side by side, each with its own reason and duration", async () => {
    const view = startSelfCheck({
      env: async () => env,
      checks: [
        { id: "one", name: "Full job through the fixture host", path: "headed", run: async () => "row imported · 8 388 608 bytes" },
        {
          id: "two",
          name: "Page that never clears",
          path: "headed",
          run: async () => {
            throw new Error("challenge: unsolved after 30.0 s: the page still shows the challenge");
          },
        },
      ],
    });
    expect(view.running).toBe(true);
    expect(view.env).toBeNull();
    expect(view.capMs).toBe(SELF_CHECK_CAP_MS);
    await selfCheckSettled(2000);
    const done = selfCheckView();
    expect(done.running).toBe(false);
    expect(done.env).toEqual(env);
    expect(done.path).toBe(selfCheckPath());
    expect(done.results.map((r) => [r.id, r.ok])).toEqual([
      ["one", true],
      ["two", false],
    ]);
    expect(done.results[0].detail).toBe("row imported · 8 388 608 bytes");
    expect(done.results[0].path).toBe("headed");
    expect(done.results[0].ms).toBeGreaterThanOrEqual(0);
    expect(done.results[1].detail).toContain("challenge: unsolved after 30.0 s");
    expect(done.summary).toBe("1 of 2 passed · 1 failed");
    expect(done.stopped).toBeNull();
  });

  it("shows a headed path that cannot start as a visible fail, never a skip", async () => {
    startSelfCheck({
      env: async () => ({ ...env, headless: "true", display: null }),
      checks: [
        { id: "frames", name: "A frame for the step", path: "headless", run: async () => "2 frame(s)" },
        {
          id: "other-path",
          name: "Headed browser path (Xvfb)",
          path: "headed",
          run: async () => {
            throw new Error("the headed browser needs a display (DISPLAY is not set)");
          },
        },
      ],
    });
    await selfCheckSettled(2000);
    const done = selfCheckView();
    const headed = done.results.find((r) => r.id === "other-path")!;
    expect(headed.ok).toBe(false);
    expect(headed.path).toBe("headed");
    expect(headed.detail).toBe("the headed browser needs a display (DISPLAY is not set)");
    expect(done.results).toHaveLength(2);
    expect(done.summary).toBe("1 of 2 passed · 1 failed");
  });

  it("stops cleanly when a check runs past the cap", async () => {
    const startedAt = Date.now();
    startSelfCheck({
      env: async () => env,
      capMs: 200,
      checks: [
        { id: "hang", name: "A check that never ends", path: "headless", run: () => new Promise<string>(() => {}) },
        { id: "never", name: "A check that never starts", path: "headless", run: async () => "not reached" },
      ],
    });
    await selfCheckSettled(3000);
    const done = selfCheckView();
    expect(done.running).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(2000);
    expect(done.stopped).toBe("the 200 ms cap");
    expect(done.results.at(-1)).toMatchObject({ id: "cap", ok: false, path: "headless" });
    expect(done.results.at(-1)!.detail).toBe("stopped: the 200 ms cap");
    expect(done.results.some((r) => r.id === "never")).toBe(false);
    expect(done.summary).toBe("0 of 1 passed · 1 failed");
    expect(done.finishedAt).not.toBeNull();
  });

  it("refuses a second run while one is going, and accepts one after it ends", async () => {
    startSelfCheck({
      env: async () => env,
      checks: [{ id: "slow", name: "A slow check", path: "headless", run: async () => { await wait(150); return "ok"; } }],
    });
    let caught: unknown = null;
    try {
      startSelfCheck({ env: async () => env, checks: [] });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(HttpError);
    expect((caught as HttpError).status).toBe(409);
    await selfCheckSettled(2000);
    const again: SelfCheckView = startSelfCheck({
      env: async () => env,
      checks: [{ id: "fast", name: "A fast check", path: "headless", run: async () => "ok" }],
    });
    expect(again.running).toBe(true);
    expect(again.results).toHaveLength(0);
    await selfCheckSettled(2000);
    expect(selfCheckView().results.map((r) => r.id)).toEqual(["fast"]);
  });

  it("names the configured browser path from WEB_DL_HEADLESS", () => {
    const before = process.env.WEB_DL_HEADLESS;
    try {
      delete process.env.WEB_DL_HEADLESS;
      expect(selfCheckPath()).toBe("headless");
      process.env.WEB_DL_HEADLESS = "true";
      expect(selfCheckPath()).toBe("headless");
      process.env.WEB_DL_HEADLESS = "false";
      expect(selfCheckPath()).toBe("headed");
    } finally {
      if (before === undefined) delete process.env.WEB_DL_HEADLESS;
      else process.env.WEB_DL_HEADLESS = before;
    }
  });
});
