import { z } from "zod";
import { body } from "@/server/api";
import { solo } from "@/server/solo/session";
import { setListed } from "@/server/solo/watch";

export const PUT = solo("profile", async ({ req, profile }) => {
  const d = await body(req, z.object({ tmdbId: z.number().int().positive(), kind: z.enum(["movie", "tv"]), title: z.string().max(300).default(""), posterUrl: z.string().max(500).nullish(), on: z.boolean() }));
  return setListed(profile.id, d, d.on);
});
