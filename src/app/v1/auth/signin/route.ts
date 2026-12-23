import { z } from "zod";
import { db } from "@/server/db";
import { body, HttpError } from "@/server/api";
import { rateLimit, resetRateLimit } from "@/server/ratelimit";
import { hashSecret, verifySecret } from "@/server/security";
import { createSoloSession, profilesOf, solo, userDTO } from "@/server/solo/session";

let dummyHash: Promise<string> | null = null;

/** Rift Solo signs in with the same username and password as the website. ("email" is the field the app sends.) */
export const POST = solo(
  "none",
  async ({ req, ip }) => {
    const d = await body(req, z.object({ email: z.string().min(1).max(64), password: z.string().min(1).max(256), device: z.string().max(100).default("Rift Solo") }));
    const uname = d.email.trim().toLowerCase();
    const wait = rateLimit(`login-user:${uname}`, 8, 15 * 60_000); // shared with the website's sign-in
    if (wait) throw new HttpError(429, `Too many attempts. Try again in ${Math.ceil(wait / 60)} min.`);
    const user = await db.user.findUnique({ where: { username: uname } });
    const ok = await verifySecret(d.password, user?.passwordHash ?? (await (dummyHash ??= hashSecret("rift-dummy"))));
    if (!user || !ok || user.disabled) throw new HttpError(401, user?.disabled && ok ? "Account disabled" : "Wrong username or password");
    resetRateLimit(`login-user:${uname}`);

    const profiles = await profilesOf(user.id);
    const only = profiles.length === 1 && !profiles[0].hasPin ? profiles[0].id : null; // nothing to ask
    const token = await createSoloSession(user.id, only, { device: d.device, ip });
    const me = { id: user.id, username: user.username, name: user.displayName || user.username, role: user.role as "ADMIN" | "USER", createdAt: user.createdAt.getTime() };
    return { token, user: userDTO(me), kind: "rift", profiles, profileId: only };
  },
  { rate: { key: "login-ip", max: 30, windowMs: 15 * 60_000 } },
);
