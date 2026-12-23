import { readFile } from "node:fs/promises";
import path from "node:path";
import type { NextRequest } from "next/server";
import { db } from "@/server/db";
import { HttpError } from "@/server/api";
import { serveFile } from "@/server/music/serve";
import { validLink } from "@/server/solo/links";

export const dynamic = "force-dynamic";
export const maxDuration = 3600;

const VIDEO: Record<string, string> = { ".mp4": "video/mp4", ".m4v": "video/mp4", ".webm": "video/webm", ".mkv": "video/x-matroska", ".mov": "video/quicktime", ".ts": "video/mp2t", ".avi": "video/x-msvideo", ".ogv": "video/ogg" };
const no = (status: number, text: string) => new Response(text, { status });

/** A library file behind a signed link (see server/solo/links.ts): the signature is the sign-in. */
async function serve(req: NextRequest, ctx: { params: Promise<{ kind: string; id: string }> }) {
  const { kind, id } = await ctx.params;
  const userId = validLink(kind, id, req.nextUrl.searchParams);
  if (!userId) return no(401, "This link has expired");
  if (!(await db.user.findFirst({ where: { id: userId, disabled: false }, select: { id: true } }))) return no(401, "Account disabled");
  try {
    if (kind === "sub") {
      const sub = await db.subtitle.findUnique({ where: { id } });
      return sub ? new Response(await readFile(sub.path), { headers: { "content-type": "text/vtt; charset=utf-8", "cache-control": "private, max-age=3600" } }) : no(404, "Not found");
    }
    const file = kind === "video" ? await db.mediaFile.findUnique({ where: { id }, select: { path: true, status: true } }) : kind === "audio" ? await db.musicTrack.findUnique({ where: { id }, select: { path: true, status: true } }) : null;
    if (!file || file.status === "missing") return no(404, "Not found");
    const res = await serveFile(req, file.path);
    const type = kind === "video" ? VIDEO[path.extname(file.path).toLowerCase()] : undefined;
    if (!type) return res;
    const headers = new Headers(res.headers);
    headers.set("content-type", type);
    return new Response(res.body, { status: res.status, headers });
  } catch (e) {
    if (e instanceof HttpError) return no(e.status, e.message);
    console.error(`[solo] ${kind} ${id}:`, e);
    return no(404, "File missing on disk");
  }
}

export const GET = serve;
export const HEAD = serve;
