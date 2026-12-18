import type { NextRequest } from "next/server";
import { getAuth } from "@/server/auth";
import { onDemandAllowed } from "@/server/ondemand";
import { openWebHlsResource } from "@/server/webstream";

export const dynamic = "force-dynamic";
export const maxDuration = 3600;

/** One HLS playlist or segment by its local token, with the captured headers added on the way to the host. */
export const GET = async (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => {
  const auth = await getAuth();
  if (!auth) return new Response("Unauthorized", { status: 401 });
  const { id } = await ctx.params;
  if (auth.user.role !== "ADMIN" && !(await onDemandAllowed(auth))) return new Response("Forbidden", { status: 403 });
  const token = req.nextUrl.searchParams.get("u") ?? "";
  try {
    return await openWebHlsResource(id, token, req.headers.get("range"));
  } catch (e) {
    const status = (e as { status?: number }).status ?? 502;
    return new Response((e as Error).message, { status });
  }
};
