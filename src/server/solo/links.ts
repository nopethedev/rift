/**
 * Playback links for Rift Solo. Its desktop player can't send headers with a stream, so a link carries its own proof:
 * signed for one file and one user, and short-lived. The app's sign-in token never appears in a URL.
 */
import "server-only";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { env } from "../config";

export type FileKind = "video" | "audio" | "sub";
const LINK_MS = 8 * 3600_000; // longer than any film, paused for dinner

// Its own random secret, made on first use: the signature is the only check on these links, so it can't be a setting
// that has a default.
let secret: Buffer | null = null;
function key(): Buffer {
  if (secret) return secret;
  const file = path.join(env.dataDir, "solo-link.key");
  mkdirSync(env.dataDir, { recursive: true });
  try { writeFileSync(file, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 }); } catch { /* already there */ }
  const value = readFileSync(file, "utf8").trim();
  if (value.length < 32) throw new Error(`${file} is damaged: delete it and try again`);
  return (secret = Buffer.from(value, "hex"));
}
const mac = (kind: string, id: string, userId: string, exp: number) => createHmac("sha256", key()).update([kind, id, userId, exp].join("\u0001")).digest("base64url");

/** A path on this server; the app prefixes its server address. */
export function signedPath(kind: FileKind, id: string, userId: string, now = Date.now()) {
  const exp = now + LINK_MS;
  return `/v1/file/${kind}/${encodeURIComponent(id)}?u=${encodeURIComponent(userId)}&exp=${exp}&sig=${mac(kind, id, userId, exp)}`;
}

export function validLink(kind: string, id: string, q: URLSearchParams, now = Date.now()): string | null {
  const userId = q.get("u") ?? "", exp = Number(q.get("exp")), sig = q.get("sig") ?? "";
  if (!userId || !(exp > now)) return null;
  const want = Buffer.from(mac(kind, id, userId, exp)), got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got) ? userId : null;
}
