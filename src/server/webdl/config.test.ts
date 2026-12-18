/**
 * The downloader settings the owner edits on the admin page: the database value wins over the env var, the env var wins
 * over the built-in default, an empty value means "not set", secrets never leave the server, and a saved value applies
 * without a restart. No database here: the resolver is pure, and the snapshot is set directly.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { Settings } from "@/server/settings";
import {
  nopechaKeyOrigin,
  maskProxy,
  maskSecret,
  resetWebdlConfig,
  resolveOne,
  resolveWebdlConfig,
  webdlConfig,
  webdlEffective,
  webdlRaw,
  webdlSidecarEnv,
  applyWebdlSettings,
  loadWebdlConfig,
  WEBDL_DEFAULTS,
} from "./config";

const KEY = "sk_live_secret_value_1234";

afterEach(() => resetWebdlConfig());

describe("which value is in force", () => {
  it("takes the database value over the environment value", () => {
    const r = resolveOne("handoffSeconds", { handoffSeconds: "240" }, { WEB_DL_HANDOFF_SECONDS: "90" });
    expect(r).toEqual({ raw: "240", source: "database" });
  });

  it("takes the environment value over the built-in default", () => {
    const r = resolveOne("handoffSeconds", {}, { WEB_DL_HANDOFF_SECONDS: "90" });
    expect(r).toEqual({ raw: "90", source: "environment" });
  });

  it("falls back to the built-in default, and an empty value means not set", () => {
    expect(resolveOne("handoffSeconds", {}, {})).toEqual({ raw: WEBDL_DEFAULTS.handoffSeconds, source: "default" });
    expect(resolveOne("handoffSeconds", { handoffSeconds: "" }, { WEB_DL_HANDOFF_SECONDS: "90" }).source).toBe("environment");
    expect(resolveOne("handoffSeconds", { handoffSeconds: "   " }, { WEB_DL_HANDOFF_SECONDS: "   " }).source).toBe("default");
  });

  it("reads every setting into the shape the code uses, and keeps the clamps", () => {
    const cfg = resolveWebdlConfig({
      db: {
        handoffSeconds: "5",
        browserConcurrency: "9",
        sourceChallengeMs: "1",
        sourceTtlMs: "10",
        headless: "false",
        proxy: "http://user:pass@127.0.0.1:8888",
      },
      env: {},
    });
    expect(cfg.handoffSeconds).toBe(30);
    expect(cfg.browserConcurrency).toBe(4);
    expect(cfg.sourceChallengeMs).toBe(5_000);
    expect(cfg.sourceTtlMs).toBe(60_000);
    expect(cfg.headless).toBe(false);
    expect(cfg.proxy).toBe("http://user:pass@127.0.0.1:8888");
    expect(cfg.sources.handoffSeconds).toBe("database");
    expect(cfg.sources.nopechaKey).toBe("default");
  });

  it("defaults the source priority to vidrift, then primesrc, and lets the database or environment change it", () => {
    expect(resolveWebdlConfig({ db: {}, env: {} }).sourcePriority).toBe("vidrift,primesrc");
    expect(resolveWebdlConfig({ db: { sourcePriority: "primesrc,vidrift" }, env: {} }).sourcePriority).toBe("primesrc,vidrift");
    expect(resolveWebdlConfig({ db: {}, env: { WEB_DL_SOURCE_PRIORITY: "primesrc,vidrift" } }).sourcePriority).toBe("primesrc,vidrift");
    expect(resolveWebdlConfig({ db: {}, env: {} }).sources.sourcePriority).toBe("default");
  });

  it("opens a window only for the exact value false", () => {
    expect(resolveWebdlConfig({ db: { headless: "true" }, env: {} }).headless).toBe(true);
    expect(resolveWebdlConfig({ db: { headless: "FALSE" }, env: {} }).headless).toBe(false);
    expect(resolveWebdlConfig({ db: {}, env: { WEB_DL_HEADLESS: "false" } }).headless).toBe(false);
    expect(resolveWebdlConfig({ db: {}, env: {} }).headless).toBe(true);
  });
});

describe("secrets", () => {
  it("masks a proxy password and nothing else", () => {
    expect(maskProxy("http://user:pass@host:8080")).toBe("http://user:••••@host:8080");
    expect(maskProxy("socks5://user:p@ss@host:1080")).toBe("socks5://user:••••@host:1080");
    expect(maskProxy("http://host:8080")).toBe("http://host:8080");
    expect(maskProxy("")).toBe("");
  });

  it("shows only the last four characters of a key", () => {
    expect(maskSecret(KEY)).toBe("••••1234");
    expect(maskSecret("abc")).toBe("••••");
    expect(maskSecret("")).toBe("");
  });

  it("never puts the key in the admin payload", () => {
    applyWebdlSettings({ nopechaKey: KEY, webdlProxy: "http://user:pass@host:8080" } as Partial<Settings>);
    const rows = webdlEffective();
    const key = rows.find((r) => r.key === "nopechaKey")!;
    const proxy = rows.find((r) => r.key === "proxy")!;
    expect(key.value).toBe("••••1234");
    expect(key.source).toBe("database");
    expect(proxy.value).toBe("http://user:••••@host:8080");
    const payload = JSON.stringify(rows);
    expect(payload).not.toContain("sk_live_secret");
    // The stored proxy password is not in the payload anywhere (the hint's example "user:pass@host:port" is not it).
    expect(payload).not.toContain("user:pass@host:8080");
  });

  it("says where the key came from, never the key", () => {
    applyWebdlSettings({ nopechaKey: KEY } as Partial<Settings>);
    expect(nopechaKeyOrigin()).toBe("nopecha: key set from the database");
    expect(nopechaKeyOrigin()).not.toContain("sk_live");
    resetWebdlConfig();
    const before = process.env.NOPECHA_KEY;
    try {
      delete process.env.NOPECHA_KEY;
      expect(nopechaKeyOrigin()).toBe("nopecha: no key set");
    } finally {
      if (before !== undefined) process.env.NOPECHA_KEY = before;
    }
  });
});

describe("the sidecar environment", () => {
  it("carries the saved key and folder into the browser process", () => {
    applyWebdlSettings({ nopechaKey: KEY, nopechaExtPath: "/opt/addons/here" } as Partial<Settings>);
    const env = webdlSidecarEnv({ PATH: "/usr/bin" } as unknown as NodeJS.ProcessEnv, webdlConfig());
    expect(env.NOPECHA_KEY).toBe(KEY);
    expect(env.NOPECHA_EXT_PATH).toBe("/opt/addons/here");
    expect(env.PATH).toBe("/usr/bin");
  });

  it("leaves the key out when the owner cleared it", () => {
    const env = webdlSidecarEnv({ NOPECHA_KEY: KEY } as unknown as NodeJS.ProcessEnv, resolveWebdlConfig({ db: {}, env: {} }));
    expect(env.NOPECHA_KEY).toBeUndefined();
  });
});

describe("a saved value applies to the next row", () => {
  it("recomputes on every read, so a change needs no restart", () => {
    applyWebdlSettings({ webdlHandoffSeconds: "300", webdlBrowserConcurrency: "3" } as Partial<Settings>);
    expect(webdlConfig().handoffSeconds).toBe(300);
    expect(webdlConfig().browserConcurrency).toBe(3);
    expect(webdlEffective()[2].source).toBe("database");
    applyWebdlSettings({} as Partial<Settings>);
    expect(webdlConfig().browserConcurrency).toBe(1);
    expect(webdlRaw("browserConcurrency")).toBe("1");
  });

  it("reads without a database in a unit test", async () => {
    await loadWebdlConfig();
    expect(webdlConfig().headless).toBe(resolveWebdlConfig({ db: {}, env: process.env }).headless);
  });
});
