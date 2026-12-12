import { z } from "zod";
import { body, route } from "@/server/api";
import { clickHandoff, handoffFor } from "@/server/webdl/handoff";

/**
 * The solve-by-hand hand-off of a waiting host row.
 *
 * GET  ?id=<download id>  → the wait for that row, or null (the page polls this while a row waits).
 * POST { id, x, y, width, height } → the owner's click on the frame, sent into the live page as a fraction of it.
 */
export const GET = route("admin", async ({ req }) => ({
  handoff: handoffFor(req.nextUrl.searchParams.get("id") ?? ""),
}));

const Click = z.object({
  id: z.string().min(1).max(64),
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  width: z.number().int().min(1).max(20000),
  height: z.number().int().min(1).max(20000),
});

export const POST = route("admin", async ({ req }) => {
  const input = await body(req, Click);
  return { handoff: clickHandoff(input.id, { x: input.x, y: input.y, width: input.width, height: input.height }) };
});
