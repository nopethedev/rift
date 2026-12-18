// HTTP routes under /compress (called from worker/server.ts after bearer auth).
import type http from "node:http";
import path from "node:path";
import { z } from "zod";
import { HttpError } from "../sessions";
import type { CompressJobs } from "./jobs";

export interface CompressService {
  jobs: CompressJobs;
  stop(): Promise<void>;
}
export interface RouteHelpers {
  readJson(req: http.IncomingMessage): Promise<unknown>;
  sendJson(res: http.ServerResponse, status: number, body: unknown): void;
}

const ID = /^[A-Za-z0-9_-]{1,80}$/;
const absolutePath = z
  .string()
  .min(1)
  .max(4000)
  .refine((p) => path.isAbsolute(p) && !p.includes("\0"), "path must be absolute");

const startSchema = z.object({
  jobId: z.string().regex(ID),
  downloadId: z.string().min(1).max(120).optional(),
  inputPath: absolutePath,
  outputPath: absolutePath.optional(),
  preset: z.enum(["480p", "720p", "1080p"]),
  replace: z.boolean().default(false),
});

export async function handleCompress(svc: CompressService, req: http.IncomingMessage, res: http.ServerResponse, parts: string[], h: RouteHelpers): Promise<void> {
  const method = req.method ?? "GET";
  const sub = parts[1];
  try {
    if (method === "POST" && sub === "start" && parts.length === 2) {
      const b = startSchema.parse(await h.readJson(req));
      if (!b.replace && !b.outputPath) throw new HttpError(400, "outputPath is required when replace is false");
      if (svc.jobs.load().queued >= 20) throw new HttpError(429, "Too many compression jobs are waiting. Try again later.");
      return h.sendJson(res, 200, await svc.jobs.start(b));
    }
    if (method === "GET" && sub === "jobs" && parts.length === 2) {
      return h.sendJson(res, 200, svc.jobs.list());
    }
    if (sub === "jobs" && parts[2] && ID.test(parts[2])) {
      const id = parts[2];
      if (method === "GET" && parts.length === 3) {
        const st = svc.jobs.get(id);
        if (!st) throw new HttpError(404, "unknown job");
        return h.sendJson(res, 200, st);
      }
      if (method === "DELETE" && parts.length === 3) {
        return h.sendJson(res, 200, { cancelled: svc.jobs.cancel(id) });
      }
    }
  } catch (e) {
    if (e instanceof HttpError) throw e;
    if (e instanceof z.ZodError) throw new HttpError(400, e.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    throw new HttpError(500, (e as Error).message);
  }
  throw new HttpError(404, "not found");
}
