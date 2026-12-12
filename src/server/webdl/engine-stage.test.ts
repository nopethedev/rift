/**
 * The sentence a failed capture gives, and the NopeCHA state. The owner's rows once said only
 * `Camoufox exited with code null` — these tests keep the stage in front of the reason and the exit code in the back.
 */
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { captureFailureText, nopechaStatus } from "./engine";

const PAGE = "https://lplaygo.com/e/o786oxjyk46z";

describe("a failed capture names its stage", () => {
  it("leads with the stage, the URL and the plain reason, and keeps the exit code as a suffix", () => {
    const text = captureFailureText(
      { stage: "extraction", url: PAGE, reason: "page had no player and no challenge" },
      "the browser did not finish within 45 s (2 attempt(s))",
      PAGE,
      1,
    );
    expect(text).toBe(`stage extraction (${PAGE}): page had no player and no challenge (browser exit code 1)`);
    expect(text).not.toContain("Camoufox exited with code");
    expect(text.startsWith("stage extraction")).toBe(true);
  });

  it("names the stage for a navigation failure and for a challenge that never cleared", () => {
    expect(captureFailureText({ stage: "nav", url: PAGE, reason: "navigation failed after 45.0 s: Timeout" }, null, PAGE)).toBe(
      `stage nav (${PAGE}): navigation failed after 45.0 s: Timeout`,
    );
    expect(
      captureFailureText({ stage: "challenge", url: PAGE, reason: "challenge: unsolved after 30 s" }, null, PAGE, null),
    ).toBe(`stage challenge (${PAGE}): challenge: unsolved after 30 s`);
  });

  it("says the URL even when no stage came back, and never just the exit code", () => {
    expect(captureFailureText(null, "the browser did not finish within 45 s (2 attempt(s))", PAGE)).toBe(
      `browser exited without a result (the browser did not finish within 45 s (2 attempt(s))) — url ${PAGE}`,
    );
    expect(captureFailureText(undefined, "   ", PAGE)).toBe(`browser exited without a result — url ${PAGE}`);
    expect(captureFailureText(null, null, PAGE)).not.toContain("Camoufox exited");
  });

  it("falls back to the page URL when the stage carries none", () => {
    expect(captureFailureText({ stage: "nav", url: "", reason: "no answer" }, null, PAGE)).toBe(
      `stage nav (${PAGE}): no answer`,
    );
  });
});

describe("nopechaStatus", () => {
  const withEnv = (env: Record<string, string | undefined>, fn: () => void) => {
    const before = { key: process.env.NOPECHA_KEY, path: process.env.NOPECHA_EXT_PATH };
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      fn();
    } finally {
      if (before.key === undefined) delete process.env.NOPECHA_KEY;
      else process.env.NOPECHA_KEY = before.key;
      if (before.path === undefined) delete process.env.NOPECHA_EXT_PATH;
      else process.env.NOPECHA_EXT_PATH = before.path;
    }
  };

  it("says why it is not loaded, and only says loaded when the key and the addon folder are both there", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "nopecha-"));
    withEnv({ NOPECHA_KEY: undefined, NOPECHA_EXT_PATH: dir }, () => {
      expect(nopechaStatus()).toMatchObject({ loaded: false });
      expect(nopechaStatus().detail).toContain("NOPECHA_KEY is not set");
    });
    withEnv({ NOPECHA_KEY: "sk-test", NOPECHA_EXT_PATH: dir }, () => {
      expect(nopechaStatus()).toEqual({ loaded: false, detail: `not loaded (no manifest.json in ${dir})` });
      mkdirSync(path.join(dir, "assets"), { recursive: true });
      writeFileSync(path.join(dir, "manifest.json"), "{}");
      expect(nopechaStatus()).toEqual({ loaded: true, detail: `loaded from ${dir}` });
    });
  });
});
