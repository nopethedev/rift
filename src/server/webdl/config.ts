/**
 * Downloader settings the owner can change from the web, without a container recreate.
 *
 * Nine settings live in the database as text. Each one resolves in this order: the database value, then the env value of
 * the same name, then the built-in default. The database wins, and the admin page shows which of the three is in force.
 *
 * Two ways to read them:
 * - `await loadWebdlConfig()` before a row starts. It reads the settings row (cached a few seconds by `getSettings`), so
 *   every new row uses what the owner saved, not what the process started with.
 * - `webdlConfig()` anywhere, including the sync helpers (`handoffSeconds()`, `ttlFor()`, the browser start). It is
 *   recomputed from the last loaded database values and the current environment, so an env change in a test is seen too.
 *
 * Secrets (`webdlProxy` with a password, `nopechaKey`) are masked wherever they leave this module: a line, a row or the
 * admin page. The key itself only ever goes into the sidecar's environment.
 */
import "server-only";
import { getSettings, type Settings } from "@/server/settings";

export type WebdlSettingKey =
  | "sourceChallengeMs"
  | "sourceSelfChallengeMs"
  | "handoffSeconds"
  | "browserConcurrency"
  | "headless"
  | "sourceTtlMs"
  | "proxy"
  | "nopechaKey"
  | "nopechaExtPath"
  | "sourcePriority";

/** Which value a setting came from: the database row, the environment, or the built-in default. */
export type WebdlSettingSource = "database" | "environment" | "default";

/** How a value is read: a whole number of ms, of seconds, a small count, a switch, or text. */
export type WebdlSettingKind = "ms" | "seconds" | "count" | "bool" | "text" | "secret";

export interface WebdlSettingMeta {
  key: WebdlSettingKey;
  /** The same name in `Settings`, in the database row. */
  field: keyof Settings;
  /** The environment variable it falls back to. */
  env: string;
  /** The owner's label on the admin page. */
  label: string;
  /** One line saying what it does. */
  hint: string;
  kind: WebdlSettingKind;
  /** Never shown, never logged: only the sidecar sees it. */
  secret?: boolean;
}

export const WEBDL_SETTINGS: WebdlSettingMeta[] = [
  {
    key: "sourceChallengeMs",
    field: "webdlSourceChallengeMs",
    env: "WEB_DL_SOURCE_CHALLENGE_MS",
    label: "Cloudflare click budget (ms)",
    hint: "How long the browser may click a source page that shows a tick box. 5000 to 90000.",
    kind: "ms",
  },
  {
    key: "sourceSelfChallengeMs",
    field: "webdlSourceSelfChallengeMs",
    env: "WEB_DL_SOURCE_SELF_CHALLENGE_MS",
    label: "Spinner wait (ms)",
    hint: "How long a source page with no tick box may take to clear itself. 5000 to 90000.",
    kind: "ms",
  },
  {
    key: "handoffSeconds",
    field: "webdlHandoffSeconds",
    env: "WEB_DL_HANDOFF_SECONDS",
    label: "Time to click by hand (seconds)",
    hint: "How long a stuck row waits for your own click on the live page. 30 to 600.",
    kind: "seconds",
  },
  {
    key: "browserConcurrency",
    field: "webdlBrowserConcurrency",
    env: "WEB_DL_BROWSER_CONCURRENCY",
    label: "Browsers at once",
    hint: "How many rows may hold a browser together. 1 to 4; a small box holds one.",
    kind: "count",
  },
  {
    key: "headless",
    field: "webdlHeadless",
    env: "WEB_DL_HEADLESS",
    label: "Browser window",
    hint: "Headless is faster and needs no display. A headed window needs Xvfb in the container.",
    kind: "bool",
  },
  {
    key: "sourceTtlMs",
    field: "webdlSourceTtlMs",
    env: "WEB_DL_SOURCE_TTL_MS",
    label: "Source list cache (ms)",
    hint: "How long a resolved source server list is kept. 604800000 is one week.",
    kind: "ms",
  },
  {
    key: "proxy",
    field: "webdlProxy",
    env: "WEB_DL_PROXY",
    label: "Proxy for the browser",
    hint: "http://user:pass@host:port, or leave empty for a direct connection. Shown masked when it carries a password.",
    kind: "secret",
    secret: true,
  },
  {
    key: "nopechaKey",
    field: "nopechaKey",
    env: "NOPECHA_KEY",
    label: "NopeCHA key (legacy)",
    hint: "Legacy field kept for compatibility. The Chromium browser loads no NopeCHA addon; playwright-captcha handles Cloudflare challenges.",
    kind: "secret",
    secret: true,
  },
  {
    key: "nopechaExtPath",
    field: "nopechaExtPath",
    env: "NOPECHA_EXT_PATH",
    label: "NopeCHA addon folder (legacy)",
    hint: "Legacy field kept for compatibility. The image no longer ships a browser addon folder.",
    kind: "text",
  },
  {
    key: "sourcePriority",
    field: "webdlSourcePriority",
    env: "WEB_DL_SOURCE_PRIORITY",
    label: "Source priority",
    hint: "Comma-separated source order. Rift tries each source in this order and uses the first one that works. Default: vidrift, primesrc.",
    kind: "text",
  },
];

