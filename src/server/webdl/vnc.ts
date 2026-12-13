import "server-only";

/**
 * The screen sharing of the headed browser, as the admin settings page shows it.
 *
 * The entrypoint starts x11vnc and noVNC only when `WEB_DL_HEADLESS=false` and `WEB_DL_VNC_PASSWORD` is set, so this reads
 * the same two variables: a line that promised a screen nobody started would send the owner to a dead port. The address is
 * built by the page, from the host it is already opened on, because only the browser knows that host.
 */
export interface VncView {
  running: boolean;
  port: number;
  /** The X display that is shared, e.g. `:99`. */
  display: string | null;
  /** One plain line: why it is off. Empty when the screen sharing is on. */
  note: string;
}

/** The port the compose file publishes and noVNC is served on, unless WEB_DL_VNC_PORT says otherwise. */
export const VNC_DEFAULT_PORT = 6080;

export function vncView(env: Record<string, string | undefined> = process.env): VncView {
  const headed = (env.WEB_DL_HEADLESS ?? "").trim().toLowerCase() === "false";
  const password = (env.WEB_DL_VNC_PASSWORD ?? "").trim();
  const display = (env.DISPLAY ?? "").trim() || null;
  const raw = Number((env.WEB_DL_VNC_PORT ?? "").trim());
  const port = Number.isFinite(raw) && raw >= 1024 && raw <= 65535 ? Math.floor(raw) : VNC_DEFAULT_PORT;
  if (!headed) {
    return { running: false, port, display, note: "Screen sharing needs WEB_DL_HEADLESS=false." };
  }
  if (!password) {
    return {
      running: false,
      port,
      display,
      note: "Screen sharing is off: set WEB_DL_VNC_PASSWORD to start it. There is no default password.",
    };
  }
  if (!display) {
    return {
      running: false,
      port,
      display,
      note: "Screen sharing is off: the container has no display yet, so Xvfb did not start.",
    };
  }
  return { running: true, port, display, note: "" };
}
