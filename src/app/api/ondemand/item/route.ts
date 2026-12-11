import { existsSync } from "node:fs";
import { z } from "zod";
import { route, body, HttpError } from "@/server/api";
import { requireOnDemand } from "@/server/ondemand";
import { mapTorrentError } from "@/server/admin-torrents";
import { getSettings } from "@/server/settings";
import { isStreamSource, startOnDemand, type StreamSource } from "@/server/ondemand-source";
import { webPageForFile } from "@/server/ondemand-db";
import { startWebStream } from "@/server/webstream";
import { db } from "@/server/db";

/**
 * The same source choice for one library item: its own file on disk wins, otherwise the stored web host page for that file,
 * otherwise (for `torrent` and `both`) the torrent path, which a plain library item does not have.
 */
export const POST = route("profile", async ({ req, auth }) => {
  await requireOnDemand(auth);
  const d = await body(req, z.object({ mediaFileId: z.string().min(1) }));
  const settings = await getSettings();
  const source: StreamSource = isStreamSource(settings.streamSource) ? settings.streamSource : "both";
  try {
    return await startOnDemand({
      source,
      deps: {
        localFile: async () => {
          const f = await db.mediaFile.findUnique({ where: { id: d.mediaFileId }, select: { path: true, status: true } });
          return f?.path && f.status !== "missing" && existsSync(f.path) ? { fileId: d.mediaFileId } : null;
        },
        webPage: () => webPageForFile(d.mediaFileId),
        startTorrent: async () => {
          throw new Error("This item has no torrent source; it is a file in the library.");
        },
        startWeb: async (pageUrl) => ({ id: startWebStream({ pageUrl, ownerId: auth.user.id }).id }),
        log: (line) => console.log(line),
      },
    });
  } catch (e) {
    if ((e as { code?: string }).code === "no-web-source") throw new HttpError(404, (e as Error).message);
    mapTorrentError(e);
  }
}, { rate: { key: "ondemand-item", max: 20, windowMs: 60_000 } });
