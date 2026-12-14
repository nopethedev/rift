#!/usr/bin/env tsx
/**
 * One command that says what the host downloader can do right now. It only reads: no browser is started, nothing is
 * downloaded, no setting is changed and no network request is made.
 *
 *   npm run webdl:doctor
 *
 * Prints the download folder and free space, the Camoufox python and browser, the addons on disk, the environment
 * variables that matter, one line per host adapter, and a verdict line. Exits 1 when something essential is missing.
 */
import { access, readFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";

const nodeRequire = createRequire(import.meta.url);
(globalThis as { require?: typeof nodeRequire }).require ??= nodeRequire;

interface Line {
  ok: boolean;
  text: string;
}

const lines: Line[] = [];
const essential: string[] = [];
const add = (ok: boolean, text: string, why?: string) => {
  lines.push({ ok, text });
  console.log(text);
  if (!ok && why) essential.push(why);
};

const PY_PROBE = `
import json, sys
out = {"package": None, "browser": None, "error": None}
try:
    import camoufox
    from camoufox import __version__ as _v
    out["package"] = getattr(_v, "__version__", None) or str(_v)
except Exception as e:
    out["error"] = "package: " + str(e)
try:
    from camoufox import pkgman
    out["browser"] = pkgman.installed_verstr()
    out["path"] = str(pkgman.launch_path())
except Exception as e:
    out["error"] = (out["error"] or "") + " browser: " + str(e)
print(json.dumps(out))
`;

async function main(): Promise<void> {
  const { freeBytes, formatBytes } = await import("../src/server/torrents/storage");
  const { adapters } = await import("../src/server/webdl/hosts");
  const { resolveConnections } = await import("../src/server/webdl/transfer");
  const { stateFileFor } = await import("../src/server/webdl/resume");
  const { boxProblem, readBoxSize } = await import("../src/server/webdl/resources");
  const { browserConcurrencyFrom } = await import("../src/server/webdl/queue");

  // Download folder: the setting when the database answers, else the same default the app uses.
  let downloadDir = process.env.DOWNLOAD_DIR || path.join(process.env.MEDIA_DIR || "./media", "downloads");
  let fromSettings = false;
  try {
    const { getSettings } = await import("../src/server/settings");
    downloadDir = (await getSettings()).downloadDir;
    fromSettings = true;
  } catch {
    /* no database yet: the default path is still useful */
  }
  const free = await freeBytes(downloadDir);
  let writable = false;
  try {
    await access(downloadDir, fsConstants.W_OK);
    writable = true;
  } catch {
    writable = false;
  }
  console.log(`download folder: ${downloadDir}${fromSettings ? " (from settings)" : " (default, database did not answer)"}`);
  add(free !== null, `free space: ${free === null ? "unknown" : formatBytes(free)}`, "no free space reading for the download folder");
  add(writable, `download folder writable: ${writable ? "yes" : "no"}`, "the download folder is missing or not writable");
  add(free === null || free >= 1024 ** 3, `free space above 1 GB: ${free === null ? "unknown" : free >= 1024 ** 3 ? "yes" : "no"}`, "less than 1 GB free");
  console.log(`temp folder: ${path.join(downloadDir, "temp")} (state file: ${path.basename(stateFileFor(path.join(downloadDir, "temp", "job.part")))})`);

  const engine = process.env.WEB_DL_ENGINE ?? "on";
  add(engine !== "off", `engine: ${engine}`, "WEB_DL_ENGINE=off: host downloads are disabled");

  // The box the browser must fit in: the same check the first browser start uses.
  const headless = (process.env.WEB_DL_HEADLESS ?? "").trim().toLowerCase() !== "false";
  const box = readBoxSize();
  const small = boxProblem(box, headless);
  console.log(`memory limit: ${box.memoryMb === null ? "unknown" : `${box.memoryMb} MB`}`);
  console.log(`/dev/shm: ${box.shmMb === null ? "unknown" : `${box.shmMb} MB`}`);
  add(!small, `box for one ${headless ? "headless" : "headed"} browser: ${small ?? "big enough"}`, small ?? undefined);
  console.log(`browsers at once: ${browserConcurrencyFrom()} (WEB_DL_BROWSER_CONCURRENCY)`);

  // Camoufox: the python package and the browser build it fetched.
  const python = process.env.CAMOUFOX_PYTHON || "python3";
  const probe = spawnSync(python, ["-c", PY_PROBE], { encoding: "utf8", timeout: 60_000 });
  let pkg: string | null = null;
  let browser: string | null = null;
  let pyError = probe.error ? String(probe.error.message) : probe.status === 0 ? null : (probe.stderr || "python exited non-zero").trim().split("\n").pop() ?? null;
  if (probe.status === 0) {
    try {
      const data = JSON.parse(probe.stdout.trim().split("\n").pop() ?? "{}") as { package?: string; browser?: string; error?: string; path?: string };
      pkg = data.package ?? null;
      browser = data.browser ?? null;
      pyError = data.error ?? null;
      if (data.path) console.log(`browser binary: ${data.path}`);
    } catch {
      pyError = "the probe printed no JSON";
    }
  }
  console.log(`camoufox python: ${python}`);
  add(!!pkg, `camoufox package: ${pkg ?? "not found"}`, "the Camoufox python package is not importable");
  add(!!browser, `camoufox browser: ${browser ?? "not installed"}`, "the Camoufox browser build is not installed (python -m camoufox fetch)");
  if (pyError) console.log(`camoufox note: ${pyError}`);

  // Addons on disk: the same list capture.py builds.
  const raw = (process.env.CAMOUFOX_ADDONS || "").trim();
  const wanted = raw.toLowerCase() === "none" || raw.toLowerCase() === "off" ? [] : raw ? raw.split(/[:,]/).map((p) => p.trim()) : ["/opt/camoufox-addons/noptcha"];
  if (!wanted.length) console.log("addons: disabled with CAMOUFOX_ADDONS=none");
  for (const dir of wanted.filter(Boolean)) {
    try {
      const manifest = JSON.parse(await readFile(path.join(dir, "manifest.json"), "utf8")) as { name?: string; version?: string };
      console.log(`addon: ${manifest.name ?? path.basename(dir)} ${manifest.version ?? "?"} at ${dir}`);
    } catch {
      console.log(`addon: none at ${dir} (no manifest.json: the browser starts without addons)`);
    }
  }

  // Environment.
  const show = (name: string, value: string | undefined, secret = false) => {
    const set = !!value;
    console.log(`env ${name}: ${set ? (secret ? "set" : value) : "not set"}`);
    return set;
  };
  console.log(`env WEB_DL_ENGINE: ${engine}`);
  show("WEB_DL_SOURCE_URL", process.env.WEB_DL_SOURCE_URL || "https://primesrc.me/api/v1 (default)");
  // The api is the route; the item page runs only when it is asked for, or as the switch-guarded fallback.
  console.log(`env WEB_DL_SOURCE_ROUTE: ${process.env.WEB_DL_SOURCE_ROUTE || "api (default)"}`);
  console.log(`env WEB_DL_SOURCE_PAGE_FALLBACK: ${process.env.WEB_DL_SOURCE_PAGE_FALLBACK || "off (default)"}`);
  console.log(`env WEB_DL_CONNECTIONS: ${process.env.WEB_DL_CONNECTIONS ?? "not set"} (used: ${resolveConnections()})`);
  console.log(`env WEB_DL_HEADLESS: ${process.env.WEB_DL_HEADLESS ?? "true (default)"}`);
  const proxies = Object.keys(process.env).filter((k) => k === "WEB_DL_PROXY" || /^WEB_DL_PROXY_/.test(k));
  console.log(`env WEB_DL_PROXY: ${proxies.length ? proxies.map((k) => `${k} set`).join(", ") : "not set (direct)"}`);
  if (!show("NOPECHA_KEY", process.env.NOPECHA_KEY, true)) console.log("  (the captcha addon loads but cannot solve without a key)");
  if (!show("TMDB_API_KEY", process.env.TMDB_API_KEY, true)) console.log("  (imports land as unmatched: no title, year or type)");
  if (!process.env.CAMOUFOX_PYTHON) console.log("env CAMOUFOX_PYTHON: not set (using python3)");
  if (!process.env.CAMOUFOX_SCRIPT) console.log("env CAMOUFOX_SCRIPT: not set (scripts/camoufox/capture.py)");

  // Adapters: what has actually been proven, per docs/DOWNLOADER.md.
  const proven: Record<string, string> = {
    streamtape: "proven (live download to a library file)",
    voe: "unresolved (DDoS-Guard + hCaptcha; never passed)",
    dood: "unresolved (domain step only; never downloaded)",
    mixdrop: "unresolved (written from the player shape; never run live)",
    vidhide: "unresolved (written from the player shape; never run live)",
  };
  for (const a of adapters) {
    console.log(`adapter ${a.id} (${a.label}): supported, ${proven[a.id] ?? "no live proof"}; domains ${a.domains.join(", ")}`);
  }
  add(adapters.length > 0, `adapters: ${adapters.length}`, "no host adapter is registered");

  const missing = lines.filter((l) => !l.ok);
  console.log("");
  for (const line of missing) console.log(`problem: ${line.text}`);
  const verdict = essential.length === 0;
  console.log(
    verdict
      ? `verdict: READY${missing.length ? ` (${missing.length} warning(s))` : ""}`
      : `verdict: NOT READY (${essential.length} essential item(s) missing: ${essential.join("; ")})`,
  );
  process.exit(verdict ? 0 : 1);
}

main().catch((e) => {
  console.error(`doctor failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(2);
});
