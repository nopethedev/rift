import { z } from "zod";
import { route, body, HttpError } from "@/server/api";
import { requireOnDemand, requireStreamAccess } from "@/server/ondemand";
import { destroyWebStream, isWebStreamOwner, touchWebStream } from "@/server/webstream";

type P = { id: string };

/** Status; also counts as a heartbeat. */
export const GET = route<P>("profile", async ({ params, auth }) => {
  await requireOnDemand(auth);
  if (auth.user.role !== "ADMIN" && !isWebStreamOwner(params.id, auth.user.id)) throw new HttpError(404, "Stream not found");
  return { stream: touchWebStream(params.id) };
});

export const POST = route<P>("profile", async ({ req, params, auth }) => {
  await requireOnDemand(auth);
  if (auth.user.role !== "ADMIN" && !isWebStreamOwner(params.id, auth.user.id)) throw new HttpError(404, "Stream not found");
  await body(req, z.object({ action: z.literal("heartbeat") }));
  return { stream: touchWebStream(params.id) };
});

/** Stop now; nothing was written to disk, so there is nothing to delete. */
export const DELETE = route<P>("profile", async ({ params, auth }) => {
  requireStreamAccess(auth, params.id);
  destroyWebStream(params.id);
  return { ok: true };
});

