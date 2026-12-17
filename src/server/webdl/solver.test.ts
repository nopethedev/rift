/**
 * The click solver's status check: only the sidecar's Python packages matter now. No internet and no real browser are
 * needed: a tiny shell script stands in for the Python interpreter so every branch is covered.
 */
import { afterEach, describe, expect, it } from "vitest";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { solverHealth, solverLine, solverOff } from "./solver";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A fake Python: a shell script that prints `line` and exits with `code`. */
async function fakePython(line: string, code = 0): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "webdl-solver-test-"));
  dirs.push(dir);
  const file = path.join(dir, "python");
  await writeFile(file, `#!/bin/sh\nprintf '%s\\n' '${line.replace(/'/g, "'\\''")}'\nexit ${code}\n`);
  await chmod(file, 0o755);
  return file;
}

describe("the solver switch", () => {
  it("is turned off by WEB_DL_SOLVER=off or the older WEB_DL_CFSOLVE=off", () => {
    expect(solverOff({ WEB_DL_SOLVER: "off" })).toBe(true);
    expect(solverOff({ WEB_DL_SOLVER: " OFF " })).toBe(true);
    expect(solverOff({ WEB_DL_CFSOLVE: "off" })).toBe(true);
    expect(solverOff({ WEB_DL_SOLVER: "on" })).toBe(false);
    expect(solverOff({})).toBe(false);
  });
});

describe("ask the sidecar's Python for the packages", () => {
  it("reports the versions playwright-captcha and the Chromium drivers print", async () => {
    const python = await fakePython("playwright-captcha 0.1.5 · patchright 1.64.4 · playwright 1.66.0");
    const health = await solverHealth({ python, env: {} });
    expect(health).toEqual({
      ok: true,
      kind: "ok",
      detail: "playwright-captcha 0.1.5 · patchright 1.64.4 · playwright 1.66.0",
    });
    expect(solverLine(health)).toBe("solver: playwright-captcha 0.1.5 · patchright 1.64.4 · playwright 1.66.0");
  });

  it("says plainly when playwright-captcha is not installed", async () => {
    const python = await fakePython("playwright-captcha is not installed", 1);
    const health = await solverHealth({ python, env: {} });
    expect(health.ok).toBe(false);
    expect(health.kind).toBe("down");
    expect(health.detail).toContain("playwright-captcha is not installed");
    expect(solverLine(health)).toBe(`solver: not available (playwright-captcha is not installed (${python}))`);
  });

  it("names a python that is not there", async () => {
    const python = path.join(os.tmpdir(), `webdl-no-python-${process.pid}-${Date.now()}`);
    const health = await solverHealth({ python, env: {} });
    expect(health.ok).toBe(false);
    expect(health.kind).toBe("down");
    expect(health.detail).toBe(`python not found (${python})`);
    expect(solverLine(health)).toContain("solver: not available");
  });

  it("says the click solver is off without starting Python", async () => {
    const health = await solverHealth({ python: "/nonexistent/python", env: { WEB_DL_SOLVER: "off" } });
    expect(health).toEqual({ ok: false, kind: "off", detail: "turned off (WEB_DL_SOLVER=off)" });
    expect(solverLine(health)).toBe("solver: turned off (WEB_DL_SOLVER=off)");
    const legacy = await solverHealth({ python: "/nonexistent/python", env: { WEB_DL_CFSOLVE: "off" } });
    expect(legacy.kind).toBe("off");
  });
});
