import { z } from "zod";
import { body, route } from "@/server/api";
import { selfTestView, startSelfTest, stopSelfTest } from "@/server/webdl/selftest";
import { calibrationView } from "@/server/webdl/calibrate";

const Input = z.object({
  id: z.string().trim().min(1).max(40),
  type: z.enum(["movie", "tv"]),
  season: z.number().int().min(1).max(200).optional(),
  episode: z.number().int().min(1).max(2000).optional(),
  pageUrl: z.string().trim().url().refine((u) => u.startsWith("https://"), "use an https host page").optional(),
});

/** The run, the frames after `after` (0 = everything still in memory), and the live calibration session. */
export const GET = route("admin", async ({ req }) => ({
  ...selfTestView(Number(req.nextUrl.searchParams.get("after") ?? 0) || 0),
  calibration: calibrationView(),
}));

/** Start one run. A second start while a test runs is a 409 ("a test is already running"). */
export const POST = route("admin", async ({ req, auth }) => {
  const input = await body(req, Input);
  return { ok: true, run: startSelfTest(input, { role: auth.user.role }) };
});

export const DELETE = route("admin", async ({ req }) => stopSelfTest(req.nextUrl.searchParams.get("reason") ?? undefined));
