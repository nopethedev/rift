/**
 * Source priority: the default order is VidRift then PrimeSrc, the admin setting changes it, and the first working
 * source wins while a failing source falls through to the next one.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyWebdlSettings, resetWebdlConfig } from "../config";
import { fromIdForAdmin } from "../manager";
import {
  DEFAULT_SOURCE_PRIORITY,
  defaultSource,
  firstWorking,
  orderedSources,
  parseSourcePriority,
  sourcePriority,
} from "./index";
import type { SourceProvider } from "./types";

afterEach(() => resetWebdlConfig());

const fake = (id: string): SourceProvider => ({ id, label: id, baseUrl: () => "", lookup: async () => [], link: async () => ({ link: "", host: "" }) });

describe("source priority setting", () => {
  it("defaults to vidrift first, then primesrc", () => {
    expect([...DEFAULT_SOURCE_PRIORITY]).toEqual(["vidrift", "primesrc"]);
    expect(parseSourcePriority(undefined)).toEqual(["vidrift", "primesrc"]);
    expect(sourcePriority()).toEqual(["vidrift", "primesrc"]);
    expect(orderedSources().map((p) => p.id)).toEqual(["vidrift", "primesrc"]);
    expect(defaultSource().id).toBe("vidrift");
  });

  it("fromIdForAdmin uses the default priority and returns VidRift first", async () => {
    const result = await fromIdForAdmin({ type: "movie", tmdbId: 438631 });
    expect(result.source).toBe("vidrift");
    expect(result.servers[0]).toMatchObject({ name: "VidRift", adapter: "vidrift", supported: true });
  });

  it("keeps the order the owner saves and appends any source left out", () => {
    expect(parseSourcePriority("primesrc, vidrift")).toEqual(["primesrc", "vidrift"]);
    expect(parseSourcePriority("primesrc")).toEqual(["primesrc", "vidrift"]);
    expect(parseSourcePriority("vidrift,vidrift,unknown")).toEqual(["vidrift", "primesrc"]);
    applyWebdlSettings({ webdlSourcePriority: "primesrc,vidrift" });
    expect(orderedSources().map((p) => p.id)).toEqual(["primesrc", "vidrift"]);
    expect(defaultSource().id).toBe("primesrc");
  });
});

describe("first working source", () => {
  it("uses the first source when it works and never calls the next one", async () => {
    const first = fake("vidrift");
    const second = fake("primesrc");
    const attempt = vi.fn(async (p: SourceProvider) => `from-${p.id}`);
    const hit = await firstWorking([first, second], attempt, () => true);
    expect(hit?.provider.id).toBe("vidrift");
    expect(hit?.result).toBe("from-vidrift");
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("falls back to the next source when the first one fails", async () => {
    const first = fake("vidrift");
    const second = fake("primesrc");
    const onFail = vi.fn();
    const hit = await firstWorking(
      [first, second],
      async (p) => {
        if (p.id === "vidrift") throw new Error("vidrift failed");
        return "from-primesrc";
      },
      () => true,
      onFail,
    );
    expect(hit?.provider.id).toBe("primesrc");
    expect(hit?.result).toBe("from-primesrc");
    expect(onFail).toHaveBeenCalledTimes(1);
    expect(onFail.mock.calls[0][0].id).toBe("vidrift");
  });

  it("also falls back when the first source answers with nothing usable", async () => {
    const first = fake("vidrift");
    const second = fake("primesrc");
    const hit = await firstWorking(
      [first, second],
      async (p) => (p.id === "vidrift" ? [] : ["server"]),
      (r) => r.length > 0,
    );
    expect(hit?.provider.id).toBe("primesrc");
  });

  it("throws the last error when every source fails", async () => {
    const first = fake("vidrift");
    const second = fake("primesrc");
    await expect(
      firstWorking(
        [first, second],
        async (p) => {
          throw new Error(`${p.id} failed`);
        },
        () => true,
      ),
    ).rejects.toThrow("primesrc failed");
  });
});
