import { z } from "zod";
import { body, route } from "@/server/api";
import { deleteCalibration, listCalibrations, SOURCE_CALIBRATION_HOST } from "@/server/webdl/calibration";
import { calibrationView, clickCalibration, startCalibrationForHost, stopCalibration } from "@/server/webdl/calibrate";
import { adapterChoices } from "@/server/webdl/hosts";

/**
 * Saved clicks, plus the live page the owner can open at any time.
 *
 * GET                → the saved clicks, the live session (if one is open) and the host list the page offers.
 * POST { host, purpose, downloadId? } → open the live page for that host (or for that row) and pause it for a click.
 * PUT  { x, y, width, height }        → the owner's tap on the live frame; it goes into the browser.
 * DELETE ?stop=1                      → stop the live page.
 * DELETE ?id=<calibration id>         → delete one saved click.
 */
export const GET = route("admin", async ({ req }) => ({
  calibrations: await listCalibrations(req.nextUrl.searchParams.get("host") ?? undefined),
  calibration: calibrationView(),
  // The source page joins the host list: it is a calibration target of its own, and it is not a video host.
  hosts: [{ id: SOURCE_CALIBRATION_HOST, label: "Source page (the /l endpoint)", domains: [] }, ...adapterChoices()],
}));

const Start = z.object({
  host: z.string().trim().max(40).optional(),
  purpose: z.enum(["challenge", "extract"]),
  downloadId: z.string().trim().min(1).max(64).optional(),
});

const Point = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  width: z.number().int().min(1).max(20000),
  height: z.number().int().min(1).max(20000),
});

/** Open a live page and pause it where the owner's click is needed. */
export const POST = route("admin", async ({ req, auth }) => {
  const input = await body(req, Start);
  const calibration = await startCalibrationForHost({
    host: input.host ?? "",
    purpose: input.purpose,
    downloadId: input.downloadId ?? null,
    role: auth.user.role,
    // Only the in-repo fixture host is ever local: production has no such flag.
    allowLocalHosts: process.env.WEB_DL_ALLOW_LOCAL_TEST === "1",
  });
  return { calibration };
});

/** The owner's tap on the live frame. */
export const PUT = route("admin", async ({ req }) => ({ calibration: clickCalibration(await body(req, Point)) }));

export const DELETE = route("admin", async ({ req }) => {
  if (req.nextUrl.searchParams.get("stop")) return { calibration: stopCalibration() };
  const id = z.string().min(1).max(64).parse(req.nextUrl.searchParams.get("id") ?? "");
  return { ok: await deleteCalibration(id) };
});
