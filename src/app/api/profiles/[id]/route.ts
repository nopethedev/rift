import { z } from "zod";
import { db } from "@/server/db";
import { route, body, HttpError } from "@/server/api";
import { selectProfile } from "@/server/auth";
import { verifySecret } from "@/server/security";
import { deleteProfile, profileChangesSchema, updateProfile } from "@/server/profiles";
import { rateLimit, resetRateLimit } from "@/server/ratelimit";

type P = { id: string };

export const PATCH = route<P>("user", async ({ req, auth, params }) => {
  await updateProfile(auth.user.id, params.id, await body(req, profileChangesSchema));
  return { ok: true };
});

export const DELETE = route<P>("user", async ({ req, auth, params }) => {
  await deleteProfile(auth.user.id, params.id, req.nextUrl.searchParams.get("pin") ?? undefined);
  return { ok: true };
});

/** Select the active profile for this session (verifies the PIN when set). */
export const POST = route<P>("user", async ({ req, auth, params }) => {
  const p = await db.profile.findFirst({ where: { id: params.id, userId: auth.user.id } });
  if (!p) throw new HttpError(404, "Profile not found");
  if (p.pinHash) {
    const { pin } = await body(req, z.object({ pin: z.string().max(8).optional() }));
    const key = `pin:${auth.user.id}:${p.id}`;
    const wait = rateLimit(key, 5, 10 * 60_000);
    if (wait) throw new HttpError(429, `Too many PIN attempts. Try again in ${Math.ceil(wait / 60)} min.`, { retryAfter: wait });
    if (!pin || !(await verifySecret(pin, p.pinHash))) throw new HttpError(403, "Incorrect PIN");
    resetRateLimit(key);
  }
  await selectProfile(auth.sessionId, p.id);
  return { ok: true };
});
