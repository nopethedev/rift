// What the player remembers on this device: volume, subtitle and audio language (for good) and the speed (until the tab
// or app is closed, so tomorrow's film doesn't start at 2x).

export interface PlayerPrefs {
  volume?: number;
  muted?: boolean;
  /** "off", or the language / label of the track that was picked last. */
  subtitle?: { off: true } | { off?: false; language?: string; label?: string };
  audio?: string;
  /** See subtitle-style.ts (checked there when it is read). */
  subtitleStyle?: unknown;
}

const KEY = "rift.player";
const SPEED_KEY = "rift.player.speed";

export function readPrefs(): PlayerPrefs {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}
export function savePrefs(patch: PlayerPrefs) {
  try { localStorage.setItem(KEY, JSON.stringify({ ...readPrefs(), ...patch })); } catch { /* private mode */ }
}
export function readSpeed(allowed: number[]): number {
  try { const n = Number(sessionStorage.getItem(SPEED_KEY)); return allowed.includes(n) ? n : 1; } catch { return 1; }
}
export function saveSpeed(n: number) { try { sessionStorage.setItem(SPEED_KEY, String(n)); } catch { /* private mode */ } }

/** One spelling per language: "eng", "en" and "en-US" are all "en". */
export function langKey(l: string | undefined | null): string {
  if (!l) return "";
  try { return new Intl.Locale(l).language; } catch { return l.toLowerCase(); }
}

/** Index of the subtitle track to start with, or -1 for none. */
export function pickSubtitle(tracks: { label: string; language?: string; isDefault?: boolean }[], want: PlayerPrefs["subtitle"]): number {
  if (want?.off) return -1;
  if (want) {
    const same = (t: { language?: string }) => !!want.language && langKey(t.language) === langKey(want.language);
    // The label tells "English" from "English (SDH)" of the same language.
    for (const ok of [(t: (typeof tracks)[number]) => same(t) && t.label === want.label, same, (t: (typeof tracks)[number]) => !want.language && t.label === want.label]) {
      const i = tracks.findIndex(ok);
      if (i >= 0) return i;
    }
  }
  return tracks.findIndex((t) => t.isDefault);
}

/** Index of the audio track to start with. */
export function pickAudio(tracks: { language?: string; default?: boolean }[], want: string | undefined): number {
  const def = Math.max(0, tracks.findIndex((t) => t.default));
  if (!want || langKey(tracks[def]?.language) === langKey(want)) return def;
  const i = tracks.findIndex((t) => langKey(t.language) === langKey(want));
  return i >= 0 ? i : def;
}
