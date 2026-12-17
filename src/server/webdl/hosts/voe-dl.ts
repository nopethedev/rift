/**
 * Voe, by its own downloader: the vendored `voe-dl` (https://github.com/p4ul17/voe-dl).
 *
 * Voe changes its player often, and a frozen copy of its decode breaks with it. So the image does not carry a copy of
 * this code: the Docker build installs the newest `main` commit into the browser's Python venv and writes the commit it
 * installed to `/opt/voe-dl/COMMIT`. The image label `org.rift.voe-dl.commit` names it, the startup log names it, and
 * every Voe row says which one gave the link.
 *
 * The command is the tool's own: `python -m voe_dl -u <page>`. When stdout is a pipe (it is, here) voe-dl resolves the
 * video and prints only the direct link instead of downloading it, so this is a resolver, not a downloader.
 *
 * Nothing here may break a Voe resolve: a missing install, a timeout, a non-zero exit or output with no link returns
 * `link: null` and one plain note, and the page decoder in `voe.ts` is used as before.
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";

/** Where the build wrote the installed commit. A test points it at a temporary file. */
export const voeDlCommitFile = (): string => process.env.VOE_DL_COMMIT_FILE || "/opt/voe-dl/COMMIT";

/** The Python the browser sidecar uses: voe-dl is installed into that one venv, not the system one. */
export const voeDlPython = (): string =>
  process.env.VOE_DL_PYTHON || process.env.WEB_DL_PYTHON || process.env.CAMOUFOX_PYTHON || "/opt/webdl/bin/python";

/** The module name voe-dl installs (`voe_dl`, run with `-m`). */
export const VOE_DL_MODULE = "voe_dl";

/** A resolved link: the direct MP4, or an HLS master. */
export interface VoeDlLink {
  url: string;
  kind: "hls" | "mp4";
}

