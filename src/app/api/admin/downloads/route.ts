import { z } from "zod";
import { route, parse, json } from "@/server/api";
import { getTorrentManager } from "@/server/torrents/manager";
import { withArt } from "@/server/download-art";
import { mapTorrentError, readTorrentSource } from "@/server/admin-torrents";
import { hostDownloadSpeeds, isHostDownload } from "@/server/webdl/manager";
import { handoffFor } from "@/server/webdl/handoff";

const extra = z.object({
  selectedFiles: z.array(z.number().int().min(0)).max(10000).optional(),
  tmdbId: z.number().int().positive().optional(),
  mediaType: z.enum(["movie", "tv"]).optional(),
  season: z.number().int().min(0).max(200).optional(),
});

/**
 * Torrent and host rows in one list. Host rows carry `host: true` and the speed the manager measured (the torrent client
 * knows nothing about them).
 */
export const GET = route("admin", async () => {
  const rows = await withArt(await getTorrentManager().list());
  const speeds = hostDownloadSpeeds();
  return {
    downloads: rows.map((d) =>
      isHostDownload(d.infoHash)
        ? { ...d, host: true, downloadSpeed: speeds[d.id] ?? 0, uploadSpeed: 0, peers: 0, ratio: 0, eta: null, handoff: handoffFor(d.id) }
        : d,
    ),
  };
});

/** Add a download from a magnet link, an uploaded .torrent (multipart) or a torrent-search result. Admin initiated only. */
export const POST = route("admin", async ({ req, auth }) => {
  const { source, fields } = await readTorrentSource(req);
  const d = parse(extra, fields);
  try {
    const view = await getTorrentManager().add({ ...source, ...d, createdBy: auth.user.id });
    return json({ download: view }, { status: 201 });
  } catch (e) {
    mapTorrentError(e);
  }
});
