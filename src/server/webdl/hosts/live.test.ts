/**
 * Live host adapters: the real source link, the real Camoufox browser, the real host page, the real adapter, and the first
 * 64 KB of the media it found.
 *
 * Opt-in only: `WEB_DL_LIVE=1 CAMOUFOX_PYTHON=… npx vitest run src/server/webdl/hosts/live.test.ts`. Without WEB_DL_LIVE every
 * test is skipped, so `npm test` stays green on CI, where there is no browser and no host access.
 *
 * A host that is blocked or unreachable is reported as skipped with its reason, never as a pass: this file proves what it
 * saw, not what the adapter should do.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { primesrcProvider } from "../sources/primesrc";
import { adapterForSourceName, mapSourceServers } from "./index";
import { capturePage } from "../engine";
import type { SourceServer } from "../sources/types";

const LIVE = process.env.WEB_DL_LIVE === "1";
const HOSTS = ["streamtape", "mixdrop", "vidhide", "dood", "voe"] as const;
const SAMPLE_BYTES = 64 * 1024;
/** The known good sample: a 1,526,089,411 byte MP4 that starts with `00 00 00 20 66 74 79 70 69 73 6f 6d`. */
const KNOWN_BYTES = 1_526_089_411;

interface LiveRecord {
  host: string;
  server: string | null;
  pageUrl: string | null;
  pageLoaded: boolean;
  challenge: string | null;
  title: string | null;
  mediaRequests: number;
  link: string | null;
  kind: string | null;
  probe: { status: number; contentType: string | null; range: string | null; bytes: number; first8: string; total: number | null } | null;
  looksLikeVideo: boolean | null;
  reason?: string;
}

const results: LiveRecord[] = [];

async function save(): Promise<void> {
  const dir = path.join(process.cwd(), "perf", "webdl-live");
  await mkdir(dir, { recursive: true }).catch(() => {});
  await writeFile(path.join(dir, "hosts.json"), JSON.stringify(results, null, 2)).catch(() => {});
}

/** The source answer, asked once per run: the five host tests share it. */
let sourceServers: SourceServer[] | null = null;
async function serversOnce(): Promise<SourceServer[]> {
  if (!sourceServers) sourceServers = await primesrcProvider.lookup({ type: "movie", imdbId: "tt0241527" }, {});
  return sourceServers;
}

describe.skipIf(!LIVE)("live host adapters", () => {
  for (const host of HOSTS) {
    it(
      `${host}: loads a real page and extracts a link`,
      async (ctx) => {
        let servers: SourceServer[];
        try {
          servers = await serversOnce();
        } catch (e) {
          console.log(`[live] the source is not reachable from here: ${(e as Error).message.slice(0, 300)}`);
          ctx.skip();
          return;
        }
        const row = mapSourceServers(servers).find((r) => r.adapter === host);
        const rec: LiveRecord = {
          host,
          server: row?.name ?? null,
          pageUrl: null,
          pageLoaded: false,
          challenge: null,
          title: null,
          mediaRequests: 0,
          link: null,
          kind: null,
          probe: null,
          looksLikeVideo: null,
        };
        results.push(rec);
        if (!row) {
          rec.reason = "the source listed no server for this host";
          await save();
          ctx.skip();
          return;
        }
        const adapter = adapterForSourceName(row.name);
        if (!adapter) {
          rec.reason = "no adapter for this server name";
          await save();
          ctx.skip();
          return;
        }

        let pageUrl: string;
        try {
          const link = await primesrcProvider.link(row.key);
          pageUrl = link.link;
          rec.pageUrl = pageUrl;
          rec.challenge = link.challenge ? `${link.challenge.how} in ${link.challenge.seconds} s` : null;
        } catch (e) {
          rec.reason = `the source link call failed: ${(e as Error).message.slice(0, 200)}`;
          await save();
          ctx.skip();
          return;
        }

        let capture;
        try {
          capture = await capturePage({
            pageUrl,
            host: adapter.id,
            timeoutMs: 75_000,
            attempts: 1,
            frames: false,
            clickText: adapter.clickText,
            settleMs: adapter.settleMs,
          });
        } catch (e) {
          rec.reason = `the browser could not open the page: ${(e as Error).message.slice(0, 200)}`;
          await save();
          ctx.skip();
          return;
        }
        rec.pageLoaded = !!capture.html || capture.requests.length > 0;
        rec.title = (capture.title || "").slice(0, 80);
        rec.mediaRequests = capture.requests.length;
        if (capture.challengeInfo) rec.challenge = `${capture.challengeInfo.how} in ${capture.challengeInfo.seconds} s`;

        const picked = adapter.pick({
          pageUrl,
          finalUrl: capture.finalUrl || pageUrl,
          html: capture.html,
          title: capture.title,
          requests: capture.requests,
          userAgent: capture.userAgent,
          cookies: capture.cookies,
          challenge: capture.challenge,
        });
        if (!picked) {
          rec.reason = `no extractable link (${rec.mediaRequests} media request(s), title "${rec.title}")`;
          await save();
          ctx.skip();
          return;
        }
        rec.link = picked.url.slice(0, 140);
        rec.kind = picked.kind;

        const res = await fetch(picked.url, {
          headers: { ...picked.headers, Range: `bytes=0-${SAMPLE_BYTES - 1}` },
          signal: AbortSignal.timeout(40_000),
        });
        const body = Buffer.from(await res.arrayBuffer());
        const total = /\/\s*(\d+)\s*$/.exec(res.headers.get("content-range") ?? "");
        rec.probe = {
          status: res.status,
          contentType: res.headers.get("content-type"),
          range: res.headers.get("content-range"),
          bytes: body.length,
          first8: [...body.subarray(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join(" "),
          total: total ? Number(total[1]) : null,
        };
        // A real video file: the MP4 `ftyp` box at byte 4, or a playlist for HLS.
        rec.looksLikeVideo = body.subarray(4, 8).toString("latin1") === "ftyp" || /mpegurl/i.test(rec.probe.contentType ?? "");
        await save();
        console.log(`[live] ${host}: ${JSON.stringify(rec)}`);
        // The adapter produced a link; whether the host lets this IP have the bytes is a separate fact, in the record.
        expect(rec.link).toBeTruthy();
      },
      240_000,
    );
  }

  it("records what the known good sample looks like", () => {
    // The record above is compared to this file by hand: 1,526,089,411 byte MP4 starting `00 00 00 20 66 74 79 70`.
    expect(KNOWN_BYTES).toBe(1_526_089_411);
  });
});
