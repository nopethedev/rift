import { z } from "zod";
import { route, body, HttpError } from "@/server/api";
import { db } from "@/server/db";
import { getTorrentManager } from "@/server/torrents/manager";
import { mapTorrentError } from "@/server/admin-torrents";
import { cancelHostDownload, isHostDownload, isHostJobRunning, pauseHostDownload, resumeHostDownload } from "@/server/webdl/manager";
import { mapWebdlError } from "@/server/webdl/admin";

type P = { id: string };

async function isHostRow(id: string): Promise<boolean> {
  const row = await db.download.findUnique({ where: { id }, select: { infoHash: true } });
  return isHostDownload(row?.infoHash);
}

export const PATCH = route<P>("admin", async ({ req, params }) => {
  const d = await body(req, z.object({ action: z.enum(["pause", "resume", "import", "files"]), selectedFiles: z.array(z.number().int().min(0)).max(10000).optional() }));
  const m = getTorrentManager();
  // Host downloads (video hosts: FFmpeg + the direct link) are not torrents; their actions live in webdl/manager.
  if (await isHostRow(params.id)) {
    try {
      if (d.action === "pause") {
        await pauseHostDownload(params.id);
        return { download: await m.get(params.id) };
      }
      if (d.action === "resume") {
        await resumeHostDownload(params.id);
        return { download: await m.get(params.id) };
      }
      if (d.action === "import") return { download: await m.importNow(params.id) };
      throw new HttpError(400, "Host downloads have a single file: there is nothing to select");
    } catch (e) {
      mapWebdlError(e);
    }
  }
  try {
    switch (d.action) {
      case "pause": return { download: await m.pause(params.id) };
      case "resume": return { download: await m.resume(params.id) };
      case "import": return { download: await m.importNow(params.id) };
      case "files":
        if (!d.selectedFiles?.length) throw new HttpError(400, "Select at least one file");
        return { download: await m.setSelectedFiles(params.id, d.selectedFiles) };
    }
  } catch (e) {
    mapTorrentError(e);
  }
});

export const DELETE = route<P>("admin", async ({ req, params }) => {
  const deleteFiles = req.nextUrl.searchParams.get("deleteFiles") === "1";
  if (await isHostRow(params.id)) {
    // Cancels the FFmpeg process when it is running, then removes the row (and the file, if asked).
    await cancelHostDownload(params.id, { deleteFiles });
    return { ok: true };
  }
  try {
    await getTorrentManager().remove(params.id, { deleteFiles });
    return { ok: true };
  } catch (e) {
    mapTorrentError(e);
  }
});
