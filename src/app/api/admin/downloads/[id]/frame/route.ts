import { readFile, stat } from "node:fs/promises";
import { route } from "@/server/api";
import { getSettings } from "@/server/settings";
import { frameFileFor, frameMetaFileFor } from "@/server/webdl/manager";

type P = { id: string };

/**
 * The live frame of a host row while the browser works on it: the newest JPEG the sidecar sent, plus the URL it shows.
 *
 * GET → { frame: { data, url, at } | null }. The frame is one small file the job overwrites; when the job ends its files go,
 * so this answers null and the row stops showing a picture.
 */
export const GET = route<P>("admin", async ({ params }) => {
  const s = await getSettings();
  const file = frameFileFor(s.downloadDir, params.id);
  const read = await readFile(file).catch(() => null);
  if (!read) return { frame: null };
  const meta = await readFile(frameMetaFileFor(s.downloadDir, params.id), "utf8")
    .then((text) => JSON.parse(text) as { url?: string; at?: number })
    .catch(() => ({}) as { url?: string; at?: number });
  const at = meta.at ?? (await stat(file).catch(() => null))?.mtimeMs ?? Date.now();
  return { frame: { data: read.toString("base64"), url: meta.url ?? "", at } };
});
