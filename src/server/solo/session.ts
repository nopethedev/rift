/**
 * Sign-in for Rift Solo apps (the /v1 API). Apps send `Authorization: Bearer <token>` instead of a cookie. Their sessions
 * are marked kind "solo": they work only here, never as a browser login, and can't reach the rest of Rift or its admin.
 */
import "server-only";
import type { NextRequest } from "next/server";
import { db } from "../db";
import { HttpError, json, reqIp } from "../api";
import { rateLimit } from "../ratelimit";
import { newToken, sha256 } from "../security";

const LIFETIME_MS = 180 * 86400_000;

export interface SoloProfile { id: string; name: string; avatar: string; isKids: boolean; hasPin: boolean }
export interface SoloAuth {
  sessionId: string;
  user: { id: string; username: string; name: string; role: "ADMIN" | "USER"; createdAt: number };
  profile: SoloProfile | null;
}

export async function profilesOf(userId: string): Promise<SoloProfile[]> {
  const ps = await db.profile.findMany({ where: { userId }, orderBy: { createdAt: "asc" } });
  return ps.map((p) => ({ id: p.id, name: p.name, avatar: p.avatar, isKids: p.isKids, hasPin: !!p.pinHash }));
}

export const userDTO = (u: SoloAuth["user"]) => ({ id: u.id, email: u.username, name: u.name, createdAt: u.createdAt });

export async function createSoloSession(userId: string, profileId: string | null, o: { device: string; ip: string }) {
  const token = newToken();
  await db.session.create({ data: { tokenHash: sha256(token), userId, profileId, kind: "solo", userAgent: o.device.slice(0, 250), ip: o.ip, expiresAt: new Date(Date.now() + LIFETIME_MS) } });
  return token;
}

async function read(req: Request): Promise<SoloAuth | null> {
  const token = /^Bearer\s+([\w-]{20,200})$/i.exec(req.headers.get("authorization") ?? "")?.[1];
  if (!token) return null;
  const row = await db.session.findUnique({ where: { tokenHash: sha256(token) }, include: { user: true } });
  if (!row || row.kind !== "solo" || row.expiresAt < new Date() || row.user.disabled) return null;
  if (Date.now() - row.lastSeenAt.getTime() > 5 * 60_000) {
    // used apps stay signed in
    db.session.update({ where: { id: row.id }, data: { lastSeenAt: new Date(), expiresAt: new Date(Date.now() + LIFETIME_MS) } }).catch(() => {});
  }
  const p = row.profileId ? await db.profile.findFirst({ where: { id: row.profileId, userId: row.userId } }) : null;
  const u = row.user;
  return {
    sessionId: row.id,
    user: { id: u.id, username: u.username, name: u.displayName || u.username, role: u.role as "ADMIN" | "USER", createdAt: u.createdAt.getTime() },
    profile: p ? { id: p.id, name: p.name, avatar: p.avatar, isKids: p.isKids, hasPin: !!p.pinHash } : null,
  };
}

type Level = "none" | "user" | "profile";
interface Ctx<P> { req: NextRequest; params: P; auth: SoloAuth; profile: SoloProfile; ip: string }

export function solo<P = Record<string, string>>(level: Level, fn: (ctx: Ctx<P>) => Promise<unknown>, opts: { rate?: { key: string; max: number; windowMs: number } } = {}) {
  return async (req: NextRequest, rc: { params: Promise<P> }): Promise<Response> => {
    try {
      const ip = reqIp(req);
      if (opts.rate) {
        const wait = rateLimit(`${opts.rate.key}:${ip}`, opts.rate.max, opts.rate.windowMs);
        if (wait) throw new HttpError(429, `Too many requests. Try again in ${wait}s.`);
      }
      let auth: SoloAuth | null = null;
      if (level !== "none") {
        auth = await read(req);
        if (!auth) throw new HttpError(401, "Signed out. Sign in again.");
        if (level === "profile" && !auth.profile) throw new HttpError(428, "Choose a profile first");
      }
      const out = await fn({ req, params: await rc.params, auth: auth as SoloAuth, profile: auth?.profile as SoloProfile, ip });
      return out instanceof Response ? out : json(out ?? { ok: true });
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message, ...e.extra }, { status: e.status });
      console.error(`[solo] ${req.method} ${req.nextUrl.pathname}:`, e);
      return json({ error: "Something went wrong on the server" }, { status: 500 });
    }
  };
}
