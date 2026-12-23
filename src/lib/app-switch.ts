/** The two apps inside Rift. "stream" is shown to people as Watch. */
export type AppId = "stream" | "music";

export const APP_HOME: Record<AppId, string> = { stream: "/", music: "/music" };

/** Client side: remember the app for this browser session, and as "last used" for a year. */
export function rememberApp(id: AppId) {
  document.cookie = `rift_app=${id}; path=/; SameSite=Lax`; // session cookie: asked again next time the browser is opened
  document.cookie = `rift_app_last=${id}; path=/; SameSite=Lax; Max-Age=31536000`;
}
