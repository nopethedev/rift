import { route } from "@/server/api";
import { requireOnDemand } from "@/server/ondemand";
import { isWebStreamOwner, touchWebStream } from "@/server/webstream";

type P = { id: string };

/**
 * The player's heartbeat (every 15 s). It keeps the session and its cache alive; without it, the idle sweep deletes the
 * cache after WEB_DL_STREAM_IDLE_MS. Any range request counts as a heartbeat too.
 */
export const POST = route<P>("profile", async ({ params, auth }) => {
  await requireOnDemand(auth);
  if (auth.user.role !== "ADMIN" && !isWebStreamOwner(params.id, auth.user.id)) {
    return new Response(JSON.stringify({ error: "Stream not found" }), { status: 404, headers: { "content-type": "application/json" } });
  }
  return { stream: touchWebStream(params.id) };
});
