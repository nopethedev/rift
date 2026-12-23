import { z } from "zod";
import { body } from "@/server/api";
import { solo } from "@/server/solo/session";
import { remove, saveProgress } from "@/server/solo/watch";

const target = z.object({ tmdbId: z.number().int().positive(), kind: z.enum(["movie", "tv"]) });
const progress = target.extend({
  season: z.number().int().min(0).max(1000).nullish().transform((v) => v ?? undefined), episode: z.number().int().min(0).max(10000).nullish().transform((v) => v ?? undefined),
  title: z.string().min(1).max(300), posterUrl: z.string().max(500).nullish(), episodeName: z.string().max(300).nullish(),
  positionSec: z.number().min(0).max(1e6), durationSec: z.number().min(0).max(1e6),
});

export const PUT = solo("profile", async ({ req, profile }) => saveProgress(profile.id, await body(req, progress)));

/** "Remove from Continue Watching". */
export const DELETE = solo("profile", async ({ req, profile }) => {
  await remove(profile.id, await body(req, target));
});
