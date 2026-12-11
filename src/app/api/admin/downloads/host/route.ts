import { z } from "zod";
import { route, body } from "@/server/api";
import { getAdapterViews, engineAvailable } from "@/server/webdl/admin";
import { resolveForAdmin, startHostDownload } from "@/server/webdl/manager";
import { mapWebdlError } from "@/server/webdl/admin";

/**
 * Video-host downloads (Voe / Streamtape / DoodStream). Admin only, like the rest of the downloads API.
 * `resolve` opens the page in Camoufox and returns the stream it found; `start` copies that stream into the library.
 */
export const GET = route("admin", async () => ({
  adapters: getAdapterViews(),
  engine: await engineAvailable(),
}));

export const POST = route("admin", async ({ req, auth }) => {
  const d = await body(
    req,
    z.object({
      action: z.enum(["resolve", "start"]),
      url: z.string().trim().min(8).max(2000).optional(),
      resolutionId: z.string().uuid().optional(),
      name: z.string().trim().max(200).optional(),
      tmdbId: z.number().int().positive().optional(),
      mediaType: z.enum(["movie", "tv"]).optional(),
      season: z.number().int().min(0).max(200).optional(),
    }),
  );
  try {
    if (d.action === "resolve") {
      if (!d.url) return { error: "A page URL is required" };
      return { resolution: await resolveForAdmin(d.url) };
    }
    if (!d.resolutionId && !d.url) return { error: "Resolve the link first" };
    const download = await startHostDownload({ ...d, createdBy: auth.user.id });
    return { download };
  } catch (e) {
    mapWebdlError(e);
  }
});
