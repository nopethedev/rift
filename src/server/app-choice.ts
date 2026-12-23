import "server-only";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import type { AppId } from "@/lib/app-switch";
import { isTvUserAgent } from "@/lib/trailer-policy";

export type { AppId };
export const APP_COOKIE = "rift_app"; // session cookie: which app was picked since the browser was opened
export const LAST_APP_COOKIE = "rift_app_last"; // remembered for a year, only to highlight "last used"

const valid = (v: string | undefined): v is AppId => v === "stream" || v === "music";

/** TVs (by user agent, or TV mode switched on in this browser) go straight to Watch. */
async function onTv() {
  return (await cookies()).get("rift_tv")?.value === "1" || isTvUserAgent((await headers()).get("user-agent") ?? undefined);
}

/**
 * The app picker ("Watch" or "Music") is shown once per browser session, right after the site is opened and signed in.
 * Not on TVs: there Watch is the default, and Music is one press away in the top bar.
 */
export async function requireAppChoice(): Promise<AppId> {
  const v = (await cookies()).get(APP_COOKIE)?.value;
  if (valid(v)) return v;
  if (await onTv()) return "stream";
  redirect("/apps");
}
export async function lastApp(): Promise<AppId | null> {
  const v = (await cookies()).get(LAST_APP_COOKIE)?.value;
  return valid(v) ? v : null;
}
