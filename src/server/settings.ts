import "server-only";
import path from "node:path";
import { db } from "./db";
import { env } from "./config";
import { DEFAULT_STREAM_SOURCE, type StreamSource } from "./ondemand-source";

export interface Settings {
  setupComplete: boolean;
  serverName: string;
  tmdbApiKey: string;
  tmdbLanguage: string;
  /** Directories scanned for media (absolute paths). */
  libraryDirs: string[];
  /** Where torrents are saved (usually inside a library dir so they get scanned). */
  downloadDir: string;
  /** Where uploads are stored. */
  uploadDir: string;
  /** Max combined size (GB) of the download dir. 0 = unlimited. */
  storageLimitGB: number;
  maxActiveDownloads: number;
  downloadLimitKBps: number; // 0 = unlimited
  uploadLimitKBps: number; // 0 = unlimited
  autoImportDownloads: boolean;
  hwaccel: "none" | "auto" | "nvenc" | "vaapi" | "qsv" | "videotoolbox";
  /** HLS ladder heights, descending. */
  transcodeLadder: number[];
  maxTranscodeJobs: number;
  /** Never transcode DD/DD+ audio on the server when the video is natively playable: the browser does it via Mediabunny. */
  enforceMediabunnyAudio: boolean;
  /** torrent-search-api provider names enabled for the wizard search. */
  torrentSearchProviders: string[];
  torznabUrl: string;
  torznabApiKey: string;
  sessionDays: number;
  /** OpenSubtitles.com (REST API v1): API key from the account's "API consumers" page, plus the account login for downloads. */
  opensubtitlesApiKey: string;
  opensubtitlesUsername: string;
  opensubtitlesPassword: string;
  /** On-demand streaming (torrent -> player, temporary cache): max simultaneous streams (0 = off) and who may start one. */
  onDemandMaxStreams: number;
  onDemandAccess: "admins" | "everyone";
  /** What an on-demand stream plays from: the torrent client, the stored web host page, or both (torrent first). */
  streamSource: StreamSource;
  /** ISO 639-1 codes searched / auto-fetched, in order of preference. */
  subtitleLanguages: string[];
  /** Automatic subtitles: speech recognition (OpenAI Whisper, runs on the worker's CPU; nothing leaves your server). */
  whisperEnabled: boolean;
  /** Start generating when a title without any subtitles is played. */
  whisperAuto: boolean;
  whisperModel: "Xenova/whisper-tiny" | "Xenova/whisper-tiny.en" | "Xenova/whisper-base" | "Xenova/whisper-base.en" | "Xenova/whisper-small" | "Xenova/whisper-small.en";
  /** "auto" = detect the spoken language. */
  whisperLanguage: string;
  /** Automatic subtitles translate foreign speech to English instead of transcribing it. */
  whisperTranslate: boolean;
  whisperAccess: "admins" | "everyone";