/** The built-in default of each setting, as the text an env var would hold. */
export const WEBDL_DEFAULTS: Record<WebdlSettingKey, string> = {
  sourceChallengeMs: "25000",
  sourceSelfChallengeMs: "90000",
  handoffSeconds: "120",
  browserConcurrency: "1",
  headless: "true",
  sourceTtlMs: "604800000",
  proxy: "",
  nopechaKey: "",
  nopechaExtPath: "",
  sourcePriority: "vidrift,primesrc",
};

const META = new Map(WEBDL_SETTINGS.map((m) => [m.key, m]));

export interface WebdlConfig {
  /** Click budget for a source page with a tick box, in ms. */
  sourceChallengeMs: number;
  /** Wait for a source page that clears itself, in ms. */
  sourceSelfChallengeMs: number;
  /** Time the owner gets to click a stuck row, in seconds. */
  handoffSeconds: number;
  /** How many rows may hold a browser at once. */
  browserConcurrency: number;
  /** Headless is the default: only the exact value `false` opens a window. */
  headless: boolean;
  /** How long a resolved source server list is kept, in ms. */
  sourceTtlMs: number;
  /** Proxy URL for the browser (may carry a password: never log it). */
  proxy: string;
  /** NopeCHA key (secret: never log it). */
  nopechaKey: string;
  /** Folder of the unpacked NopeCHA addon. */
  nopechaExtPath: string;
  /** Comma-separated source order in force, e.g. "vidrift,primesrc". */
  sourcePriority: string;
  /** Which value is in force for each setting. */
  sources: Record<WebdlSettingKey, WebdlSettingSource>;
}

/** A text value into a whole number inside a range, or null when it is not a number. */
const whole = (raw: string, min: number, max: number): number | null => {
  const n = Math.floor(Number(raw.trim()));
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(max, Math.max(min, n));
};

/** The raw text in force for one setting, and where it came from. An empty value means "not set". */
export function resolveOne(
  key: WebdlSettingKey,
  db: Partial<Record<WebdlSettingKey, string>>,
  env: Record<string, string | undefined>,
): { raw: string; source: WebdlSettingSource } {
  const fromDb = (db[key] ?? "").trim();
  if (fromDb) return { raw: fromDb, source: "database" };
  const fromEnv = (env[META.get(key)!.env] ?? "").trim();
  if (fromEnv) return { raw: fromEnv, source: "environment" };
  return { raw: WEBDL_DEFAULTS[key], source: "default" };
}

