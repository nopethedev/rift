/**
 * The fixture host server and its test-only adapter, without a browser: the file route, real 206 ranges, the pages, the
 * adapter pick, and the local-address guard.
 *
 * `npm test` runs this on CI: it needs nothing but 127.0.0.1 and Node itself.
 */
import crypto from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adapterIds, clearTestAdapters, findAdapter, registerTestAdapter } from "./index";
import { fixtureAdapter, FIXTURE_ID } from "./fixture";
import { assertPublicUrl } from "../resolve";
import type { CapturedRequest } from "../types";

interface FixtureHost {
  origin: string;
  port: number;
  fileBytes: number;
  sha256: string;
  pageUrl(id?: string, variant?: Record<string, string>): string;
  fileUrl(id?: string): string;
  blockedUrl(id?: string): string;
  sourceUrl(imdb?: string): string;
  requests: Array<{ method: string | undefined; path: string; at: number; range: string | null }>;
  close(): Promise<void>;
}

let host: FixtureHost;
let unregister: (() => void) | null = null;

beforeAll(async () => {
  const url = pathToFileURL(path.join(process.cwd(), "scripts", "fixtures", "host-server.mjs")).href;
  const mod = (await import(/* @vite-ignore */ url)) as { startFixtureHost(o?: { fileBytes?: number }): Promise<FixtureHost> };
  host = await mod.startFixtureHost({ fileBytes: 8 * 1024 * 1024 });
});

afterAll(async () => {
  unregister?.();
  clearTestAdapters();
  await host?.close();
});

const get = async (url: string, init?: RequestInit) => {
  const res = await fetch(url, init);
  return { res, body: Buffer.from(await res.arrayBuffer()) };
};

describe("fixture host: the file route", () => {
  it("serves the whole file with a Content-Length and the reported hash", async () => {
    const { res, body } = await get(host.fileUrl("abc"));
    expect(res.status).toBe(200);
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(Number(res.headers.get("content-length"))).toBe(host.fileBytes);
    expect(body.length).toBe(host.fileBytes);
    expect(crypto.createHash("sha256").update(body).digest("hex")).toBe(host.sha256);
    // Deterministic data, not zeros: a seek test would pass on an empty file too.
    expect(body.subarray(0, 16).equals(Buffer.alloc(16))).toBe(false);
  });

  it("answers a Range with 206 and the right bytes at an offset deep in the file", async () => {
    const offset = 5_000_000;
    const { res, body } = await get(host.fileUrl("abc"), { headers: { Range: `bytes=${offset}-${offset + 9}` } });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe(`bytes ${offset}-${offset + 9}/${host.fileBytes}`);
    expect(body.length).toBe(10);
    const whole = await get(host.fileUrl("abc"));
    expect(body.equals(whole.body.subarray(offset, offset + 10))).toBe(true);
  });

  it("answers open-ended and suffix ranges, and 416 outside the file", async () => {
    const whole = await get(host.fileUrl("abc"));
    const tail = await get(host.fileUrl("abc"), { headers: { Range: "bytes=-256" } });
    expect(tail.res.status).toBe(206);
    expect(tail.body.length).toBe(256);
    expect(tail.body.equals(whole.body.subarray(host.fileBytes - 256))).toBe(true);

    const open = await get(host.fileUrl("abc"), { headers: { Range: `bytes=${host.fileBytes - 32}-` } });
    expect(open.res.status).toBe(206);
    expect(open.body.length).toBe(32);

    const bad = await get(host.fileUrl("abc"), { headers: { Range: `bytes=${host.fileBytes + 10}-` } });
    expect(bad.res.status).toBe(416);
    expect(bad.res.headers.get("content-range")).toBe(`bytes */${host.fileBytes}`);
  });
});