  // ----- Rift Music -----
  /** Where tracks come from: the uploaded library, on-demand sources, or both (library first). */
  musicSource: "local" | "ondemand" | "hybrid";
  /** auto = Lavalink first (when a node is configured), yt-dlp when that fails. */
  /** Discord Application ID (discord.com/developers) used for Rich Presence; empty = presence unavailable. */
  discordClientId: string;
  musicEngine: "auto" | "ytdlp" | "lavalink";
  /** Look up album art, artist photos/bios, charts and new releases online (Deezer + Wikipedia; only artist/title text is sent). */
  musicMetadata: boolean;
  musicPreload: boolean;
  musicPreloadCount: number;
  /** Temporary on-demand audio cache (on the worker's filesystem). Empty = the worker's default. */
  musicCacheDir: string;
  musicMaxCacheMB: number;
  musicCacheCleanup: boolean;
  musicCleanupGraceSec: number;
  musicFormat: "mp3" | "aac" | "opus";
  musicBitrate: number;
  /** Listeners that may use on-demand audio at once (0 = unlimited) and simultaneous downloads. */
  musicMaxStreams: number;
  musicMaxDownloads: number;
  musicOnDemandAccess: "admins" | "everyone";
  /** The admin confirms the enabled sources permit downloading and streaming. Required for on-demand. */
  musicRightsAttested: boolean;
  /** licensed-only: yt-dlp results must carry an open (Creative Commons / public domain) licence. */
  musicLicensePolicy: "licensed-only" | "attested";
  musicSearchProviders: ("youtube" | "soundcloud")[];
  musicLibraryDirs: string[];
  musicUploadDir: string;
  musicLavalinkNodes: { id: string; name: string; url: string; password: string; searchPrefix: string }[];
  musicLavalinkAllowedSources: string[];
  musicLavalinkPlugins: { dependency: string; repository: string }[];
  /** YouTube on the bundled Lavalink (youtube-source plugin). The built-in YouTube source is broken, so it's always off. */
  musicLavalinkYoutube: LavalinkYoutube;
  /** The bundled Lavalink gets LavaLyrics + LavaSrc (YouTube Music and LRCLIB lyrics, no accounts needed). */
  musicLavalinkLyricsPlugins: boolean;
  /** Show lyrics in the player (looked up through a Lavalink node that has LavaLyrics). */
  musicLyrics: boolean;
  /** Cloudflare clearance for the video source: a `cf_clearance` cookie and the user agent it was solved with. */
  webdlClearance: string;
  webdlClearanceUA: string;
  /**
   * Downloader settings the owner edits on the admin page. Text, so "" means "not set, use the env var of the same
   * name". The database value wins over the environment, and it applies to the next row without a container recreate.
   * See `src/server/webdl/config.ts`.
   */
  webdlSourceChallengeMs: string;
  webdlSourceSelfChallengeMs: string;
  webdlHandoffSeconds: string;
  webdlBrowserConcurrency: string;
  /** "true", "false" or "" (headless is the default). */
  webdlHeadless: string;
  webdlSourceTtlMs: string;
  /** Proxy URL for the browser. Masked in `publicSettings` when it carries a password. */
  webdlProxy: string;
  /** NopeCHA key for the video-host captchas. Never sent back to the browser, never logged. */
  nopechaKey: string;
  nopechaExtPath: string;
  /** Comma-separated source order, e.g. "vidrift,primesrc". Empty = env/default. */
  webdlSourcePriority: string;
  spotifyClientId: string;
  spotifyClientSecret: string;
}

export interface LavalinkYoutube {
  enabled: boolean;
  /** Sign in with a (burner) Google account: the most reliable way past YouTube's bot checks. */
  oauth: boolean;
  refreshToken: string;
  poToken: string;
  visitorData: string;
  /** yt-cipher server that deciphers YouTube's stream signatures (the usual cause of "can't play" on YouTube). */
  cipherUrl: string;
  cipherPassword: string;
}
export const PUBLIC_YT_CIPHER = "https://cipher.kikkia.dev/";

export const defaultSettings = (): Settings => ({
  setupComplete: false,
  serverName: "Rift",
  tmdbApiKey: env.tmdbKey,
  tmdbLanguage: "en-US",
  libraryDirs: [env.mediaDir],
  downloadDir: path.join(env.mediaDir, "downloads"),
  uploadDir: path.join(env.mediaDir, "uploads"),
  storageLimitGB: 0,
  maxActiveDownloads: 3,
  downloadLimitKBps: 0,
  uploadLimitKBps: 0,
  autoImportDownloads: true,
  hwaccel: "none",
  transcodeLadder: [1080, 720, 480],
  maxTranscodeJobs: 2,
  enforceMediabunnyAudio: true,
  torrentSearchProviders: ["1337x", "ThePirateBay"],
  torznabUrl: "",
  torznabApiKey: "",
  sessionDays: 30,
  opensubtitlesApiKey: env.opensubtitlesKey,
  opensubtitlesUsername: "",
  opensubtitlesPassword: "",
  subtitleLanguages: ["en"],
  whisperEnabled: true,
  whisperAuto: true,
  whisperModel: "Xenova/whisper-tiny",
  whisperLanguage: "auto",
  whisperTranslate: false,
  whisperAccess: "everyone",
  onDemandMaxStreams: Math.max(0, Number(process.env.STREAM_MAX_SESSIONS) || 3),
  onDemandAccess: "admins",
  streamSource: DEFAULT_STREAM_SOURCE,
  musicSource: "local",
  discordClientId: "",
  musicEngine: "auto",
  musicMetadata: true,
  musicPreload: true,
  musicPreloadCount: 2,
  musicCacheDir: process.env.MUSIC_CACHE_DIR || "",
  musicMaxCacheMB: 2048,
  musicCacheCleanup: true,
  musicCleanupGraceSec: 30,
  musicFormat: "mp3",
  musicBitrate: 192,
  musicMaxStreams: 4,
  musicMaxDownloads: 2,
  musicOnDemandAccess: "everyone",
  musicRightsAttested: false,
  musicLicensePolicy: "attested", // only takes effect once the admin has agreed (musicRightsAttested)
  musicSearchProviders: ["soundcloud", "youtube"],
  musicLibraryDirs: [path.join(env.mediaDir, "music")],
  musicUploadDir: path.join(env.mediaDir, "music", "uploads"),
  musicLavalinkNodes: process.env.LAVALINK_URL ? [{ id: "bundled", name: "Bundled Lavalink", url: process.env.LAVALINK_URL, password: process.env.LAVALINK_PASSWORD || "youshallnotpass", searchPrefix: "scsearch" }] : [],
  musicLavalinkAllowedSources: ["soundcloud", "bandcamp"],
  musicLavalinkPlugins: [],
  musicLavalinkYoutube: { enabled: true, oauth: false, refreshToken: "", poToken: "", visitorData: "", cipherUrl: PUBLIC_YT_CIPHER, cipherPassword: "" },
  musicLavalinkLyricsPlugins: true,
  musicLyrics: true,
  spotifyClientId: process.env.SPOTIFY_CLIENT_ID || "",
  spotifyClientSecret: process.env.SPOTIFY_CLIENT_SECRET || "",
  webdlClearance: process.env.WEB_DL_CLEARANCE || "",
  webdlClearanceUA: process.env.WEB_DL_CLEARANCE_UA || "",
  webdlSourceChallengeMs: "",
  webdlSourceSelfChallengeMs: "",
  webdlHandoffSeconds: "",
  webdlBrowserConcurrency: "",
  webdlHeadless: "",
  webdlSourceTtlMs: "",
  webdlProxy: "",
  nopechaKey: "",
  nopechaExtPath: "",
  webdlSourcePriority: "",
});

