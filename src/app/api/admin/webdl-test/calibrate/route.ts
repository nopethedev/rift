import { z } from "zod";
import { body, route } from "@/server/api";
import { calibrationView, clickCalibration, startCalibration, stopCalibration } from "@/server/webdl/calibrate";

const Start = z.object({
  host: z.string().trim().min(1).max(40),
  pageUrl: z.string().trim().url().refine((u) => u.startsWith("https://"), "use an https host page"),
  purpose: z.enum(["challenge", "extract"]),
});

const Point = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  width: z.number().positive().max(20000),
  height: z.number().positive().max(20000),
});

/** The live session, if one is open. */
export const GET = route("admin", async () => calibrationView());

/** Open the page, paused, for the admin's click. */
export const POST = route("admin", async ({ req, auth }) => {
  const input = await body(req, Start);
  return startCalibration({ ...input, role: auth.user.role });
});

/** The admin's click on the frame: it goes into the live browser, as a fraction of the frame. */
export const PUT = route("admin", async ({ req }) => clickCalibration(await body(req, Point)));

export const DELETE = route("admin", async () => stopCalibration());
