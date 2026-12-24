import { HttpError } from "@/server/api";
import { MAX_PROFILES } from "@/server/auth";
import { profilesOf, solo, userDTO } from "@/server/solo/session";

export const GET = solo("user", async ({ auth }) => ({ user: userDTO(auth.user), kind: "rift", profiles: await profilesOf(auth.user.id), profileId: auth.profile?.id ?? null, maxProfiles: MAX_PROFILES }));

export const DELETE = solo("user", async () => {
  throw new HttpError(403, "Accounts on this server are managed by its admin.");
});
