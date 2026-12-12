import { route } from "@/server/api";
import { selfCheckViewWithEnv, startSelfCheck, stopSelfCheck } from "@/server/webdl/selfcheck";

/**
 * The self check of /admin/test: the button starts it, the page polls it.
 * GET is safe to poll; POST starts one run (409 while one is running); DELETE stops it.
 */
export const GET = route("admin", async () => ({ selfCheck: await selfCheckViewWithEnv() }));

export const POST = route("admin", async () => ({ selfCheck: startSelfCheck() }));

export const DELETE = route("admin", async ({ req }) =>
  ({ selfCheck: stopSelfCheck(req.nextUrl.searchParams.get("reason") ?? "stopped by the admin") }),
);
