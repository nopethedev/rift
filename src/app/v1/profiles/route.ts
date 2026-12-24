import { body } from "@/server/api";
import { createProfile, newProfileSchema } from "@/server/profiles";
import { solo } from "@/server/solo/session";

/** A new profile, made in a Rift Solo app. */
export const POST = solo("user", async ({ req, auth }) => ({ id: await createProfile(auth.user.id, await body(req, newProfileSchema)) }));
