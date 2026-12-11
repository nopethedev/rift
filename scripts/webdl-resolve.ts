#!/usr/bin/env tsx
/**
 * Resolve a video-host page link from the command line (same code path as Admin → Add media → From a video host).
 *
 *   npx tsx scripts/webdl-resolve.ts https://voe.sx/e/XXXX
 *   npx tsx scripts/webdl-resolve.ts https://streamtape.com/e/XXXX --probe
 *   WEB_DL_FIXTURE=data/voe-capture.json npx tsx scripts/webdl-resolve.ts https://voe.sx/e/XXXX
 *
 * `--probe` fetches a few bytes of the resolved media with the replay headers (a real request, not a guess) and prints the
 * status, content type and first bytes. Cookie values are never printed.
 */
import { resolveHostUrl } from "../src/server/webdl/resolve";
import { fetchPlaylist, isMediaPlaylist } from "../src/server/webdl/media";
import { assertPublicUrl } from "../src/server/webdl/resolve";
import { findAdapter } from "../src/server/webdl/hosts";
import { proxyForHost } from "../src/server/webdl/engine";

const args = process.argv.slice(2);
const url = args.find((a) => !a.startsWith("--"));
const probe = args.includes("--probe");
/** --dry: print what would happen (adapter, domains, page) and stop. No browser, no network, no GTK. */
const dry = args.includes("--dry");

function redact(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, /cookie/i.test(k) ? `${v.split(";").length} cookie(s)` : v]));
}

async function probeBytes(streamUrl: string, headers: Record<string, string>, kind: string): Promise<void> {
  let target = streamUrl;
  if (kind === "hls") {
    const playlist = await fetchPlaylist(streamUrl, headers);
    if (!playlist.ok) {
      console.log(`probe: playlist HTTP ${playlist.status} ${playlist.error ?? ""}`);
      return;
    }
    if (isMediaPlaylist(playlist.body)) {
      const first = playlist.body.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith("#"));
      if (first) target = new URL(first, streamUrl).toString();
    }
    console.log(`probe: first media file ${target.slice(0, 140)}`);
  }
  const r = await fetch(target, { headers: { ...headers, Range: "bytes=0-15" } });
  const buf = Buffer.from(await r.arrayBuffer());
  console.log(`probe: HTTP ${r.status} ${r.headers.get("content-type") ?? "?"} ${buf.length} byte(s), first hex ${buf.subarray(0, 8).toString("hex")}`);
  if (buf[0] === 0x47) console.log("probe: MPEG-TS sync byte (0x47): real segment bytes");
  if (buf.subarray(4, 8).toString() === "ftyp") console.log("probe: MP4 'ftyp' box: real file bytes");
}

async function main() {
  if (!url) {
    console.error("usage: tsx scripts/webdl-resolve.ts <page url> [--probe]");
    process.exit(2);
  }
  const parsed = assertPublicUrl(url);
  if (dry) {
    const adapter = findAdapter(parsed);
    if (!adapter) {
      console.error(`no adapter for ${parsed.hostname}: supported hosts are voe, streamtape, dood, mixdrop, vidhide`);
      process.exit(2);
    }
    const domains = adapter.domainChoices?.(parsed) ?? adapter.domains;
    console.log(`host:      ${adapter.id} (${adapter.label})`);
    console.log(`input:     ${parsed.toString()}`);
    console.log(`page:      ${adapter.pageUrl(parsed)}`);
    console.log(`domains:   ${domains.join(", ")}`);
    console.log(`settle:    ${adapter.settleMs ?? 5000} ms after load`);
    console.log(`click:     ${(adapter.clickText ?? []).join(", ") || "(nothing)"}`);
    console.log(`domain step: ${adapter.resolvePageUrl ? `yes, probes ${domains.length} domain(s) with a short timeout, keeps the first that answers` : "no, the page URL is used as given"}`);
    console.log(`proxy:     ${proxyForHost(adapter.id) ? "configured for this host" : "none"}`);
    console.log("dry run: nothing was opened and no network request was made");
    return;
  }
  const started = Date.now();
  const { stream, capture } = await resolveHostUrl(url);
  console.log(`host:      ${stream.host}`);
  console.log(`page:      ${stream.pageUrl}`);
  console.log(`kind:      ${stream.kind}${stream.live ? " (LIVE)" : ""}`);
  console.log(`master:    ${stream.masterUrl ?? "(none)"}`);
  console.log(`stream:    ${stream.url}`);
  console.log(`duration:  ${stream.durationSec ?? "unknown"}`);
  console.log(`variants:  ${stream.variants.map((v) => v.resolution ?? `${v.bandwidth}bps`).join(", ") || "(none)"}`);
  console.log(`headers:   ${JSON.stringify(redact(stream.headers))}`);
  for (const note of stream.notes) console.log(`note:      ${note}`);
  console.log(`challenge: ${capture.challenge}  requests: ${capture.requests.length}  took: ${((Date.now() - started) / 1000).toFixed(1)}s`);
  for (const line of capture.log.slice(-12)) console.log(`engine:    ${line}`);
  if (probe) await probeBytes(stream.url, stream.headers, stream.kind);
}

main().catch((e) => {
  console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
