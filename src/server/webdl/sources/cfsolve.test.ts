/**
 * cfsolve (the Rust Cloudflare solver): the fake binary's output parsing, the source `/l` flow that clears a challenge,
 * the token path, failures that fall back to the browser + EzSolver path, and the image/docs wiring.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CFSOLVE_COMMIT,
  CFSOLVE_UA,
  cfsolveStatusLine,
  runCfsolve,
  sanitizeCfsolveText,
  type CfsolveAttempt,
} from "./cfsolve";
import { forgetSourceSessions, fetchJsonFromPage } from "./session";
import { CHALLENGE_HTML, MOVIE_LINK } from "./fixtures";
import type { CaptureResult } from "../engine";

const URL_L = "https://primesrc.test/api/v1/l?key=_ot5l";
const ENV_KEYS = [
  "CFSOLVE_BIN",
  "CFSOLVE_PROFILE",
  "CFSOLVE_COMMIT",
  "CFSOLVE_TIMEOUT_S",
  "WEB_DL_CFSOLVE",
  "WEB_DL_SOLVER",
] as const;
const savedEnv: Record<string, string | undefined> = {};
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cfsolve-test-"));
  tempDirs.push(dir);
  return dir;
}

function fakeBinary(dir: string, body: string): string {
  const file = path.join(dir, "fake-cfsolve");
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

function fakeProfile(dir: string, ua = "Mozilla/5.0 (test cfsolve UA)"): string {
  const file = path.join(dir, "safari-26-ios.json");
  writeFileSync(file, JSON.stringify({ transport: { headers: { "User-Agent": ua } } }));
  return file;
}

const pageOf = (over: Partial<CaptureResult>): CaptureResult =>
  ({
    finalUrl: URL_L,
    title: "",
    html: "",
    requests: [],
    userAgent: "Mozilla/5.0 (browser)",
    cookies: "cf_clearance=from-browser",
    challenge: "none",
    log: [],
    json: [],
    ...over,
  }) as CaptureResult;

beforeEach(() => {
  forgetSourceSessions();
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  forgetSourceSessions();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe("cfsolve status line", () => {
  it("names the installed binary, pinned commit and profile, or why it is absent", () => {
    expect(cfsolveStatusLine({ WEB_DL_CFSOLVE: "off" })).toBe("cfsolve: turned off (WEB_DL_CFSOLVE=off)");
    expect(cfsolveStatusLine({ CFSOLVE_BIN: "/nonexistent/cfsolve" })).toContain("cfsolve: not installed");
    const dir = tempDir();
    const bin = fakeBinary(dir, "exit 0");
    const profile = fakeProfile(dir);
    expect(cfsolveStatusLine({ CFSOLVE_BIN: bin, CFSOLVE_PROFILE: path.join(dir, "missing.json"), CFSOLVE_COMMIT })).toContain(
      "profile",
    );
    const line = cfsolveStatusLine({ CFSOLVE_BIN: bin, CFSOLVE_PROFILE: profile, CFSOLVE_COMMIT });
    expect(line).toBe(`cfsolve: installed (${bin}, commit ${CFSOLVE_COMMIT.slice(0, 7)}, profile safari-26-ios.json)`);
  });
});

describe("runCfsolve", () => {
  it("runs the challenge CLI with --page/--solve/--fingerprint (and --proxy), then returns cf_clearance", async () => {
    const dir = tempDir();
    const argsFile = path.join(dir, "args");
    const bin = fakeBinary(dir, `printf '%s\\n' "$@" > '${argsFile}'\nprintf 'cf_clearance=abc123\\n'`);
    const profile = fakeProfile(dir);
    process.env.CFSOLVE_BIN = bin;
    process.env.CFSOLVE_PROFILE = profile;
    const result = await runCfsolve(URL_L, { proxy: "http://proxy.test:8080", timeoutMs: 5_000 });
    expect(result.ok).toBe(true);
    expect(result.kind).toBe("clearance");
    expect(result.cookie).toBe("cf_clearance=abc123");
    expect(result.userAgent).toBe("Mozilla/5.0 (test cfsolve UA)");
    expect(result.detail).toBe("clearance ok");
    const args = readFileSync(argsFile, "utf8").trim().split("\n");
    expect(args.slice(0, 2)).toEqual(["--page", URL_L]);
    expect(args).toContain("--solve");
    expect(args).toEqual(expect.arrayContaining(["--fingerprint", profile, "--proxy", "http://proxy.test:8080"]));
    expect(args.some((arg) => arg.includes("cfsolve-"))).toBe(true);
    // The temporary solving directory is removed after the run.
    const solvingDir = args.find((arg) => arg.includes(`${path.sep}cfsolve-`))!;
    expect(existsSync(solvingDir)).toBe(false);
  });

  it("returns a Turnstile token from stdout", async () => {
    const dir = tempDir();
    process.env.CFSOLVE_BIN = fakeBinary(dir, "printf '0.abc.def\\n'");
    process.env.CFSOLVE_PROFILE = fakeProfile(dir);
    const result = await runCfsolve(URL_L, { timeoutMs: 5_000 });
    expect(result).toMatchObject({ ok: true, kind: "token", token: "0.abc.def", detail: "token ok" });
  });

  it("keeps the protected page cfsolve saved as cleared.html with a clearance", async () => {
    const dir = tempDir();
    process.env.CFSOLVE_BIN = fakeBinary(
      dir,
      "printf 'cf_clearance=abc123\\n'; printf '%s' '{\"link\":\"https://voe.sx/e/x\"}' > \"$3/cleared.html\"",
    );
    process.env.CFSOLVE_PROFILE = fakeProfile(dir);
    const result = await runCfsolve(URL_L, { timeoutMs: 5_000 });
    expect(result).toMatchObject({ ok: true, kind: "clearance", cookie: "cf_clearance=abc123" });
    expect(result.html).toBe('{"link":"https://voe.sx/e/x"}');
  });

  it("reports a failed run with the exit code, masking URLs and secrets", async () => {
    const dir = tempDir();
    process.env.CFSOLVE_BIN = fakeBinary(
      dir,
      "printf 'Error: network failed for https://primesrc.test/api/v1/l?key=supersecret\\n' >&2\nexit 2",
    );
    process.env.CFSOLVE_PROFILE = fakeProfile(dir);
    const result = await runCfsolve(URL_L, { timeoutMs: 5_000 });
    expect(result.ok).toBe(false);
    expect(result.kind).toBe("failed");
    expect(result.detail).toContain("failed (exit 2:");
    expect(result.detail).not.toContain("supersecret");
    expect(result.detail).toContain("key=***");
    expect(sanitizeCfsolveText("cf_clearance=abc; token=xyz https://primesrc.test/l?key=secret")).not.toMatch(
      /abc|xyz|secret/,
    );
  });

  it("times out a stuck process as a failure", async () => {
    const dir = tempDir();
    process.env.CFSOLVE_BIN = fakeBinary(dir, "exec sleep 5");
    process.env.CFSOLVE_PROFILE = fakeProfile(dir);
    const result = await runCfsolve(URL_L, { timeoutMs: 1_000 });
    expect(result.ok).toBe(false);
    expect(result.kind).toBe("failed");
    expect(result.detail).toContain("timed out after 1 s");
  });

  it("skips cleanly when turned off or when the binary/profile is missing", async () => {
    process.env.CFSOLVE_BIN = "/nonexistent/cfsolve";
    expect(await runCfsolve(URL_L, { timeoutMs: 5_000 })).toMatchObject({ ok: false, kind: "skipped" });
    process.env.WEB_DL_CFSOLVE = "off";
    expect(await runCfsolve(URL_L, { timeoutMs: 5_000 })).toMatchObject({ ok: false, kind: "skipped" });
  });
});

describe("the source /l call with cfsolve", () => {
  const clearance: CfsolveAttempt = {
    ok: true,
    kind: "clearance",
    cookie: "cf_clearance=solved",
    userAgent: "Mozilla/5.0 (cfsolve Safari)",
    seconds: 1.2,
    detail: "clearance ok",
  };

  it("refetches the real URL with the clearance cookie and matching UA, then caches the JSON answer", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const http = vi.fn(async (_url: string, cookies: string) =>
      cookies
        ? { status: 200, body: MOVIE_LINK, contentType: "application/json" }
        : { status: 403, body: CHALLENGE_HTML, contentType: "text/html" },
    );
    const solver = vi.fn(async (): Promise<CfsolveAttempt> => clearance);
    const capture = vi.fn(async () => {
      throw new Error("the browser must not start when cfsolve clears the challenge");
    });
    const out = await fetchJsonFromPage(URL_L, {
      cache: false,
      cfsolve: solver,
      http,
      capture,
      clearance: async () => null,
      savedClick: async () => null,
    });
    expect(out.body).toBe(MOVIE_LINK);
    expect(out.strategy).toBe("cfsolve");
    expect(out.cookies).toBe("cf_clearance=solved");
    expect(out.userAgent).toBe("Mozilla/5.0 (cfsolve Safari)");
    expect(out.challenge).toMatchObject({ state: "solved", how: "cfsolve", seconds: 1.2, summary: "cfsolve: clearance ok" });
    expect(http).toHaveBeenNthCalledWith(1, URL_L, "", CFSOLVE_UA);
    expect(http).toHaveBeenNthCalledWith(2, URL_L, "cf_clearance=solved", "Mozilla/5.0 (cfsolve Safari)");
    expect(solver).toHaveBeenCalledWith(URL_L, expect.objectContaining({ proxy: undefined, timeoutMs: expect.any(Number) }));
    expect(capture).not.toHaveBeenCalled();
    expect(log.mock.calls.map((call) => String(call[0])).join("\n")).toContain("[webdl] source: solver: cfsolve: clearance ok");
  });

  it("uses cfsolve's Turnstile token on a widget page and refetches with token=", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const token: CfsolveAttempt = {
      ok: true,
      kind: "token",
      token: "0.abc.def",
      userAgent: "Mozilla/5.0 (cfsolve Safari)",
      seconds: 0.7,
      detail: "token ok",
    };
    const http = vi.fn(async (url: string) =>
      url.includes("token=0.abc.def")
        ? { status: 200, body: MOVIE_LINK, contentType: "application/json" }
        : { status: 403, body: CHALLENGE_HTML, contentType: "text/html" },
    );
    const solver = vi.fn(async (): Promise<CfsolveAttempt> => token);
    const out = await fetchJsonFromPage(URL_L, {
      cache: false,
      cfsolve: solver,
      http,
      capture: async () => {
        throw new Error("the browser must not start for a cfsolve token");
      },
      clearance: async () => null,
      savedClick: async () => null,
    });
    expect(out.body).toBe(MOVIE_LINK);
    expect(out.strategy).toBe("cfsolve-token");
    expect(out.challenge).toMatchObject({ state: "solved", how: "cfsolve", summary: "cfsolve: token ok" });
    expect(http).toHaveBeenNthCalledWith(2, `${URL_L}&token=0.abc.def`, "", "Mozilla/5.0 (cfsolve Safari)");
  });

  it("does not need cfsolve when the endpoint answers JSON directly", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const http = vi.fn(async () => ({ status: 200, body: MOVIE_LINK, contentType: "application/json" }));
    const solver = vi.fn(async (): Promise<CfsolveAttempt> => clearance);
    const out = await fetchJsonFromPage(URL_L, {
      cache: false,
      cfsolve: solver,
      http,
      capture: async () => {
        throw new Error("the browser must not start for a direct JSON answer");
      },
      clearance: async () => null,
      savedClick: async () => null,
    });
    expect(out.body).toBe(MOVIE_LINK);
    expect(out.strategy).toBe("cfsolve-direct");
    expect(solver).not.toHaveBeenCalled();
    expect(log.mock.calls.map((call) => String(call[0])).join("\n")).toContain(
      "[webdl] source: solver: cfsolve: no challenge needed",
    );
  });

  it("falls back to the browser path after cfsolve fails, keeping the failure in the row", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const failed: CfsolveAttempt = { ok: false, kind: "failed", seconds: 0.4, detail: "failed (exit 1: boom)" };
    const http = vi.fn(async () => ({ status: 403, body: CHALLENGE_HTML, contentType: "text/html" }));
    const solver = vi.fn(async (): Promise<CfsolveAttempt> => failed);
    const capture = vi.fn(async () =>
      pageOf({
        bodyText: MOVIE_LINK,
        cookies: "cf_clearance=browser",
        challenge: "solved",
        challengeInfo: { state: "solved", how: "itself", seconds: 2.0, kind: "self" },
      }),
    );
    const out = await fetchJsonFromPage(URL_L, {
      cache: false,
      cfsolve: solver,
      http,
      capture,
      clearance: async () => null,
      savedClick: async () => null,
    });
    expect(out.body).toBe(MOVIE_LINK);
    expect(out.strategy).toBe("page");
    expect(out.challenge?.summary).toContain("cfsolve: failed (exit 1: boom)");
    expect(capture).toHaveBeenCalledTimes(1);
    const logs = log.mock.calls.map((call) => String(call[0])).join("\n");
    expect(logs).toContain("[webdl] source: solver: cfsolve: failed (exit 1: boom)");
  });

  it("shows cfsolve's failure in the final error when the browser fallback also fails", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const failed: CfsolveAttempt = { ok: false, kind: "failed", seconds: 0.4, detail: "failed (exit 1: boom)" };
    const http = vi.fn(async () => ({ status: 403, body: CHALLENGE_HTML, contentType: "text/html" }));
    const capture = vi.fn(async () =>
      pageOf({
        bodyText: "Just a moment...",
        cookies: "",
        challenge: "unsolved",
        challengeClicked: false,
        challengeInfo: { state: "unsolved", how: "unsolved", seconds: 3.0, kind: "self" },
      }),
    );
    await expect(
      fetchJsonFromPage(URL_L, {
        timeoutMs: 5_000,
        cache: false,
        cfsolve: vi.fn(async (): Promise<CfsolveAttempt> => failed),
        http,
        capture,
        clearance: async () => null,
        savedClick: async () => null,
      }),
    ).rejects.toThrow(/cfsolve: failed \(exit 1: boom\)/);
  });

  it("uses the JSON answer cfsolve already fetched, with no second request", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const http = vi.fn(async () => ({ status: 403, body: CHALLENGE_HTML, contentType: "text/html" }));
    const solver = vi.fn(async (): Promise<CfsolveAttempt> => ({ ...clearance, html: MOVIE_LINK }));
    const out = await fetchJsonFromPage(URL_L, {
      cache: false,
      cfsolve: solver,
      http,
      capture: async () => {
        throw new Error("the browser must not start when cfsolve's cleared page carries the JSON");
      },
      clearance: async () => null,
      savedClick: async () => null,
    });
    expect(out.body).toBe(MOVIE_LINK);
    expect(out.strategy).toBe("cfsolve");
    expect(out.solver).toBe("cfsolve: clearance ok");
    expect(out.challenge).toMatchObject({ state: "solved", how: "cfsolve", summary: "cfsolve: clearance ok" });
    expect(http).toHaveBeenCalledTimes(1); // only the preflight; no refetch
    expect(log.mock.calls.map((call) => String(call[0])).join("\n")).toContain(
      "[webdl] source: solver: cfsolve: clearance ok",
    );
  });

  it("keeps cfsolve's failure note when the browser fallback answers without a challenge result", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const failed: CfsolveAttempt = { ok: false, kind: "failed", seconds: 0.4, detail: "failed (exit 1: boom)" };
    const http = vi.fn(async () => ({ status: 403, body: CHALLENGE_HTML, contentType: "text/html" }));
    const out = await fetchJsonFromPage(URL_L, {
      cache: false,
      cfsolve: vi.fn(async (): Promise<CfsolveAttempt> => failed),
      http,
      capture: async () => pageOf({ bodyText: MOVIE_LINK, challengeInfo: undefined }),
      clearance: async () => null,
      savedClick: async () => null,
    });
    expect(out.body).toBe(MOVIE_LINK);
    expect(out.strategy).toBe("page");
    expect(out.solver).toBe("cfsolve: failed (exit 1: boom)");
  });

  it("honours cfsolve: false so tests and callers can skip the Rust solver", async () => {
    forgetSourceSessions();
    const capture = vi.fn(async () => pageOf({ bodyText: MOVIE_LINK, challengeInfo: { state: "solved", how: "itself", seconds: 1.0 } }));
    const out = await fetchJsonFromPage(URL_L, {
      cache: false,
      cfsolve: false,
      capture,
      clearance: async () => null,
      savedClick: async () => null,
    });
    expect(out.body).toBe(MOVIE_LINK);
    expect(out.strategy).toBe("page");
    expect(capture).toHaveBeenCalledTimes(1);
  });
});

describe("the webdl image and docs carry cfsolve", () => {
  it("builds cfsolve at a pinned commit in a builder stage, installs the binary/profile/licence, and names it at startup", () => {
    const root = process.cwd();
    const dockerfile = readFileSync(path.join(root, "docker/webdl/Dockerfile"), "utf8");
    expect(dockerfile).toContain(`ARG CFSOLVE_COMMIT=${CFSOLVE_COMMIT}`);
    expect(dockerfile).toContain("FROM rust:1.98.0-bookworm AS cfsolve-build");
    expect(dockerfile).toContain("cargo build --release --locked --bin challenge");
    expect(dockerfile).toContain("COPY --from=cfsolve-build /out/cfsolve /usr/local/bin/cfsolve");
    expect(dockerfile).toContain("COPY --from=cfsolve-build /out/LICENSE /opt/cfsolve/LICENSE");
    expect(dockerfile).toContain("WEB_DL_SOURCE_EMBED=off");
    expect(dockerfile).toContain("CFSOLVE_BIN=/usr/local/bin/cfsolve");
    const entrypoint = readFileSync(path.join(root, "docker/webdl/entrypoint.sh"), "utf8");
    expect(entrypoint).toContain("log_cfsolve");
    expect(entrypoint).toContain("cfsolve: installed");
    const credits = readFileSync(path.join(root, "CREDITS.md"), "utf8");
    expect(credits).toContain("cfsolve");
    expect(credits).toContain("044267b");
    expect(credits).toMatch(/cfsolve.*MIT/i);
    const docs = readFileSync(path.join(root, "docs/DOWNLOADER.md"), "utf8");
    expect(docs).toContain("cfsolve: clearance ok");
    expect(docs).toContain("WEB_DL_SOURCE_EMBED");
  });
});