let cache: { at: number; value: Settings } | null = null;

export async function getSettings(): Promise<Settings> {
  if (cache && Date.now() - cache.at < 3000) return cache.value;
  const rows = await db.setting.findMany();
  const value = defaultSettings() as unknown as Record<string, unknown>;
  for (const r of rows) {
    try { value[r.key] = JSON.parse(r.value); } catch { /* ignore corrupt row */ }
  }
  if (!value.tmdbApiKey) value.tmdbApiKey = env.tmdbKey;
  if (!value.opensubtitlesApiKey) value.opensubtitlesApiKey = env.opensubtitlesKey;
  cache = { at: Date.now(), value: value as unknown as Settings };
  return cache.value;
}

export async function updateSettings(patch: Partial<Settings>): Promise<Settings> {
  await db.$transaction(
    Object.entries(patch)
      .filter(([, v]) => v !== undefined)
      .map(([key, v]) =>
        db.setting.upsert({ where: { key }, create: { key, value: JSON.stringify(v) }, update: { value: JSON.stringify(v) } }),
      ),
  );
  cache = null;
  return getSettings();
}

/** Redacted version safe to send to the browser. */
export function publicSettings(s: Settings) {
  const yt = { ...defaultSettings().musicLavalinkYoutube, ...s.musicLavalinkYoutube };
  const mask = (v: string) => (v ? "••••" : "");
  // The downloader settings: a proxy password and the NopeCHA key never reach the browser. A proxy with no password is
  // returned as it is, so the owner can see the address he typed.
  const proxy = (s.webdlProxy ?? "").trim();
  const maskedProxy = !proxy.includes("@")
    ? proxy
    : `${proxy.slice(0, Math.max(0, proxy.indexOf("://") + 3))}${proxy.slice(proxy.indexOf("://") + 3).split(":")[0]}:••••${proxy.slice(proxy.lastIndexOf("@"))}`;
  return {
    ...s,
    webdlProxy: maskedProxy,
    webdlProxySet: !!proxy,
    nopechaKey: s.nopechaKey ? "••••" : "",
    nopechaKeySet: !!s.nopechaKey, musicLavalinkYoutube: { ...yt, refreshToken: mask(yt.refreshToken), poToken: mask(yt.poToken), cipherPassword: mask(yt.cipherPassword) }, musicLavalinkNodes: s.musicLavalinkNodes.map((n) => ({ ...n, password: n.password ? "••••" : "" })), spotifyClientSecret: s.spotifyClientSecret ? "••••" : "", tmdbApiKey: s.tmdbApiKey ? "••••" + s.tmdbApiKey.slice(-4) : "", torznabApiKey: s.torznabApiKey ? "••••" : "", opensubtitlesApiKey: s.opensubtitlesApiKey ? "••••" + s.opensubtitlesApiKey.slice(-4) : "", opensubtitlesPassword: s.opensubtitlesPassword ? "••••" : "", webdlClearance: s.webdlClearance ? "••••" : "", webdlClearanceSet: !!s.webdlClearance };
}