/** What one run of the tool really did. */
export interface VoeDlRun {
  /** The exit code, or null when the process could not be started. */
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** One way to run the tool: the default starts a process, a test injects a fake. */
export type VoeDlRunner = (pageUrl: string) => Promise<VoeDlRun>;

/** A Voe page that takes longer than this is not worth waiting for: the page decoder has the same page. */
export const VOE_DL_TIMEOUT_MS = 25_000;

/** The exact arguments the tool documents: `voe-dl -u <url>` → `python -m voe_dl -u <url>`. */
export const voeDlArgs = (pageUrl: string): string[] => ["-m", VOE_DL_MODULE, "-u", pageUrl];

const URL_LINE = /https?:\/\/[^\s"'<>]+?\.(m3u8|mp4)(?:\?[^\s"'<>]*)?/gi;

/**
 * Every video URL the tool printed, the best first: a direct MP4 (no playlist to expand) before an HLS master, and each
 * one once. Text around the URL (a log line, "Downloading…") does not matter; a line with no URL is skipped.
 */
export function parseVoeDlOutput(stdout: string): VoeDlLink | null {
  const found: VoeDlLink[] = [];
  const seen = new Set<string>();
  for (const match of stdout.matchAll(URL_LINE)) {
    const url = match[0];
    if (seen.has(url)) continue;
    seen.add(url);
    found.push({ url, kind: match[1].toLowerCase() === "m3u8" ? "hls" : "mp4" });
  }
  return found.find((link) => link.kind === "mp4") ?? found[0] ?? null;
}

const oneLine = (value: unknown, max = 120): string => {
  const text = (value instanceof Error ? value.message : String(value ?? "")).replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

/**
 * Start the tool for one page. Output is captured, never inherited, so a broken run cannot write into the app's log.
 * The timeout kills the process: a hung tool must not hold a download row.
 */
export function runVoeDl(pageUrl: string, timeoutMs = VOE_DL_TIMEOUT_MS): Promise<VoeDlRun> {
  return new Promise((resolve) => {
    const child = execFile(
      voeDlPython(),
      voeDlArgs(pageUrl),
      {
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: 1_000_000,
        env: { ...process.env, PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" },
      },
      (error, stdout, stderr) => {
        const err = error as (NodeJS.ErrnoException & { killed?: boolean; signal?: string }) | null;
        const numeric = err && typeof err.code === "number" ? err.code : null;
        const timedOut = !!err && (err.killed === true || err.signal === "SIGKILL");
        resolve({
          code: err ? numeric : 0,
          stdout: String(stdout ?? ""),
          // A process that never started has no stderr body: its reason is the error message (`spawn … ENOENT`).
          stderr: [String(stderr ?? "").trim(), err && numeric === null ? oneLine(err) : ""].filter(Boolean).join(" | "),
          timedOut,
        });
      },
    );
    child.on("error", () => {
      /* reported through the callback above */
    });
  });
}

let commitOnce: { value: string | null } | null = null;

/** The commit the image installed, or null when this build has no voe-dl. Read once per process. */
export async function pinnedVoeDlCommit(): Promise<string | null> {
  if (commitOnce) return commitOnce.value;
  let value: string | null = null;
  try {
    const text = (await readFile(voeDlCommitFile(), "utf8")).trim();
    value = /^[0-9a-f]{7,40}$/i.test(text) ? text : null;
  } catch {
    value = null;
  }
  commitOnce = { value };
  return value;
}

/** Tests only: forget the cached commit. */
export const forgetVoeDlCommit = (): void => {
  commitOnce = null;
};

/** `voe-dl 1a2b3c4`, or `voe-dl` when this build did not name a commit. Short enough for a row. */
export const voeDlTag = (commit: string | null): string => (commit ? `voe-dl ${commit.slice(0, 7)}` : "voe-dl");

export interface VoeDlAttempt {
  /** The link the tool printed, or null when it gave none. */
  link: VoeDlLink | null;
  /** One plain sentence for the row and the notes: what the tool did, never a claim about why. */
  note: string;
  /** The installed commit, for a caller that wants it by itself. */
  commit: string | null;
}

/**
 * Ask voe-dl for one Voe page. Never throws: every failure becomes `link: null` and a note that says what happened, so
 * the caller always has the page decoder to fall back on. `commit` and `runner` exist for the tests.
 */
export async function voeDlAttempt(
  pageUrl: string,
  opts: { runner?: VoeDlRunner; commit?: string | null; timeoutMs?: number } = {},
): Promise<VoeDlAttempt> {
  const commit = opts.commit === undefined ? await pinnedVoeDlCommit() : opts.commit;
  const tag = voeDlTag(commit);
  const timeoutMs = opts.timeoutMs ?? VOE_DL_TIMEOUT_MS;
  let run: VoeDlRun;
  try {
    run = await (opts.runner ?? ((url: string) => runVoeDl(url, timeoutMs)))(pageUrl);
  } catch (e) {
    return { link: null, note: `${tag} could not run: ${oneLine(e) || "no reason was reported"}`, commit };
  }
  if (run.timedOut) {
    return { link: null, note: `${tag} timed out after ${Math.round(timeoutMs / 1000)} s`, commit };
  }
  if (run.code === null) {
    return { link: null, note: `${tag} is not installed here: ${oneLine(run.stderr) || "the command did not start"}`, commit };
  }
  if (run.code !== 0) {
    const detail = oneLine(run.stderr, 80);
    return { link: null, note: `${tag} exited ${run.code}${detail ? `: ${detail}` : ""}`, commit };
  }
  const link = parseVoeDlOutput(run.stdout);
  if (!link) {
    return { link: null, note: `${tag} printed no video link${run.stderr.trim() ? `: ${oneLine(run.stderr, 80)}` : ""}`, commit };
  }
  return { link, note: `${tag} gave the direct ${link.kind === "hls" ? "HLS master" : "MP4"}`, commit };
}

let announced = false;

/**
 * One startup line, so `docker logs` says which voe-dl copy is inside without a resolve: `[webdl] voe-dl <sha>`. A build
 * without it says so, and the Voe adapter then uses the page decoder.
 */
export async function announceVoeDl(): Promise<void> {
  if (announced) return;
  announced = true;
  const commit = await pinnedVoeDlCommit();
  console.log(
    commit
      ? `[webdl] voe-dl ${commit}`
      : `[webdl] voe-dl missing (no ${voeDlCommitFile()}): Voe links use the page decoder`,
  );
}