/**
 * The whole configuration from a set of database values and an environment. Pure, so the order of precedence is tested
 * without a database.
 */
export function resolveWebdlConfig(
  input: { db?: Partial<Record<WebdlSettingKey, string>>; env?: Record<string, string | undefined> } = {},
): WebdlConfig {
  const db = input.db ?? {};
  const env = input.env ?? process.env;
  const sources = {} as Record<WebdlSettingKey, WebdlSettingSource>;
  const raw = (key: WebdlSettingKey): string => {
    const r = resolveOne(key, db, env);
    sources[key] = r.source;
    return r.raw;
  };
  // The source budgets keep their own pure clamps in `sources/session.ts`; these two are only a sanity limit here.
  const challenge = whole(raw("sourceChallengeMs"), 5_000, 90_000) ?? 25_000;
  const selfChallenge = whole(raw("sourceSelfChallengeMs"), 5_000, 90_000) ?? 90_000;
  const handoff = whole(raw("handoffSeconds"), 30, 600) ?? 120;
  const browsers = whole(raw("browserConcurrency"), 1, 4) ?? 1;
  const ttl = whole(raw("sourceTtlMs"), 60_000, 30 * 24 * 3_600_000) ?? 604_800_000;
  return {
    sourceChallengeMs: challenge,
    sourceSelfChallengeMs: selfChallenge,
    handoffSeconds: handoff,
    browserConcurrency: browsers,
    headless: raw("headless").toLowerCase() !== "false",
    sourceTtlMs: ttl,
    proxy: raw("proxy"),
    nopechaKey: raw("nopechaKey"),
    nopechaExtPath: raw("nopechaExtPath"),
    sourcePriority: raw("sourcePriority"),
    sources,
  };
}

/** The last database values read by `loadWebdlConfig()`. Empty until the first load. */
let dbValues: Partial<Record<WebdlSettingKey, string>> = {};
let loadedAt = 0;

/** The configuration in force now: the last database values, the current environment, and the defaults. */
export function webdlConfig(): WebdlConfig {
  return resolveWebdlConfig({ db: dbValues, env: process.env });
}

/** The raw text in force for one setting (the database value, else the environment, else the default). */
export function webdlRaw(key: WebdlSettingKey): string {
  return resolveOne(key, dbValues, process.env).raw;
}

/**
 * How long the browser may keep working on one challenge page, across every click budget and every reload, in ms.
 *
 * This is the hard outer limit: a tick box that is still unchecked after one click budget no longer ends the run, the
 * sidecar waits, clicks again and reloads the page. `WEB_DL_CHALLENGE_OUTER_MS`, default 180 s, clamped to 20..900 s.
 * Env only on purpose: it is a safety limit for a stuck page, not a number a row changes day to day.
 */
export function challengeOuterMs(raw: string | undefined = process.env.WEB_DL_CHALLENGE_OUTER_MS): number {
  const n = Math.floor(Number((raw ?? "").trim()));
  if (!Number.isFinite(n) || n <= 0) return 180_000;
  return Math.min(900_000, Math.max(20_000, n));
}

/** The database values of a `Settings` row, as text. Only keys the owner set are returned. */
function dbValuesOf(settings: Partial<Settings>): Partial<Record<WebdlSettingKey, string>> {
  const out: Partial<Record<WebdlSettingKey, string>> = {};
  for (const m of WEBDL_SETTINGS) {
    const value = settings[m.field];
    if (typeof value === "string" && value.trim()) out[m.key] = value.trim();
  }
  return out;
}

/**
 * Read the settings row so the next row of the downloader uses what the owner saved. The `getSettings` cache is a few
 * seconds, so calling this before every row costs nothing. A database that cannot be read keeps the last values: a
 * download must never fail because the settings row is busy.
 */
