import { z } from "zod";
import { route } from "@/server/api";
import { deleteCalibration, listCalibrations } from "@/server/webdl/calibration";

/** Every saved click, newest first, so the owner can see and delete them. */
export const GET = route("admin", async ({ req }) => ({
  calibrations: await listCalibrations(req.nextUrl.searchParams.get("host") ?? undefined),
}));

export const DELETE = route("admin", async ({ req }) => {
  const id = z.string().min(1).max(64).parse(req.nextUrl.searchParams.get("id") ?? "");
  return { ok: await deleteCalibration(id) };
});
