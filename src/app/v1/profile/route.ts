import { z } from "zod";
import { db } from "@/server/db";
import { body, HttpError } from "@/server/api";
import { rateLimit, resetRateLimit } from "@/server/ratelimit";
import { verifySecret } from "@/server/security";
import { solo } from "@/server/solo/session";

/** Which of the account's profiles this app is. */
export const PUT = solo("user", async ({ req, auth }) => {
  const d = await body(req, z.object({ profileId: z.string().min(1).max(40), pin: z.string().max(8).nullish() }));
  const p = await db.profile.findFirst({ where: { id: d.profileId, userId: auth.user.id } });
  if (!p) throw new HttpError(404, "Profile not found");
  if (p.pinHash) {
    const key = `pin:${auth.user.id}:${p.id}`;
    const wait = rateLimit(key, 5, 10 * 60_000);
    if (wait) throw new HttpError(429, `Too many PIN attempts. Try again in ${Math.ceil(wait / 60)} min.`);
    if (!d.pin || !(await verifySecret(d.pin, p.pinHash))) throw new HttpError(403, "Incorrect PIN");
    resetRateLimit(key);
  }
  await db.session.update({ where: { id: auth.sessionId }, data: { profileId: p.id } });
  return { ok: true, profile: { id: p.id, name: p.name, isKids: p.isKids } };
});