export async function loadWebdlConfig(): Promise<WebdlConfig> {
  if (process.env.VITEST) return webdlConfig();
  try {
    const settings = await getSettings();
    dbValues = dbValuesOf(settings);
    loadedAt = Date.now();
  } catch (e) {
    console.warn(`[webdl] settings could not be read, keeping the last ones: ${(e as Error)?.message ?? e}`);
  }
  return webdlConfig();
}

/**
 * Apply a settings row at once (the admin saved it): no wait for the cache, and the next row reads it. Called by the
 * settings PUT, so a change applies without a container recreate.
 */
export function applyWebdlSettings(settings: Partial<Settings>): WebdlConfig {
  dbValues = dbValuesOf(settings);
  loadedAt = Date.now();
  return webdlConfig();
}

/** When the database values were last read (ms since the epoch, 0 before the first load). */
export const webdlConfigLoadedAt = (): number => loadedAt;

/** A proxy URL with its password hidden: `http://user:••••@host:port`. A URL with no credentials is returned as it is. */
export function maskProxy(url: string): string {
  const text = (url ?? "").trim();
  if (!text || !text.includes("@")) return text;
  const at = text.lastIndexOf("@");
  const credentials = text.slice(0, at);
  const schemeAt = credentials.indexOf("://");
  const scheme = schemeAt >= 0 ? credentials.slice(0, schemeAt + 3) : "";
  const user = credentials.slice(scheme.length).split(":")[0] ?? "";
  return `${scheme}${user ? `${user}:` : ""}••••${text.slice(at)}`;
}

/** A secret as the admin page shows it: four dots and the last four characters, never the whole value. */
export function maskSecret(value: string): string {
  const text = (value ?? "").trim();
  if (!text) return "";
  return text.length > 4 ? `••••${text.slice(-4)}` : "••••";
}

export interface WebdlEffectiveSetting {
  key: WebdlSettingKey;
  /** The owner's label. */
  label: string;
  /** One line saying what it does. */
  hint: string;
  /** The env var of the same name. */
  env: string;
  /** The value in force, masked when it is a secret. */
  value: string;
  /** Which value is in force. */
  source: WebdlSettingSource;
  /** The value is hidden on purpose. */
  secret: boolean;
}

/**
 * What the admin page shows: every setting with the value in force and where it came from. Secrets are masked here, and
 * this is the only shape the page ever sees.
 */
export function webdlEffective(config: WebdlConfig = webdlConfig()): WebdlEffectiveSetting[] {
  return WEBDL_SETTINGS.map((m) => {
    const raw = resolveOne(m.key, dbValues, process.env).raw;
    const secret = !!m.secret;
    const value = secret ? (m.key === "proxy" ? maskProxy(raw) : maskSecret(raw)) : raw;
    return { key: m.key, label: m.label, hint: m.hint, env: m.env, value, source: config.sources[m.key], secret };
  });
}

/**
 * The environment the sidecar runs with: the NopeCHA key and addon folder go in from the configuration, so a key saved on
 * the admin page reaches the browser without a container recreate. Never log the result of this function.
 */
export function webdlSidecarEnv(
  base: NodeJS.ProcessEnv = process.env,
  config: WebdlConfig = webdlConfig(),
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  if (config.nopechaKey) env.NOPECHA_KEY = config.nopechaKey;
  else delete env.NOPECHA_KEY;
  if (config.nopechaExtPath) env.NOPECHA_EXT_PATH = config.nopechaExtPath;
  return env;
}

/** One line for a log when the addon state matters: names where the key came from, never the key. */
export function nopechaKeyOrigin(): string {
  const source = resolveOne("nopechaKey", dbValues, process.env).source;
  if (source === "database") return "nopecha: key set from the database";
  if (source === "environment") return "nopecha: key set in the environment";
  return "nopecha: no key set";
}

/** Tests only: forget the loaded database values, so the next call starts from the environment and the defaults. */
export function resetWebdlConfig(): void {
  dbValues = {};
  loadedAt = 0;
}
