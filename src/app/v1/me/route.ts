import { HttpError } from "@/server/api";
import { profilesOf, solo, userDTO } from "@/server/solo/session";

export const GET = solo("user", async ({ auth }) => ({ user: userDTO(auth.user), kind: "rift", profiles: await profilesOf(auth.user.id), profileId: auth.profile?.id ?? null }));

export const DELETE = solo("user", async () => {
  throw new HttpError(403, "Accounts on this server are managed by its admin.");
});
