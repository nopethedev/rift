/**
 * cfsolve (https://github.com/chris124567/cfsolve): the Rust Cloudflare solver, run as a local process.
 *
 * The challenge binary takes a page URL, fetches it with its own Safari profile, solves a Turnstile widget or a
 * challenge page and prints one line to stdout: `cf_clearance=<value>` for a challenge page, or the Turnstile token
 * for a widget page. Progress and errors go to stderr. It prints no HTML and takes no HTML on the command line, so
 * this module runs `cfsolve --page <url> <empty-dir> --solve --fingerprint <profile> [--proxy <proxy>]` and reads the
 * one stdout line. The profile (and its sibling answers directory) is installed with the binary; the profile's
 * User-Agent is the one the clearance was solved with, so the caller must fetch the real URL with that same UA and
 * the same IP (the same proxy).
 *
 * The binary is optional at runtime: a deployment without it (or with WEB_DL_CFSOLVE=off) logs one status line and
 * keeps the browser + EzSolver path unchanged.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { maskSourceUrl } from "../mask";
import { clearanceHeaders } from "./http";
import type { JsonResponse } from "./types";

/** Pinned cfsolve commit built into the webdl image (see docker/webdl/Dockerfile and CREDITS.md). */
export const CFSOLVE_COMMIT = "044267b64ebf52c35fd0e8d1779e701b4d8a45cc";
export const CFSOLVE_BIN = "/usr/local/bin/cfsolve";
export const CFSOLVE_PROFILE = "/opt/cfsolve/profiles/safari-26-ios.json";
export const CFSOLVE_COMMIT_FILE = "/opt/cfsolve/COMMIT";
/** User-Agent of profiles/safari-26-ios.json at the pinned commit; used when the profile file cannot be read. */
export const CFSOLVE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.6.3 Mobile/15E148 Safari/604.1";

/** What one cfsolve run found: a clearance cookie, a Turnstile token, or why it did not. */
export interface CfsolveAttempt {
  ok: boolean;
  kind: "skipped" | "failed" | "clearance" | "token";
  /** `cf_clearance=<value>` when kind is clearance. */
  cookie?: string;
  /** Turnstile token when kind is token. */
  token?: string;
  /** `cleared.html` from the run directory: the protected page the clearance form led to (JSON on the `/l` call). */
  html?: string;
  userAgent?: string;
  seconds: number;
  /** `clearance ok`, `token ok`, or `failed (<why>)` / `skipped (<why>)` for logs and the row. */
  detail: string;
}

export type CfsolveRun = (
  url: string,
  opts: { proxy?: string; timeoutMs: number },
) => Promise<CfsolveAttempt>;

type Env = Record<string, string | undefined>;

/** `WEB_DL_CFSOLVE=off` (or `WEB_DL_SOLVER=off`) turns the Rust solver off; default on. */
export function cfsolveEnabled(env: Env = process.env): boolean {
  const raw = (env.WEB_DL_CFSOLVE ?? "").trim().toLowerCase();
  if (raw === "off" || raw === "0" || raw === "false" || raw === "no") return false;
  const solver = (env.WEB_DL_SOLVER ?? "").trim().toLowerCase();
  return solver !== "off" && solver !== "0" && solver !== "false" && solver !== "no";
}

export function cfsolveBinary(env: Env = process.env): string {
  return (env.CFSOLVE_BIN ?? "").trim() || CFSOLVE_BIN;
}

export function cfsolveProfile(env: Env = process.env): string {
  return (env.CFSOLVE_PROFILE ?? "").trim() || CFSOLVE_PROFILE;
}

/** How long one cfsolve run may take: `CFSOLVE_TIMEOUT_S`, default 60 s, clamped to 5..180 s. */
export function cfsolveTimeoutMs(env: Env = process.env): number {
  const n = Math.floor(Number(env.CFSOLVE_TIMEOUT_S ?? ""));
  if (!Number.isFinite(n) || n <= 0) return 60_000;
  return Math.min(180_000, Math.max(5_000, n * 1000));
}

/** The pinned commit recorded with the image (env, then /opt/cfsolve/COMMIT, then the built-in constant). */
function cfsolveCommit(env: Env = process.env): string {
  const fromEnv = (env.CFSOLVE_COMMIT ?? "").trim();
  if (fromEnv) return fromEnv;
  try {
    const disk = readFileSync(CFSOLVE_COMMIT_FILE, "utf8").trim();
    if (disk) return disk;
  } catch {
    // Not installed on disk (development or a test): report the pinned commit.
  }
  return CFSOLVE_COMMIT;
}

