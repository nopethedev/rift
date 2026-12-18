import { route, HttpError } from "@/server/api";
import { getSettings } from "@/server/settings";
import { requireOnDemand } from "@/server/ondemand";
import { getWebStream, isWebStreamOwner } from "@/server/webstream";
import type { PlayerInfo } from "@/lib/types";

/**
 * Player bootstrap for a web host stream. The host gives no codec table here, so the player plays it directly and the
 * <video> element reports the duration; a server transcode is not offered for this path.
 */
export const GET = route<{ id: string }>("profile", async ({ params, auth }) => {
  await requireOnDemand(auth);
  if (auth.user.role !== "ADMIN" && !isWebStreamOwner(params.id, auth.user.id)) throw new HttpError(404, "Stream not found");
  const v = getWebStream(params.id);
  if (v.status !== "ready") throw new HttpError(409, v.error ?? "Stream is not ready yet");
  const settings = await getSettings();
  const m = v.meta;
  const hls = !!v.contentType?.includes("mpegurl");
  const info: PlayerInfo = {
    fileId: params.id,
    title: m?.title ?? v.name,
    subtitle: m?.subtitle ?? "Streaming from the web host · nothing is saved",
    durationSec: v.durationSec || 0,
    container: hls ? "hls" : v.contentType?.includes("webm") ? "webm" : "mp4",
    hls,
    video: null,
    audio: [],
    subtitles: [],
    resumeSec: 0,
    next: null,
    ladder: [],
    enforceMediabunnyAudio: settings.enforceMediabunnyAudio,
    backPath: m?.backPath ?? (auth.user.role === "ADMIN" ? "/admin/streams" : "/"),
  };
  return info;
});
