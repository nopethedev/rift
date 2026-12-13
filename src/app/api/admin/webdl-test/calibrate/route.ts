import { z } from "zod";
import { HttpError, body, route } from "@/server/api";
import { calibrationView, clickCalibration, startCalibration, stopCalibration } from "@/server/webdl/calibrate";
import { isSourcePage, sourcePageUrl } from "@/server/webdl/sources/page";

/**
 * `pageUrl` is optional on purpose: an empty box (or just the source domain) opens the source `/l` page with the key Rift
 * saw last, so the source page can be calibrated without a row existing. A host page still needs its own URL.
 */
const Start = z.object({
  host: z.string().trim().max(40).optional(),
  pageUrl: z.string().trim().max(2000).optional(),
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

/**
 * Open the page, paused, for the admin's click.
 *
 * Three shapes are accepted: a host page URL (with the adapter that handles it), the full source `/l?key=…` link, and
 * the source domain alone (or nothing), which uses the configured source URL and the key Rift saw last.
 */
export const POST = route("admin", async ({ req, auth }) => {
  const input = await body(req, Start);
  const typed = (input.pageUrl ?? "").trim();
  // The source page, named by a bare domain, by the `/l` path, or by an empty box.
  const asSource = !/:\/\//.test(typed) || isSourcePage(typed) || /\/l(?:\?|$)/.test(typed);
  const pageUrl = asSource ? sourcePageUrl(typed) : typed;
  if (!pageUrl) {
    throw new HttpError(
      400,
      "Rift has no source key yet: paste the full /l link (it contains key=…), or run one source row first.",
    );
  }
  return startCalibration({ host: input.host ?? "", pageUrl, purpose: input.purpose, role: auth.user.role });
});

/** The admin's click on the frame: it goes into the live browser, as a fraction of the frame. */
export const PUT = route("admin", async ({ req }) => clickCalibration(await body(req, Point)));

export const DELETE = route("admin", async () => stopCalibration());
