import { HttpError } from "@/server/api";
import { solo } from "@/server/solo/session";

export const POST = solo("none", async () => {
  throw new HttpError(403, "Accounts on this server are created by its admin. Sign in instead.");
});
