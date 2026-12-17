import "server-only";
/**
 * The click solver's status for `/admin/test`.
 *
 * Cloudflare Turnstile and interstitial challenges are cleared inside the Chromium page by playwright-captcha's
 * ClickSolver (`scripts/browser/capture.py`), driven through Patchright with stock Playwright as the fallback. There is
 * no separate solver service and no HTTP port any more: this module only checks that the sidecar's Python has the
 * packages and reports the switch. It never throws: a missing package is a sentence, not an error.
 */
import { spawnSync } from "node:child_process";
import { browserPython, BROWSER_PROBE_SCRIPT } from "./engine";

/**
 * Is the click solver turned off on purpose? `WEB_DL_SOLVER=off` does it; the older `WEB_DL_CFSOLVE=off` still works.
 */
export function solverOff(env: Record<string, string | undefined> = process.env): boolean {
  const off = (raw: string | undefined) => (raw ?? "").trim().toLowerCase() === "off";
  return off(env.WEB_DL_SOLVER) || off(env.WEB_DL_CFSOLVE);
}

/**
 * What the package check found. `kind` decides how the line reads:
 * - `off` — turned off with `WEB_DL_SOLVER=off`;
 * - `ok` — the sidecar's Python has playwright-captcha (and at least one Chromium driver);
 * - `down` — Python is missing, the packages are missing, or the check timed out;
 * - `error` — the check failed for another reason.
 */
export interface SolverHealth {
  ok: boolean;
  kind: "ok" | "off" | "down" | "error";
  /** One plain sentence, without the `solver:` prefix. */
  detail: string;
}

/**
 * Check the sidecar's Python for playwright-captcha and the Chromium drivers. Never throws.
 */
export async function solverHealth(
  opts: { python?: string; env?: Record<string, string | undefined> } = {},
): Promise<SolverHealth> {
  if (solverOff(opts.env)) return { ok: false, kind: "off", detail: "turned off (WEB_DL_SOLVER=off)" };
  const python = opts.python ?? browserPython();
  const check = spawnSync(python, ["-c", BROWSER_PROBE_SCRIPT], { encoding: "utf8", timeout: 15_000 });
  if (check.error) {
    const code = (check.error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: false, kind: "down", detail: `python not found (${python})` };
    return { ok: false, kind: "down", detail: `${python} could not be checked (${check.error.message})` };
  }
  const line = (check.stdout ?? "").trim().split("\n")[0]?.trim() ?? "";
  if (check.status === 0 && line) return { ok: true, kind: "ok", detail: line };
  const why = line || (check.stderr ?? "").trim().split("\n").slice(-1)[0]?.trim() || "playwright-captcha is not installed";
  return { ok: false, kind: "down", detail: `${why} (${python})` };
}

/**
 * The one line `/admin/test` shows for the click solver:
 *
 *   solver: playwright-captcha 0.1.5 · patchright 1.64.4 · playwright 1.66.0
 *   solver: not available (playwright-captcha is not installed (/opt/webdl/bin/python))
 *   solver: turned off (WEB_DL_SOLVER=off)
 */
export function solverLine(health: SolverHealth): string {
  if (health.kind === "off") return `solver: ${health.detail}`;
  if (health.kind === "ok") return `solver: ${health.detail}`;
  if (health.kind === "error") return `solver: ${health.detail}`;
  return `solver: not available (${health.detail})`;
}

/** The line for a caller that only wants the state. */
export async function solverReport(): Promise<{ health: SolverHealth; line: string }> {
  const health = await solverHealth();
  return { health, line: solverLine(health) };
}
