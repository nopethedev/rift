import { z } from "zod";
import { route, body } from "@/server/api";
import { getAdapterViews, engineAvailable } from "@/server/webdl/admin";
import { fromIdForAdmin, resolveForAdmin, startHostDownload } from "@/server/webdl/manager";
import { mapWebdlError } from "@/server/webdl/admin";
import { registerFixtureForTests } from "@/server/webdl/hosts";

/**
 * Video-host downloads (Voe / Streamtape / DoodStream / Mixdrop / Vidhide). Admin only, like the rest of the downloads API.
 *
 * - `resolve` opens a pasted page URL in Chromium and returns the stream it found.
 * - `from-id` asks the chosen source (PrimeSrc by default, VidRift as the backup) for the servers of a movie/episode by
 *   id, and resolves the picked host. The operator does not need a URL at all.
 * - `start` copies a resolved stream into the library.
 */
export const GET = route("admin", async () => ({
  adapters: getAdapterViews(),
  engine: await engineAvailable(),
}));

export const POST = route("admin", async ({ req, auth }) => {
  const d = await body(
    req,
    z.object({
      action: z.enum(["resolve", "start", "from-id"]),
      url: z.string().trim().min(8).max(2000).optional(),
      resolutionId: z.string().uuid().optional(),
      /** Start from a source server key: the source call runs inside the row's own browser, so it can wait for a click. */
      sourceKey: z.string().trim().min(1).max(2000).optional(),
      /** Source provider id for `from-id` or a source-key start: "primesrc" (default) or "vidrift". */
      source: z.string().trim().max(40).optional(),
      name: z.string().trim().max(200).optional(),
      tmdbId: z.number().int().positive().optional(),
      imdbId: z.string().trim().regex(/^tt\d{5,10}$/).optional(),
      mediaType: z.enum(["movie", "tv"]).optional(),
      type: z.enum(["movie", "tv"]).optional(),
      season: z.number().int().min(0).max(200).optional(),
      episode: z.number().int().min(0).max(500).optional(),
      /** Adapter id or source server name ("voe", "Filemoon"); omit to only list the servers. */
      host: z.string().trim().max(40).optional(),
      /**
       * TEST ONLY: accept a page on 127.0.0.1/localhost (the repo fixture host). It is ignored unless the server runs
       * with `WEB_DL_ALLOW_LOCAL_TEST=1`, so a real deployment still refuses a local or private address.
       */
      allowLocalHosts: z.boolean().optional(),
    }),
  );
  try {
    if (d.action === "from-id") {
      if (!d.tmdbId && !d.imdbId) return { error: "A TMDb or IMDb id is required" };
      const type = d.type ?? d.mediaType ?? "movie";
      if (type === "tv" && (d.season === undefined || d.episode === undefined)) {
        return { error: "An episode needs a season and an episode number" };
      }
      return await fromIdForAdmin({ type, tmdbId: d.tmdbId, imdbId: d.imdbId, season: d.season, episode: d.episode, host: d.host, source: d.source });
    }
    if (d.action === "resolve") {
      if (!d.url) return { error: "A page URL is required" };
      return { resolution: await resolveForAdmin(d.url) };
    }
    if (!d.resolutionId && !d.url && !d.sourceKey) return { error: "Resolve the link first" };
    const allowLocalHosts = d.allowLocalHosts && process.env.WEB_DL_ALLOW_LOCAL_TEST === "1";
    if (allowLocalHosts) await registerFixtureForTests();
    const download = await startHostDownload({
      ...d,
      source: d.sourceKey ? { key: d.sourceKey, provider: d.source } : undefined,
      allowLocalHosts,
      createdBy: auth.user.id,
    });
    return { download };
  } catch (e) {
    mapWebdlError(e);
  }
});
