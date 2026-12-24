import { db } from "@/server/db";
import { route, body } from "@/server/api";
import { MAX_PROFILES } from "@/server/auth";
import { parseFavoriteGenres } from "@/lib/taste";
import { createProfile, newProfileSchema } from "@/server/profiles";

export const GET = route("user", async ({ auth }) => {
  const profiles = await db.profile.findMany({ where: { userId: auth.user.id }, orderBy: { createdAt: "asc" } });
  return { max: MAX_PROFILES, profiles: profiles.map((p) => ({ id: p.id, name: p.name, avatar: p.avatar, isKids: p.isKids, hasPin: !!p.pinHash, favoriteGenres: parseFavoriteGenres(p.favoriteGenres) })) };
});

export const POST = route("user", async ({ req, auth }) => ({ id: await createProfile(auth.user.id, await body(req, newProfileSchema)) }));
