/**
 * The `cf_clearance` pair the admin copies from their own browser: the cookie and the user agent that solved the
 * challenge. Cloudflare ties the two together, so both are stored and both are replayed.
 *
 * Stored in the settings table (survives a restart), with `WEB_DL_CLEARANCE` / `WEB_DL_CLEARANCE_UA` as a fallback for
 * headless setups. The value is never printed: status lines name the cookie and where it came from, nothing more.
 */
import "server-only";
import { getSettings } from "@/server/settings";
import { BROWSER_UA } from "./domains";

export interface Clearance {
  /** Cookie header value, e.g. `cf_clearance=abc; __cf_bm=def`. */
  cookie: string;
  userAgent: string;
  source: "settings" | "env";
}

export interface ClearanceDeps {
  read?: () => Promise<{ webdlClearance: string; webdlClearanceUA: string }>;
  write?: (patch: { webdlClearance: string; webdlClearanceUA: string }) => Promise<unknown>;
  log?: (line: string) => void;
}

const readSaved = async () => {
  const s = await getSettings();
  return { webdlClearance: s.webdlClearance, webdlClearanceUA: s.webdlClearanceUA };
};

const writeSaved = async (patch: { webdlClearance: string; webdlClearanceUA: string }) => {
  const { updateSettings } = await import("@/server/settings");
  await updateSettings(patch);
};

/** Trim what a paste brings along (a `Cookie:` prefix, quotes, newlines) and check it looks like one cookie. */
export function normalizeClearance(cookie: string, userAgent: string): { cookie: string; userAgent: string } | null {
  let value = (cookie ?? "").trim().replace(/^cookie\s*:\s*/i, "").replace(/[\r\n]+/g, " ").trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1).trim();
  if (!value.includes("=") || /\s/.test(value.split("=")[1]?.split(";")[0] ?? "")) return null;
  const ua = (userAgent ?? "").trim().replace(/[\r\n]+/g, " ");
  return { cookie: value, userAgent: ua || BROWSER_UA };
}

export async function getClearance(deps: ClearanceDeps = {}): Promise<Clearance | null> {
  const saved = await (deps.read ?? readSaved)();
  const fromSettings = normalizeClearance(saved.webdlClearance, saved.webdlClearanceUA);
  if (fromSettings) return { ...fromSettings, source: "settings" };
  const fromEnv = normalizeClearance(process.env.WEB_DL_CLEARANCE || "", process.env.WEB_DL_CLEARANCE_UA || "");
  return fromEnv ? { ...fromEnv, source: "env" } : null;
}

/** Store a pasted pair. Throws when the paste is not a cookie, so the admin sees it instead of a silent no-op. */
export async function saveClearance(cookie: string, userAgent: string, deps: ClearanceDeps = {}): Promise<Clearance> {
  if (!(cookie ?? "").trim()) throw new Error("Paste the cf_clearance cookie first.");
  const pair = normalizeClearance(cookie, userAgent);
  if (!pair) throw new Error("That does not look like a cookie header. Copy the value of cf_clearance (name=value), not the whole browser store.");
  await (deps.write ?? writeSaved)({ webdlClearance: pair.cookie, webdlClearanceUA: pair.userAgent });
  return { ...pair, source: "settings" };
}

/** Delete the stored pair and say why, once. A failed or challenge page is never cached, so this is safe. */
export async function clearClearance(reason: string, deps: ClearanceDeps = {}): Promise<void> {
  await (deps.write ?? writeSaved)({ webdlClearance: "", webdlClearanceUA: "" });
  (deps.log ?? ((line: string) => console.log(line)))(`[webdl] clearance expired: ${reason}`);
}

/** A request that used the pair answered 401/403: Cloudflare no longer accepts it, so drop it and go back to the browser. */
export async function clearanceRejected(status: number, url: string, deps: ClearanceDeps = {}): Promise<boolean> {
  if (status !== 401 && status !== 403) return false;
  let host = "the source";
  try {
    host = new URL(url).hostname;
  } catch {
    /* keep the generic name */
  }
  await clearClearance(`${host} answered HTTP ${status}`, deps);
  return true;
}

/** One line for the test mode: whether a pair is stored, never the value. */
export async function clearanceStatus(deps: ClearanceDeps = {}): Promise<string> {
  const pair = await getClearance(deps);
  if (!pair) return "no clearance saved: the browser must pass the challenge";
  const names = pair.cookie
    .split(";")
    .map((p) => p.split("=")[0]?.trim())
    .filter(Boolean);
  const where = pair.source === "env" ? "from WEB_DL_CLEARANCE" : "from Settings";
  return `clearance saved (${names.join(", ") || "cookie"}, ${where}): replayed with its user agent`;
}
