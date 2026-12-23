import { z } from "zod";
import { body, HttpError } from "@/server/api";
import { getLibrary, putLibrary } from "@/server/solo/library";
import { solo } from "@/server/solo/session";
import type { Doc } from "@/server/solo/merge";

type P = { kind: string };

const track = z.looseObject({ id: z.string().max(600), title: z.string().max(600), artist: z.string().max(600), url: z.string().max(2500), durationSec: z.number().optional(), artworkUrl: z.string().max(2500).nullish(), engine: z.string().max(40).optional() });
const playlist = z.looseObject({ id: z.string().max(100), name: z.string().max(600), tracks: z.array(track).max(5000).default([]) });
const doc = z.looseObject({ liked: z.array(track).max(20000).default([]), playlists: z.array(playlist).max(500).default([]), changes: z.record(z.string(), z.number()).default({}) });

export const GET = solo<P>("profile", async ({ params, profile }) => {
  if (params.kind !== "library") throw new HttpError(404, "Unknown document");
  const out = await getLibrary(profile.id);
  if (!out) throw new HttpError(404, "Nothing synced yet");
  return out;
});

export const PUT = solo<P>("profile", async ({ req, params, profile }) => {
  if (params.kind !== "library") throw new HttpError(404, "Unknown document");
  if (Number(req.headers.get("content-length") ?? 0) > 8_000_000) throw new HttpError(413, "The library is too large to sync");
  const d = await body(req, z.object({ baseVersion: z.number().int().min(0), data: doc }));
  return putLibrary(profile.id, d.baseVersion, d.data as unknown as Doc);
});
