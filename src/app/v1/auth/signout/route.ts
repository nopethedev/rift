import { db } from "@/server/db";
import { solo } from "@/server/solo/session";

export const POST = solo("user", async ({ auth }) => {
  await db.session.deleteMany({ where: { id: auth.sessionId } });
});
