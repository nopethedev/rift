import { z } from "zod";
import { parse } from "@/server/api";
import { solo } from "@/server/solo/session";
import { playVideo } from "@/server/solo/watch";

const q = z.object({ kind: z.enum(["movie", "tv"]), tmdbId: z.coerce.number().int().positive(), season: z.coerce.number().int().min(0).optional(), episode: z.coerce.number().int().min(0).optional() });

export const GET = solo("profile", async ({ req, auth, profile }) => playVideo(profile.id, auth.user.id, parse(q, Object.fromEntries(req.nextUrl.searchParams))));
