import { z } from "zod";
import { route, body, HttpError } from "@/server/api";
import { requireOnDemand } from "@/server/ondemand";
import { mapTorrentError } from "@/server/admin-torrents";
import { startStreamForTitle } from "@/server/torrents/auto";
import { getSettings } from "@/server/settings";
import { isStreamSource, startOnDemand, type StreamSource } from "@/server/ondemand-source";
import { localFileForTitle, webPageForTitle } from "@/server/ondemand-db";
import { startWebStream, type WebStreamMeta } from "@/server/webstream";
import { getMovie, getTv } from "@/server/tmdb";

/**
 * "Play" on a title that is not in the library. Settings → On-demand streaming → Stream source decides what is used:
 * torrent, the stored web host page, or both (torrent first, web host when the torrent cannot start). A title whose file
 * is already on disk is served by the library player instead, whatever the setting says.
 */
export const POST = route("profile", async ({ req, auth }) => {
  await requireOnDemand(auth);
  const d = await body(req, z.object({
    type: z.enum(["movie", "tv"]), tmdbId: z.number().int().positive(),
    season: z.number().int().min(0).max(200).optional(), episode: z.number().int().min(1).max(5000).optional(),
    exclude: z.array(z.string().regex(/^[a-fA-F0-9]{40}$/)).max(10).optional(),
  }));
  const settings = await getSettings();
  const source: StreamSource = isStreamSource(settings.streamSource) ? settings.streamSource : "both";

  const meta = async (): Promise<WebStreamMeta> => {
    const base = {
      subtitle: d.type === "tv" ? `S${d.season ?? 1}:E${d.episode ?? 1}` : undefined,
      backPath: `/title/${d.type}/${d.tmdbId}`,
      type: d.type,
      tmdbId: d.tmdbId,
      season: d.season,
      episode: d.episode,
    };
    if (d.type === "movie") {
      const m = await getMovie(d.tmdbId).catch(() => null);
      return { ...base, title: m?.title ?? `TMDB ${d.tmdbId}` };
    }
    const t = await getTv(d.tmdbId).catch(() => null);
    return { ...base, title: t?.name ?? `TMDB ${d.tmdbId}` };
  };

  try {
    return await startOnDemand({
      source,
      deps: {
        localFile: () => localFileForTitle(d.type, d.tmdbId),
        webPage: () => webPageForTitle(d.type, d.tmdbId, d.season),
        startTorrent: () => startStreamForTitle({ ...d, ownerId: auth.user.id }),
        startWeb: async (pageUrl) => {
          const m = await meta();
          return { id: startWebStream({ pageUrl, meta: { ...m, title: m.title }, ownerId: auth.user.id }).id };
        },
        log: (line) => console.log(line),
      },
    });
  } catch (e) {
    if ((e as { code?: string }).code === "no-web-source") throw new HttpError(404, (e as Error).message);
    mapTorrentError(e);
  }
}, { rate: { key: "ondemand-auto", max: 12, windowMs: 60_000 } });
