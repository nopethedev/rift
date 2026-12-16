/**
 * The sentence a failed capture gives, and the NopeCHA state.
 *
 * The owner's rows said "the browser exited without a result" for every job and it hid the cause. These tests keep the
 * real ending in the sentence: exit code, signal (137 = out of memory, 134 = a crash), the stage, the display, whether a
 * browser started, and the last 20 stderr lines. One test kills a real sidecar with SIGKILL and reads the sentence.
 */
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { capturePage, captureFailureText, exitSignal, nopechaStatus, sidecarFailureText, stderrTail, type SidecarEnding } from "./engine";

const PAGE = "https://lplaygo.com/e/o786oxjyk46z";

const ending = (over: Partial<SidecarEnding> = {}): SidecarEnding => ({
  code: 1,
  signal: null,
  stderr: [],
  display: null,
  headless: true,
  browserStarted: false,
  stage: null,
  ...over,
});

describe("a failed capture names the real ending", () => {
  it("says the exit code, the stage and the stderr, and never says 'without a result'", () => {
    const text = sidecarFailureText({
      ending: ending({ code: 1, stage: "extraction", stderr: ["Traceback (most recent call last):", "ModuleNotFoundError: No module named 'camoufox'"] }),
      url: PAGE,
      stageReason: "page had no player and no challenge",
    });
    expect(text).toContain(`sidecar exited 1 before stage extraction at ${PAGE}: page had no player and no challenge`);
    expect(text).toContain("display: not set (headless)");
    expect(text).toContain("the browser did not start");
    expect(text).toContain("stderr: Traceback (most recent call last): | ModuleNotFoundError: No module named 'camoufox'");
    expect(text).not.toMatch(/without a result/i);
    expect(text).not.toContain("Camoufox exited with code");
  });

  it("says out of memory by name for 137, and a crash for 134", () => {
    const killed = sidecarFailureText({ ending: ending({ code: 137, signal: "SIGKILL", display: ":99", headless: false, browserStarted: true }), url: PAGE });
    expect(killed).toContain("sidecar exited 137 (SIGKILL — likely out of memory: the container killed it)");
    expect(killed).toContain("display: :99 (headed)");
    expect(killed).toContain("the browser started");
    expect(killed).toContain("stderr: (no stderr)");

    const crash = sidecarFailureText({ ending: ending({ code: 134, signal: "SIGABRT" }), url: PAGE });
    expect(crash).toContain("(SIGABRT — the browser crashed (abort))");

    // The same signal, reported the other way Node reports it.
    expect(sidecarFailureText({ ending: ending({ code: -9, signal: null }), url: PAGE })).toContain("(SIGKILL — likely out of memory");
    expect(exitSignal(137, null)).toBe("SIGKILL");
    expect(exitSignal(null, "SIGSEGV")).toBe("SIGSEGV");
    expect(exitSignal(1, null)).toBeNull();
  });

  it("names the first stage when the sidecar died before any stage", () => {
    const text = captureFailureText(ending({ code: 2, stage: null }), PAGE);
    expect(text).toContain("before stage nav at");
    expect(text).toContain("sidecar exited 2");
  });

  it("keeps the last 20 stderr lines and drops the empty ones", () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
    const tail = stderrTail([...lines, "", "  "].join("\n"));
    expect(tail).toHaveLength(20);
    expect(tail[0]).toBe("line 11");
    expect(tail.at(-1)).toBe("line 30");
  });

  it("kills a real sidecar with SIGKILL and names the signal in the row error", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sidecar-kill-"));
    const script = path.join(dir, "fake-sidecar.sh");
    writeFileSync(
      script,
      ["#!/bin/sh", "head -n 1 >/dev/null", 'echo "sidecar: loading camoufox" >&2', 'echo "Killed" >&2', "kill -9 $$", ""].join("\n"),
      "utf8",
    );
    chmodSync(script, 0o755);
    const before = { py: process.env.CAMOUFOX_PYTHON, engine: process.env.WEB_DL_ENGINE, fixture: process.env.WEB_DL_FIXTURE };
    process.env.CAMOUFOX_PYTHON = script;
    delete process.env.WEB_DL_ENGINE;
    delete process.env.WEB_DL_FIXTURE;
    try {
      const error = await capturePage({ pageUrl: PAGE, host: "lplaygo", timeoutMs: 5_000, attempts: 1 }).catch((e: Error) => e);
      const message = (error as Error).message;
      expect(message).toMatch(/sidecar exited (137|no code) \(SIGKILL — likely out of memory/);
      expect(message).toContain("before stage nav at");
      expect(message).toContain("stderr: sidecar: loading camoufox | Killed");
      expect(message).not.toMatch(/without a result/i);
      // The row note keeps the same tail.
      expect((error as Error & { ending?: SidecarEnding }).ending?.stderr).toContain("Killed");
    } finally {
      if (before.py === undefined) delete process.env.CAMOUFOX_PYTHON;
      else process.env.CAMOUFOX_PYTHON = before.py;
      if (before.engine === undefined) delete process.env.WEB_DL_ENGINE;
      else process.env.WEB_DL_ENGINE = before.engine;
      if (before.fixture === undefined) delete process.env.WEB_DL_FIXTURE;
      else process.env.WEB_DL_FIXTURE = before.fixture;
    }
  }, 20_000);

  it("keeps the solver's own events in the capture log", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sidecar-solver-"));
    const script = path.join(dir, "fake-sidecar.sh");
    writeFileSync(
      script,
      [
        "#!/bin/sh",
        "head -n 1 >/dev/null",
        `echo '{"type":"solver","state":"asking","detail":"sitekey from the challenge frame URL"}'`,
        `echo '{"type":"solver","state":"token","detail":"512 characters in 4.2 s, sitekey from the challenge frame URL","seconds":4.2}'`,
        `echo '{"type":"page","finalUrl":"${PAGE}","title":"ok","html":"<html></html>","challenge":"solved","userAgent":"","cookies":"","bodyText":"","json":[]}'`,
        "",
      ].join("\n"),
      "utf8",
    );
    chmodSync(script, 0o755);
    const before = { py: process.env.CAMOUFOX_PYTHON, engine: process.env.WEB_DL_ENGINE, fixture: process.env.WEB_DL_FIXTURE };
    process.env.CAMOUFOX_PYTHON = script;
    delete process.env.WEB_DL_ENGINE;
    delete process.env.WEB_DL_FIXTURE;
    try {
      const cap = await capturePage({ pageUrl: PAGE, host: "lplaygo", timeoutMs: 5_000, attempts: 1 });
      expect(cap.log).toContain("solver: asking (sitekey from the challenge frame URL)");
      expect(cap.log).toContain("solver: token (512 characters in 4.2 s, sitekey from the challenge frame URL)");
    } finally {
      if (before.py === undefined) delete process.env.CAMOUFOX_PYTHON;
      else process.env.CAMOUFOX_PYTHON = before.py;
      if (before.engine === undefined) delete process.env.WEB_DL_ENGINE;
      else process.env.WEB_DL_ENGINE = before.engine;
      if (before.fixture === undefined) delete process.env.WEB_DL_FIXTURE;
      else process.env.WEB_DL_FIXTURE = before.fixture;
    }
  }, 20_000);
});

describe("nopechaStatus", () => {
  afterEach(() => {
    delete process.env.NOPECHA_KEY;
    delete process.env.NOPECHA_EXT_PATH;
  });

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
