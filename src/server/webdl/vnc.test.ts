import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { vncView, VNC_DEFAULT_PORT } from "./vnc";

const read = (file: string) => readFile(path.join(process.cwd(), file), "utf8");

describe("the screen sharing the owner can click through", () => {
  it("is off unless the browser is headed, a password is set and a display exists", () => {
    expect(vncView({}).running).toBe(false);
    expect(vncView({ WEB_DL_HEADLESS: "false" }).running).toBe(false);
    expect(vncView({ WEB_DL_HEADLESS: "false", WEB_DL_VNC_PASSWORD: "pw" }).running).toBe(false);
    expect(
      vncView({ WEB_DL_HEADLESS: "false", WEB_DL_VNC_PASSWORD: "pw", DISPLAY: ":99" }).running,
    ).toBe(true);
    // A headless run never shares a screen, even with a password set.
    expect(vncView({ WEB_DL_HEADLESS: "true", WEB_DL_VNC_PASSWORD: "pw", DISPLAY: ":99" }).running).toBe(false);
  });

  it("says in words why it is off, so the page never promises a dead port", () => {
    expect(vncView({ WEB_DL_HEADLESS: "false", DISPLAY: ":99" }).note).toContain("WEB_DL_VNC_PASSWORD");
    expect(vncView({ WEB_DL_HEADLESS: "true", WEB_DL_VNC_PASSWORD: "pw" }).note).toContain("WEB_DL_HEADLESS=false");
    expect(vncView({ WEB_DL_HEADLESS: "false", WEB_DL_VNC_PASSWORD: "pw" }).note).toContain("no display");
  });

  it("uses port 6080 unless WEB_DL_VNC_PORT names a real port", () => {
    expect(vncView({}).port).toBe(VNC_DEFAULT_PORT);
    expect(VNC_DEFAULT_PORT).toBe(6080);
    expect(vncView({ WEB_DL_VNC_PORT: "6090" }).port).toBe(6090);
    expect(vncView({ WEB_DL_VNC_PORT: "80" }).port).toBe(VNC_DEFAULT_PORT);
    expect(vncView({ WEB_DL_VNC_PORT: "not a port" }).port).toBe(VNC_DEFAULT_PORT);
  });
});

describe("the image carries the screen sharing", () => {
  it("installs x11vnc and noVNC in the thin image, not the base", async () => {
    const dockerfile = await read("docker/webdl/Dockerfile");
    expect(dockerfile).toContain("x11vnc novnc websockify");
    expect(dockerfile).toContain("EXPOSE 3000 4100 6080");
    expect(dockerfile).toContain("WEB_DL_VNC_PORT=6080");
    // The base tag is the contract: a patch must not move it.
    expect(dockerfile).toContain("FROM ghcr.io/nopethedev/rift-webdl-base:${BASE_VERSION}");
    const base = await read("docker/webdl/base.Dockerfile");
    expect(base).not.toContain("x11vnc");
    expect(base).not.toContain("websockify");
  });

  it("starts it only in headed mode, and only with a password from the environment", async () => {
    const entry = await read("docker/webdl/entrypoint.sh");
    // Headless leaves before any display work: no Xvfb, so no VNC either.
    expect(entry.indexOf('exec "$@"')).toBeLessThan(entry.indexOf("screen sharing"));
    expect(entry).toContain('vnc_password="${WEB_DL_VNC_PASSWORD:-}"');
    expect(entry).toContain('vnc_port="${WEB_DL_VNC_PORT:-6080}"');
    // There is no default password and no server without one.
    expect(entry).not.toMatch(/VNC_PASSWORD:-[^}]+/);
    expect(entry).toContain('if [ -n "$vnc_password" ]');
    expect(entry).toContain('echo "screen sharing: off (WEB_DL_VNC_PASSWORD is not set)"');
    // The raw server stays on the loopback and the browser port is served with noVNC.
    expect(entry).toContain("-localhost");
    expect(entry).toContain("websockify --web /usr/share/novnc");
    // A stop signal must take it down with the app.
    expect(entry).toContain("stop_vnc\n  stop_xvfb");
  });

  it("publishes the port in the compose file", async () => {
    const compose = await read("docker-compose.yml");
    expect(compose).toContain('"${WEB_DL_VNC_PORT:-6080}:6080"');
    expect(compose).toContain("WEB_DL_VNC_PASSWORD");
  });
});

describe("a click on the shared screen is kept as the spot", () => {
  it("reads the real press the page saw and names it in the row", async () => {
    const py = await read("scripts/camoufox/capture.py");
    expect(py).toContain("async def human_press() -> tuple[str, dict | None]");
    expect(py).toContain("a trusted press reached the challenge frame");
    expect(py).toContain("no trusted press reached the challenge frame");
    // The listener goes in when the live session starts, so a VNC click is recorded.
    expect(py).toContain("placed_events = await install_press_events(page)");
    // The wait ends when the page clears without a frame click.
    expect(py).toContain('return "vnc"');
    expect(py).toContain("a real click on the shared screen cleared the challenge");
    // The spot is sent to the Node side as page fractions.
    expect(py).toContain('"source": "vnc"');
    expect(py).toContain('"point": human_point');
    expect(py).toContain("that spot is kept for this host");
  });

  it("saves the spot like a frame click, and forwards it with its source", async () => {
    const ts = await read("src/server/webdl/calibrate.ts");
    expect(ts).toContain('e.phase === "clicked" && e.source === "vnc" && e.point');
    expect(ts).toContain("next.point = e.point");
    const engine = await read("src/server/webdl/engine.ts");
    expect(engine).toContain('source: ev.source === "vnc" ? "vnc" : undefined');
    expect(engine).toContain("point,");
  });

  it("shows the address and the line that a click there is real", async () => {
    const page = await read("src/app/admin/settings/page.tsx");
    expect(page).toContain("vncUrl(data.vnc.port)");
    expect(page).toContain("/vnc.html?autoconnect=1&resize=scale");
    expect(page).toContain("A click there is a real click in the");
    const route = await read("src/app/api/admin/settings/route.ts");
    expect(route).toContain("vnc: vncView()");
  });
});
