import { z } from "zod";
import path from "node:path";
import { mkdir } from "node:fs/promises";
import { route, body, HttpError } from "@/server/api";
import { getSettings, publicSettings, updateSettings, type Settings } from "@/server/settings";
import { probeFfmpeg } from "@/server/transcode";
import { applyWebdlSettings, nopechaKeyOrigin, webdlConfig, webdlEffective } from "@/server/webdl/config";
import { parseSourcePriority, sourceIds } from "@/server/webdl/sources";
import { vncView } from "@/server/webdl/vnc";

const abs = z.string().trim().min(1).refine((p) => path.isAbsolute(p), "Must be an absolute path");

const schema = z.object({
  serverName: z.string().trim().min(1).max(40),
  tmdbApiKey: z.string().trim().max(512),
  tmdbLanguage: z.string().regex(/^[a-z]{2}-[A-Z]{2}$/),
  libraryDirs: z.array(abs).min(1).max(20),
  downloadDir: abs,
  uploadDir: abs,
  storageLimitGB: z.number().min(0).max(1_000_000),
  maxActiveDownloads: z.number().int().min(1).max(20),
  downloadLimitKBps: z.number().int().min(0),
  uploadLimitKBps: z.number().int().min(0),
  autoImportDownloads: z.boolean(),
  hwaccel: z.enum(["none", "auto", "nvenc", "vaapi", "qsv", "videotoolbox"]),
  transcodeLadder: z.array(z.number().int().min(144).max(4320)).min(1).max(5),
  maxTranscodeJobs: z.number().int().min(1).max(16),
  enforceMediabunnyAudio: z.boolean(),
  torrentSearchProviders: z.array(z.string().max(40)).max(30),
  torznabUrl: z.string().trim().max(500).refine((u) => !u || /^https?:\/\//.test(u), "Must be an http(s) URL"),
  torznabApiKey: z.string().trim().max(200),
  sessionDays: z.number().int().min(1).max(365),
  opensubtitlesApiKey: z.string().trim().max(200),
  opensubtitlesUsername: z.string().trim().max(100),
  opensubtitlesPassword: z.string().max(200),
  onDemandMaxStreams: z.number().int().min(0).max(50),
  onDemandAccess: z.enum(["admins", "everyone"]),
  streamSource: z.enum(["torrent", "web", "both"]),
  whisperEnabled: z.boolean(), whisperAuto: z.boolean(),
  whisperModel: z.enum(["Xenova/whisper-tiny", "Xenova/whisper-tiny.en", "Xenova/whisper-base", "Xenova/whisper-base.en", "Xenova/whisper-small", "Xenova/whisper-small.en"]),
  whisperLanguage: z.string().regex(/^(auto|[a-z]{2,3})$/), whisperTranslate: z.boolean(), whisperAccess: z.enum(["admins", "everyone"]),
  discordClientId: z.string().trim().regex(/^(\d{15,25})?$/, "The Application ID is a number of 17 to 20 digits"),
  subtitleLanguages: z.array(z.string().regex(/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/)).min(1).max(8),
  webdlClearance: z.string().trim().max(4096),
  webdlClearanceUA: z.string().trim().max(512),
  // The downloader settings: text, "" = not set (use the env var of the same name). The ranges are the ones each value is
  // clamped to anyway, checked here so a typo never reaches a row.
  webdlSourceChallengeMs: z.string().trim().regex(/^\d*$/, "A whole number of ms").refine((v) => !v || (Number(v) >= 5_000 && Number(v) <= 90_000), "5000 to 90000 ms"),
  webdlSourceSelfChallengeMs: z.string().trim().regex(/^\d*$/, "A whole number of ms").refine((v) => !v || (Number(v) >= 5_000 && Number(v) <= 90_000), "5000 to 90000 ms"),
  webdlHandoffSeconds: z.string().trim().regex(/^\d*$/, "A whole number of seconds").refine((v) => !v || (Number(v) >= 30 && Number(v) <= 600), "30 to 600 seconds"),
  webdlBrowserConcurrency: z.string().trim().regex(/^\d*$/, "A whole number").refine((v) => !v || (Number(v) >= 1 && Number(v) <= 4), "1 to 4"),
  webdlHeadless: z.enum(["", "true", "false"]),
  webdlSourceTtlMs: z.string().trim().regex(/^\d*$/, "A whole number of ms").refine((v) => !v || (Number(v) >= 60_000 && Number(v) <= 2_592_000_000), "60000 to 2592000000 ms"),
  webdlProxy: z.string().trim().max(500).refine((v) => !v || /^(https?|socks5):\/\//.test(v), "Must start with http://, https:// or socks5://"),
  webdlSourcePriority: z.string().trim().max(200).refine((v) => {
    if (!v) return true;
    const known = new Set(sourceIds());
    const parts = v.split(/[,\s]+/).filter(Boolean);
    return parts.length > 0 && parts.every((p) => known.has(p.toLowerCase()));
  }, "Use source names separated by commas: vidrift, primesrc"),
  nopechaKey: z.string().trim().max(500),
  nopechaExtPath: z.string().trim().max(500).refine((v) => !v || path.isAbsolute(v), "Must be an absolute folder path"),
}).partial();

export const GET = route("admin", async () => ({
  settings: publicSettings(await getSettings()),
  ffmpeg: await probeFfmpeg(),
  // Which downloader value is in force for each setting (database, environment or built-in), with the secrets masked.
  webdl: webdlEffective(),
  // The screen sharing of the headed browser: one line the owner can open and click through.
  vnc: vncView(),
}));

export const PUT = route("admin", async ({ req }) => {
  const d = await body(req, schema);
  const patch: Partial<Settings> = { ...d };
  // Redacted placeholders from the UI mean "unchanged"
  if (d.tmdbApiKey?.startsWith("••••")) delete patch.tmdbApiKey;
  if (d.torznabApiKey?.startsWith("••••")) delete patch.torznabApiKey;
  if (d.opensubtitlesApiKey?.startsWith("••••")) delete patch.opensubtitlesApiKey;
  if (d.opensubtitlesPassword?.startsWith("••••")) delete patch.opensubtitlesPassword;
  if (d.webdlClearance?.startsWith("••••")) delete patch.webdlClearance;
  // A masked secret from the page means "keep the stored value"; an empty field clears it and the env var applies again.
  if (d.webdlProxy?.includes("••••")) delete patch.webdlProxy;
  if (d.nopechaKey?.startsWith("••••")) delete patch.nopechaKey;
  // The Clear button sends an empty cookie: drop the user agent with it.
  if (d.webdlClearance !== undefined && !d.webdlClearance) patch.webdlClearanceUA = "";
  // Store the order cleanly: known names only, no duplicates, and every source kept as a fallback.
  if (d.webdlSourcePriority !== undefined) {
    patch.webdlSourcePriority = d.webdlSourcePriority ? parseSourcePriority(d.webdlSourcePriority).join(",") : "";
  }
  for (const dir of [...(d.libraryDirs ?? []), d.downloadDir, d.uploadDir].filter(Boolean) as string[]) {
    await mkdir(dir, { recursive: true }).catch((e) => { throw new HttpError(400, `Cannot create ${dir}: ${e.message}`); });
  }
  if (d.transcodeLadder) patch.transcodeLadder = [...new Set(d.transcodeLadder)].sort((a, b) => b - a);
  const saved = await updateSettings(patch);
  // Apply the downloader settings at once: the next row reads them, so no container recreate is needed. The log names
  // where the NopeCHA key came from, never the key itself.
  applyWebdlSettings(saved);
  if (patch.nopechaKey !== undefined || patch.webdlProxy !== undefined) {
    console.log(`[webdl] settings saved: ${nopechaKeyOrigin()} · proxy ${webdlConfig().proxy ? "set" : "not set"} · ${webdlConfig().browserConcurrency} browser(s) at once`);
  }
  return { settings: publicSettings(saved), webdl: webdlEffective() };
});
