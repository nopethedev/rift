import { body } from "@/server/api";
import { deleteProfile, profileChangesSchema, updateProfile } from "@/server/profiles";
import { solo } from "@/server/solo/session";

type P = { id: string };

export const PATCH = solo<P>("user", async ({ req, auth, params }) => {
  await updateProfile(auth.user.id, params.id, await body(req, profileChangesSchema));
});

export const DELETE = solo<P>("user", async ({ req, auth, params }) => {
  await deleteProfile(auth.user.id, params.id, req.nextUrl.searchParams.get("pin") ?? undefined);
});
