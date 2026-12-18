import { describe, expect, it } from "vitest";
import { isLowPowerDevice, isTvUserAgent, shouldMountTrailer, trailerEmbedUrl, type TrailerEnv } from "./trailer-policy";

const desktop: TrailerEnv = {
  userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126 Safari/537.36",
  hardwareConcurrency: 8,
  deviceMemory: 8,
  reducedMotion: false,
  saveData: false,
  effectiveType: "4g",
};
const view = { visible: true, inView: true };

describe("trailer policy", () => {
  it("recognises TV browsers and TV boxes", () => {
    expect(isTvUserAgent("Mozilla/5.0 (Linux; Android 11; SHIELD Android TV) AppleWebKit/537.36")).toBe(true);
    expect(isTvUserAgent("Mozilla/5.0 (Linux; Android 9; AFTMM Build/PS7325) AppleWebKit/537.36")).toBe(true);
    expect(isTvUserAgent("Mozilla/5.0 (SMART-TV; Linux; Tizen 6.0) AppleWebKit/537.36")).toBe(true);
    expect(isTvUserAgent(desktop.userAgent)).toBe(false);
    expect(isTvUserAgent(undefined)).toBe(false);
  });

  it("treats TV mode, reduced motion, save data and slow links as low power", () => {
    expect(isLowPowerDevice(desktop)).toBe(false);
    expect(isLowPowerDevice({ ...desktop, tvMode: true })).toBe(true);
    expect(isLowPowerDevice({ ...desktop, userAgent: "Mozilla/5.0 (Linux; Android 11; SHIELD Android TV)" })).toBe(true);
    expect(isLowPowerDevice({ ...desktop, reducedMotion: true })).toBe(true);
    expect(isLowPowerDevice({ ...desktop, saveData: true })).toBe(true);
    expect(isLowPowerDevice({ ...desktop, effectiveType: "3g" })).toBe(true);
    expect(isLowPowerDevice({ ...desktop, effectiveType: "4g" })).toBe(false);
  });

  it("treats low memory or cores as low power without flagging a normal desktop", () => {
    expect(isLowPowerDevice({ ...desktop, deviceMemory: 2 })).toBe(true);
    expect(isLowPowerDevice({ ...desktop, hardwareConcurrency: 2 })).toBe(true);
    expect(isLowPowerDevice({ ...desktop, deviceMemory: 4, hardwareConcurrency: 4 })).toBe(true);
    expect(isLowPowerDevice({ userAgent: desktop.userAgent })).toBe(false);
    expect(isLowPowerDevice({ ...desktop, deviceMemory: 4, hardwareConcurrency: 8 })).toBe(false);
    expect(isLowPowerDevice({ ...desktop, deviceMemory: 8, hardwareConcurrency: 4 })).toBe(false);
  });

  it("only mounts ambient trailers on a visible screen and a capable device", () => {
    expect(shouldMountTrailer(desktop, view)).toBe(true);
    expect(shouldMountTrailer(desktop, { ...view, visible: false })).toBe(false);
    expect(shouldMountTrailer(desktop, { ...view, inView: false })).toBe(false);
    expect(shouldMountTrailer({ ...desktop, tvMode: true }, view)).toBe(false);
    expect(shouldMountTrailer({ ...desktop, deviceMemory: 2 }, view)).toBe(false);
  });

  it("allows an explicitly requested trailer on a low-power device, but still stops off screen", () => {
    const tv = { ...desktop, tvMode: true };
    expect(shouldMountTrailer(tv, { ...view, requested: true })).toBe(true);
    expect(shouldMountTrailer(tv, { ...view, requested: true, visible: false })).toBe(false);
    expect(shouldMountTrailer(tv, { ...view, requested: true, inView: false })).toBe(false);
  });

  it("builds a muted looping ambient preview URL with a low quality hint", () => {
    const url = new URL(trailerEmbedUrl("abc123", { ambient: true }));
    expect(url.origin + url.pathname).toBe("https://www.youtube-nocookie.com/embed/abc123");
    expect(url.searchParams.get("autoplay")).toBe("1");
    expect(url.searchParams.get("mute")).toBe("1");
    expect(url.searchParams.get("controls")).toBe("0");
    expect(url.searchParams.get("loop")).toBe("1");
    expect(url.searchParams.get("playlist")).toBe("abc123");
    expect(url.searchParams.get("playsinline")).toBe("1");
    expect(url.searchParams.get("vq")).toBe("small");
  });

  it("builds a full trailer URL and lowers the requested quality on a low-power device", () => {
    const normal = new URL(trailerEmbedUrl("abc123"));
    expect(normal.searchParams.get("autoplay")).toBe("1");
    expect(normal.searchParams.get("mute")).toBeNull();
    expect(normal.searchParams.get("controls")).toBeNull();
    expect(normal.searchParams.get("vq")).toBeNull();
    expect(normal.searchParams.get("playsinline")).toBe("1");
    const low = new URL(trailerEmbedUrl("abc123", { lowPower: true }));
    expect(low.searchParams.get("vq")).toBe("medium");
    expect(low.searchParams.get("mute")).toBeNull();
  });
});