/** One line for `/admin/test` and the container log: is the Rust solver in this image, and which commit? */
export function cfsolveStatusLine(env: Env = process.env): string {
  const binary = cfsolveBinary(env);
  if (!cfsolveEnabled(env)) return "cfsolve: turned off (WEB_DL_CFSOLVE=off)";
  try {
    if (!existsSync(binary)) return `cfsolve: not installed (${binary} is missing)`;
    const profile = cfsolveProfile(env);
    if (!existsSync(profile)) return `cfsolve: not installed (profile ${profile} is missing)`;
    const commit = cfsolveCommit(env);
    return `cfsolve: installed (${binary}, commit ${commit.slice(0, 7)}, profile ${path.basename(profile)})`;
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return `cfsolve: not installed (${sanitizeCfsolveText(why)})`;
  }
}

/** The profile's own User-Agent: the clearance is tied to it, so the real URL must be fetched with the same one. */
export function cfsolveProfileUserAgent(profilePath: string = cfsolveProfile()): string {
  try {
    // Read the one header without JSON.parse: sources/types.ts is the only source-response parser in this folder.
    const text = readFileSync(profilePath, "utf8");
    const match = text.match(/"User-Agent"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    const ua = match?.[1]?.replace(/\\(["\\])/g, "$1").trim();
    if (ua) return ua;
  } catch {
    // Missing or unreadable profile: fall back to the Safari profile's UA at the pinned commit.
  }
  return CFSOLVE_UA;
}

/** A missing binary or profile means there is nothing to try: the browser + EzSolver path runs as before. */
export function cfsolveAvailable(env: Env = process.env): boolean {
  if (!cfsolveEnabled(env)) return false;
  try {
    return existsSync(cfsolveBinary(env)) && existsSync(cfsolveProfile(env));
  } catch {
    return false;
  }
}

/** Keep keys, clearance values and tokens out of logs and rows. */
export function sanitizeCfsolveText(text: string): string {
  return String(text ?? "")
    .replace(/https?:\/\/[^\s"'<>]+/g, (url) => {
      try {
        return maskSourceUrl(url);
      } catch {
        return "<url>";
      }
    })
    .replace(/\bcf_clearance=[^\s;"',]+/gi, "cf_clearance=***")
    .replace(/\b(token|key|secret)=[^\s&"',]+/gi, "$1=***")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 260);
}

interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error?: NodeJS.ErrnoException;
}

/** Run a command without a shell, with a hard timeout and bounded output. */
function runCommand(
  bin: string,
  args: string[],
  opts: { timeoutMs: number; env?: NodeJS.ProcessEnv; maxBytes?: number },
): Promise<RunResult> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, args, { env: opts.env ?? process.env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ code: null, signal: null, stdout: "", stderr: "", timedOut: false, error: error as NodeJS.ErrnoException });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const cap = opts.maxBytes ?? 256_000;
    const add = (current: string, chunk: Buffer | string): string =>
      current.length >= cap ? current : (current + String(chunk)).slice(0, cap);
    child.stdout?.on("data", (chunk) => {
      stdout = add(stdout, chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr = add(stderr, chunk);
    });
    let settled = false;
    const finish = (result: RunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // The process already exited.
      }
    }, Math.max(100, Math.round(opts.timeoutMs)));
    child.once("error", (error) => {
      finish({ code: null, signal: null, stdout, stderr, timedOut, error: error as NodeJS.ErrnoException });
    });
    child.once("close", (code, signal) => {
      finish({ code, signal, stdout, stderr, timedOut });
    });
  });
}

function lastLine(text: string): string {
  const lines = String(text ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => !!line);
  return lines.length ? lines[lines.length - 1] : "";
}

/**
 * Run cfsolve for one URL. It never throws: a failure comes back as `{ ok: false, kind: "failed", detail: ... }`
 * so the caller can log it and fall back to the browser + EzSolver path.
 */
export const runCfsolve: CfsolveRun = async (url, opts) => {
  const env = process.env;
  const startedAt = Date.now();
  const elapsed = () => Math.round(((Date.now() - startedAt) / 1000) * 10) / 10;
  if (!cfsolveEnabled(env)) {
    return { ok: false, kind: "skipped", seconds: 0, detail: "skipped (turned off by WEB_DL_CFSOLVE or WEB_DL_SOLVER)" };
  }
  const binary = cfsolveBinary(env);
  if (!existsSync(binary)) {
    return { ok: false, kind: "skipped", seconds: 0, detail: `skipped (${binary} is not installed)` };
  }
  const profile = cfsolveProfile(env);
  if (!existsSync(profile)) {
    return { ok: false, kind: "skipped", seconds: 0, detail: `skipped (profile ${profile} is missing)` };
  }
  const timeoutMs = Math.max(1_000, Math.round(opts.timeoutMs));
  let dir = "";
  try {
    dir = await mkdtemp(path.join(os.tmpdir(), "cfsolve-"));
    const args = ["--page", url, dir, "--solve", "--fingerprint", profile];
    if (opts.proxy) args.push("--proxy", opts.proxy);
    const result = await runCommand(binary, args, { timeoutMs, env });
    if (result.error) {
      // ENOENT after the existence check means the binary cannot start (for example a missing loader), not that
      // it is absent: report that as a failure so the row and the log name the real reason.
      if (result.error.code === "ENOENT" && !existsSync(binary)) {
        return { ok: false, kind: "skipped", seconds: elapsed(), detail: `skipped (${binary} is not installed)` };
      }
      const why = sanitizeCfsolveText(result.error.message) || "could not start";
      return { ok: false, kind: "failed", seconds: elapsed(), detail: `failed (could not run cfsolve: ${why})` };
    }
    if (result.timedOut) {
      const tail = lastLine(result.stderr);
      const why = tail ? `timed out after ${Math.round(timeoutMs / 1000)} s: ${sanitizeCfsolveText(tail)}` : `timed out after ${Math.round(timeoutMs / 1000)} s`;
      return { ok: false, kind: "failed", seconds: elapsed(), detail: `failed (${why})` };
    }
    const lines = result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => !!line);
    if (result.code !== 0) {
      const tail = lastLine(result.stderr);
      const code = result.code === null ? `signal ${result.signal ?? "unknown"}` : `exit ${result.code}`;
      return {
        ok: false,
        kind: "failed",
        seconds: elapsed(),
        detail: `failed (${code}${tail ? `: ${sanitizeCfsolveText(tail)}` : ""})`,
      };
    }
    const line = lines.length ? lines[lines.length - 1] : "";
    const clearance = line.match(/^cf_clearance=([^\s;"']+)$/i);
    if (clearance) {
      // The CLI saves the protected page the clearance form led to as `cleared.html`. On the `/l` call that body is
      // the JSON answer itself: keep it, so the caller can use it without a second request that Cloudflare may
      // challenge again for a different TLS fingerprint.
      const cleared = await readFile(path.join(dir, "cleared.html"), "utf8").catch(() => "");
      return {
        ok: true,
        kind: "clearance",
        cookie: `cf_clearance=${clearance[1]}`,
        html: cleared.trim() ? cleared.slice(0, 2_000_000) : undefined,
        userAgent: cfsolveProfileUserAgent(profile),
        seconds: elapsed(),
        detail: "clearance ok",
      };
    }
    if (line && !/\s/.test(line) && !line.startsWith("Error")) {
      return {
        ok: true,
        kind: "token",
        token: line,
        userAgent: cfsolveProfileUserAgent(profile),
        seconds: elapsed(),
        detail: "token ok",
      };
    }
    const tail = lastLine(result.stderr);
    return {
      ok: false,
      kind: "failed",
      seconds: elapsed(),
      detail: `failed (cfsolve printed no cf_clearance or Turnstile token${tail ? `: ${sanitizeCfsolveText(tail)}` : ""})`,
    };
  } catch (error) {
    const why = sanitizeCfsolveText(error instanceof Error ? error.message : String(error)) || "unknown error";
    return { ok: false, kind: "failed", seconds: elapsed(), detail: `failed (${why})` };
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
};

/**
 * Fetch a URL with the clearance cookie, matching UA and optional proxy through curl, the way cfsolve fetched the
 * challenge page (a Node fetch cannot use a proxy, and the clearance is tied to the IP that solved it).
 */
export async function fetchWithCurlClearance(
  url: string,
  cookies: string,
  userAgent: string,
  proxy: string,
  opts: { timeoutMs?: number } = {},
): Promise<JsonResponse> {
  const timeoutMs = Math.max(1_000, opts.timeoutMs ?? 20_000);
  const dir = await mkdtemp(path.join(os.tmpdir(), "cfsolve-fetch-"));
  const bodyFile = path.join(dir, "body");
  try {
    const args = [
      "-sS",
      "--max-time",
      String(Math.max(1, Math.ceil(timeoutMs / 1000))),
      "--proxy",
      proxy,
      "-o",
      bodyFile,
      "-w",
      "%{http_code}\n%{content_type}",
    ];
    for (const [key, value] of Object.entries(clearanceHeaders(url, cookies, userAgent))) args.push("-H", `${key}: ${value}`);
    args.push(url);
    const result = await runCommand("curl", args, { timeoutMs: timeoutMs + 1_000 });
    if (result.error) throw new Error(`curl could not start (${result.error.message})`);
    if (result.timedOut) throw new Error(`curl timed out after ${Math.round(timeoutMs / 1000)} s`);
    const meta = result.stdout.split(/\r?\n/).map((line) => line.trim());
    const status = Number(meta[0] ?? 0);
    if (result.code !== 0 || !status) {
      const why = sanitizeCfsolveText(lastLine(result.stderr) || `curl exited with ${result.code ?? "an error"}`);
      throw new Error(why);
    }
    const body = await readFile(bodyFile, "utf8").catch(() => "");
    return { status, body, contentType: meta[1] || undefined };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