describe("fixture host: the pages", () => {
  it("the auto page shows the challenge text, the Continue marker and the file path", async () => {
    const { res, body } = await get(host.pageUrl("abc"));
    const html = body.toString("utf8");
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(html).toContain("Checking your browser...");
    expect(html).toContain("Continue");
    expect(html).toContain("/file/abc");
    expect(html).toContain("Fixture abc");
  });

  it("the gate page has no Continue marker and starts nothing on its own", async () => {
    const html = (await get(host.pageUrl("abc", { gate: "1" }))).body.toString("utf8");
    expect(html).not.toContain("Continue");
    expect(html).toContain("id = 'hot'");
    expect(html).toContain("__fixtureGated");
    expect(html).toContain("/file/abc");
    // The auto page starts the video on a timer; the gate page waits for the click.
    expect((await get(host.pageUrl("abc"))).body.toString("utf8")).toContain("v.play()");
  });

  it("the blocked page never clears and never mentions the file", async () => {
    const html = (await get(host.blockedUrl("abc"))).body.toString("utf8");
    expect(html).toContain("Checking your browser...");
    expect(html).not.toContain("/file/");
    expect(html).not.toContain("__fixtureCleared");
  });

  it("the source stand-in answers one server row", async () => {
    const { res, body } = await get(host.sourceUrl("tt0241527"));
    expect(res.headers.get("content-type")).toContain("application/json");
    const json = JSON.parse(body.toString("utf8")) as { servers: Array<{ name: string }> };
    expect(json.servers).toHaveLength(1);
    expect(json.servers[0].name).toBe("Fixture");
  });
});

const request = (url: string, type = "media"): CapturedRequest => ({
  url,
  method: "GET",
  status: 206,
  resourceType: type,
  requestHeaders: {},
  at: 900,
});

describe("fixture adapter", () => {
  const ctx = (over: Partial<Parameters<typeof fixtureAdapter.pick>[0]>) => ({
    pageUrl: host.pageUrl("abc"),
    finalUrl: host.pageUrl("abc"),
    html: "",
    requests: [] as CapturedRequest[],
    userAgent: "fixture-ua",
    cookies: "",
    ...over,
  });

  it("picks the file from a captured request", () => {
    const picked = fixtureAdapter.pick(ctx({ requests: [request(host.fileUrl("abc"))] }));
    expect(picked?.url).toBe(host.fileUrl("abc"));
    expect(picked?.kind).toBe("mp4");
    expect(picked?.host).toBe(FIXTURE_ID);
    expect(picked?.headers.Referer).toBe(host.pageUrl("abc"));
    expect(picked?.notes.join(" ")).toContain("test fixture");
  });

  it("picks the file from the HTML alone", () => {
    const page = `<video controls src="${host.fileUrl("abc")}"></video>`;
    const picked = fixtureAdapter.pick(ctx({ html: page }));
    expect(picked?.url).toBe(host.fileUrl("abc"));
  });

  it("picks nothing from the blocked page", async () => {
    const html = (await get(host.blockedUrl("abc"))).body.toString("utf8");
    expect(fixtureAdapter.pick(ctx({ html }))).toBeNull();
  });

  it("only matches a local page", () => {
    expect(fixtureAdapter.matches(new URL(host.pageUrl("abc")))).toBe(true);
    expect(fixtureAdapter.matches(new URL("https://streamtape.com/v/abc"))).toBe(false);
    expect(fixtureAdapter.matches(new URL("http://127.0.0.1:1/watch/abc"))).toBe(false);
  });
});

describe("the local-address guard", () => {
  it("still refuses 127.0.0.1 by default", () => {
    expect(() => assertPublicUrl("http://127.0.0.1:1234/v/x")).toThrow(/Local and private network addresses/);
    expect(() => assertPublicUrl("http://localhost:1234/v/x")).toThrow(/Local and private network addresses/);
    expect(() => assertPublicUrl("http://192.168.1.5/v/x")).toThrow(/Local and private network addresses/);
  });

  it("accepts it only when a test asks", () => {
    expect(assertPublicUrl("http://127.0.0.1:1234/v/x", { allowLocalHosts: true }).port).toBe("1234");
    // The flag never allows another protocol.
    expect(() => assertPublicUrl("file:///etc/passwd", { allowLocalHosts: true })).toThrow(/Only http and https/);
  });
});

describe("the test-only registry", () => {
  it("is not in the production list, and a registered fixture is found", () => {
    expect(adapterIds()).not.toContain(FIXTURE_ID);
    expect(findAdapter(host.pageUrl("abc"))).toBeNull();
    unregister = registerTestAdapter(fixtureAdapter);
    expect(findAdapter(host.pageUrl("abc"))?.id).toBe(FIXTURE_ID);
    // Still not a production id.
    expect(adapterIds()).not.toContain(FIXTURE_ID);
    expect(() => registerTestAdapter(fixtureAdapter)).toThrow(/already registered/);
    unregister();
    expect(findAdapter(host.pageUrl("abc"))).toBeNull();
  });
});
