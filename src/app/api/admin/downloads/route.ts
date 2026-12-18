import { z } from "zod";
import { route, parse, json } from "@/server/api";
import { getTorrentManager } from "@/server/torrents/manager";
import { withArt } from "@/server/download-art";
import { mapTorrentError, readTorrentSource } from "@/server/admin-torrents";
import { PAGE_PREFIX, hostDownloadSpeeds, isHostDownload } from "@/server/webdl/manager";
import { handoffFor } from "@/server/webdl/handoff";
import { findAdapter } from "@/server/webdl/hosts";
import { compressJobsByDownload, finalizeCompressJob } from "@/server/compress";
import { db } from "@/server/db";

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
  // A host row's page URL is stored in its magnet (`webdl:<page>`): the row can be calibrated at any time with it.
  const hostIds = rows.filter((d) => isHostDownload(d.infoHash)).map((d) => d.id);
  const pages = hostIds.length
    ? await db.download.findMany({ where: { id: { in: hostIds } }, select: { id: true, magnet: true } })
    : [];
  const pageById = new Map(
    pages.map((p) => [p.id, p.magnet?.startsWith(PAGE_PREFIX) ? p.magnet.slice(PAGE_PREFIX.length) : null]),
  );
  const compress = await compressJobsByDownload();
  for (const job of compress.values()) {
    if (job.state === "done") void finalizeCompressJob(job).catch((e) => console.error(`[compress] finalize failed: ${e instanceof Error ? e.message : String(e)}`));
  }
  return {
    downloads: rows.map((d) => {
      const compressJob = compress.get(d.id) ?? null;
      if (!isHostDownload(d.infoHash)) return { ...d, compress: compressJob };
      const pageUrl = pageById.get(d.id) ?? null;
      return {
        ...d,
        host: true,
        pageUrl,
        hostId: pageUrl ? findAdapter(pageUrl)?.id ?? null : null,
        downloadSpeed: speeds[d.id] ?? 0,
        uploadSpeed: 0,
        peers: 0,
        ratio: 0,
        eta: null,
        handoff: handoffFor(d.id),
        compress: compressJob,
      };
    }),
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
