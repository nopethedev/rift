import { CompressJobs } from "./jobs";
import type { CompressService } from "./routes";

/** Environment: COMPRESS_CONCURRENCY  compression jobs at once (default 1). */
export function createCompress(): CompressService {
  const jobs = new CompressJobs({
    maxConcurrent: Math.max(1, Number(process.env.COMPRESS_CONCURRENCY) || 1),
  });
  return { jobs, stop: () => jobs.stop() };
}
