/**
 * The self check block renders what the container reported: the environment, one line per check with its browser path, the
 * pass/fail badge and the plain reason. These tests render the same component the page uses.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { SelfCheckView } from "@/server/webdl/selfcheck";
import { SelfCheckBody, envRows, PATH_LABEL, selfCheckTone } from "./selfcheck-view";

const view = (patch: Partial<SelfCheckView> = {}): SelfCheckView => ({
  running: false,
  startedAt: 1,
  finishedAt: 2,
  capMs: 360_000,
  path: "headed",
  env: {
    headless: "false",
    display: ":99",
    browser: "playwright-captcha 0.1.5 · patchright 1.64.4 · playwright 1.66.0",
    ffmpeg: "ffmpeg version 7.0.2-static",
    nopecha: "not loaded · not used (Chromium loads no browser addon; playwright-captcha handles challenges)",
    solver: "solver: playwright-captcha 0.1.5 · patchright 1.64.4 · playwright 1.66.0",
    commit: "ed00038",
    image: "ghcr.io/nopethedev/rift-webdl:sha-ed00038",
    node: "v22.14.0",
  },
  results: [
    { id: "chain", name: "Full job through the fixture host", path: "headed", ok: true, detail: "row imported · 8388608 bytes · sha256 13f08f59e8cc… · 2 frame(s)", ms: 18_400 },
    { id: "blocked", name: "Page that never clears", path: "headed", ok: false, detail: "challenge: unsolved after 33.2 s · budget 30 s · no media request", ms: 33_200 },
  ],
  summary: "1 of 2 passed · 1 failed",
  error: null,
  stopped: null,
  ...patch,
});

const html = (v: SelfCheckView | null) => renderToStaticMarkup(createElement(SelfCheckBody, { view: v }));

describe("the self check block", () => {
  it("shows the environment the container reported", () => {
    const out = html(view());
    for (const text of ["Environment", "WEB_DL_HEADLESS", "false", "display", ":99", "playwright-captcha 0.1.5 · patchright 1.64.4 · playwright 1.66.0", "ffmpeg version 7.0.2-static", "not loaded · not used (Chromium loads no browser addon; playwright-captcha handles challenges)", "ed00038", "sha-ed00038", "v22.14.0"]) {
      expect(out).toContain(text);
    }
    expect(envRows(view().env).map((r) => r.label)).toEqual(["WEB_DL_HEADLESS", "display", "browser", "ffmpeg", "nopecha", "solver", "commit", "image", "node"]);
    expect(envRows(null)).toEqual([]);
  });

  it("shows each result with its browser path, its state and its reason", () => {
    const out = html(view());
    expect(out).toContain("Full job through the fixture host");
    expect(out).toContain(PATH_LABEL.headed);
    expect(out).toContain("pass");
    expect(out).toContain("row imported");
    expect(out).toContain("Page that never clears");
    expect(out).toContain("fail");
    expect(out).toContain("challenge: unsolved after 33.2 s");
    expect(out).toContain("18.4 s");
    expect(out).toContain("1 of 2 passed · 1 failed");
  });

  it("says what the button does before the first run", () => {
    const out = html(null);
    expect(out).toContain("Run self check");
    expect(out).toContain("fixture host");
    expect(selfCheckTone(null)).toEqual({ tone: "default", label: "not run" });
  });

  it("marks a cut-short run and a failed run", () => {
    expect(html(view({ stopped: "the 6 minute cap", summary: "2 of 3 passed · 1 failed" }))).toContain("stopped: the 6 minute cap");
    expect(selfCheckTone(view())).toEqual({ tone: "red", label: "failed" });
    expect(selfCheckTone(view({ results: [view().results[0]], summary: "1 of 1 passed" }))).toEqual({ tone: "green", label: "passed" });
    expect(selfCheckTone(view({ running: true }))).toEqual({ tone: "accent", label: "running" });
    expect(html(view({ results: [], running: true, path: "headless", summary: null }))).toContain("running on headless");
  });
});
