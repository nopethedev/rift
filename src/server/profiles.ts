/** Creating, editing and deleting profiles: the same rules for the website (/api) and the Rift Solo apps (/v1). */
import "server-only";
import { z } from "zod";
import { db } from "./db";
import { HttpError } from "./api";
import { MAX_PROFILES } from "./auth";
import { hashSecret, verifySecret } from "./security";
import { rateLimit, resetRateLimit } from "./ratelimit";
import { avatarSchema, favoriteGenresSchema, pinSchema } from "./validators";

const name = z.string().trim().min(1).max(24);

export const newProfileSchema = z.object({ name, avatar: avatarSchema, isKids: z.boolean().default(false), favoriteGenres: favoriteGenresSchema.optional(), pin: pinSchema.nullish() });

export const profileChangesSchema = z.object({
  name: name.optional(),
  avatar: avatarSchema.optional(),
  isKids: z.boolean().optional(),
  favoriteGenres: favoriteGenresSchema.optional(),
  pin: pinSchema.nullish(), // null = remove PIN, undefined = keep
  currentPin: z.string().max(8).optional(),
});

async function own(userId: string, id: string) {
  const p = await db.profile.findFirst({ where: { id, userId } });
  if (!p) throw new HttpError(404, "Profile not found");
  return p;
}

/** A PIN-protected profile is only changed by someone who knows its PIN; guesses are limited. */
async function checkPin(userId: string, p: { id: string; pinHash: string | null }, pin: string | undefined) {
  if (!p.pinHash) return;
  if (!pin) throw new HttpError(403, "Current PIN required");
  const key = `pin:${userId}:${p.id}`;
  const wait = rateLimit(key, 5, 10 * 60_000);
  if (wait) throw new HttpError(429, `Too many PIN attempts. Try again in ${Math.ceil(wait / 60)} min.`, { retryAfter: wait });
  if (!(await verifySecret(pin, p.pinHash))) throw new HttpError(403, "Incorrect PIN");
  resetRateLimit(key);
}

export async function createProfile(userId: string, d: z.infer<typeof newProfileSchema>) {
  const pinHash = d.pin ? await hashSecret(d.pin) : null;
  // Count + create in one transaction so two concurrent requests can't exceed the cap.
  const p = await db.$transaction(async (tx) => {
    if ((await tx.profile.count({ where: { userId } })) >= MAX_PROFILES) throw new HttpError(409, `Maximum of ${MAX_PROFILES} profiles reached`);
    return tx.profile.create({ data: { userId, name: d.name, avatar: d.avatar, isKids: d.isKids, pinHash, favoriteGenres: d.favoriteGenres?.length ? JSON.stringify(d.favoriteGenres) : null } });
  });
  return p.id;
}

export async function updateProfile(userId: string, id: string, d: z.infer<typeof profileChangesSchema>) {
  const p = await own(userId, id);
  if (d.pin !== undefined || d.name || d.avatar || d.isKids !== undefined || d.favoriteGenres !== undefined) await checkPin(userId, p, d.currentPin);
  await db.profile.update({
    where: { id: p.id },
    data: {
      name: d.name, avatar: d.avatar, isKids: d.isKids,
      favoriteGenres: d.favoriteGenres === undefined ? undefined : JSON.stringify(d.favoriteGenres),
      pinHash: d.pin === undefined ? undefined : d.pin === null ? null : await hashSecret(d.pin),
    },
  });
}

export async function deleteProfile(userId: string, id: string, pin: string | undefined) {
  const p = await own(userId, id);
  if ((await db.profile.count({ where: { userId } })) <= 1) throw new HttpError(409, "You need at least one profile");
  await checkPin(userId, p, pin);
  await db.profile.delete({ where: { id: p.id } });
  await db.session.updateMany({ where: { userId, profileId: p.id }, data: { profileId: null } });
}
