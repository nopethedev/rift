import { z } from "zod";
import { route, body } from "@/server/api";
import { cancelCompressForDownload, startCompressForDownload } from "@/server/compress";

type P = { id: string };

const startSchema = z.object({
  preset: z.enum(["480p", "720p", "1080p"]).default("720p"),
  replace: z.boolean().default(false),
});

export const POST = route<P>("admin", async ({ req, params }) => {
  const d = await body(req, startSchema);
  return { job: await startCompressForDownload(params.id, d.preset, d.replace) };
});

export const DELETE = route<P>("admin", async ({ params }) => cancelCompressForDownload(params.id));
