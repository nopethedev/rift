import { z } from "zod";
import { parse } from "@/server/api";
import { solo } from "@/server/solo/session";
import { playSong } from "@/server/solo/watch";

const q = z.object({ title: z.string().min(1).max(600), artist: z.string().max(600).default(""), durationSec: z.coerce.number().min(0).max(36000).optional() });

export const GET = solo("profile", async ({ req, auth }) => playSong(auth.user, parse(q, Object.fromEntries(req.nextUrl.searchParams))));
