/**
 * Player markup shared by the smaller hosts: a JW Player config, a Dean Edwards `eval(function(p,a,c,k,e,d)…)` packer,
 * and the pass_md5 handshake the DoodStream family uses. Pure string work, so every host adapter stays testable without
 * a browser.
 */

const absolutise = (value: string): string => {
  const v = value.replace(/&amp;/g, "&").replace(/\\\//g, "/").trim();
  return v.startsWith("//") ? `https:${v}` : v;
};

const isMedia = (v: string): boolean => /^https?:\/\//i.test(v);

function push(into: { hls: string[]; mp4: string[] }, raw: string): void {
  const value = absolutise(raw);
  if (!isMedia(value)) return;
  if (/\.m3u8(?:$|[?#])/i.test(value)) into.hls.push(value);
  else if (/\.mp4(?:$|[?#])/i.test(value)) into.mp4.push(value);
}

/**
 * Undo one `eval(function(p,a,c,k,e,d){…}('PACKED',N,N,'word|word'.split('|')))` block. Returns the unpacked source, or
 * the input when there is nothing packed. The decoder is the classic one the packer itself ships.
 */
export function unpackPacked(html: string): string {
  let out = html;
  const re = /eval\(\s*function\s*\(p\s*,\s*a\s*,\s*c\s*,\s*k\s*,\s*e\s*,\s*[dr]\s*\)[\s\S]*?\}\s*\(\s*'([\s\S]*?)'\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*'([\s\S]*?)'\s*\.split\(\s*'\|'\s*\)/g;
  out = out.replace(re, (_all, payload: string, aRaw: string, cRaw: string, words: string) => {
    const a = Number(aRaw);
    const c = Number(cRaw);
    const dict = words.split("|");
    const encode = (n: number): string => {
      let x = n;
      let s = "";
      do {
        const d = x % a;
        x = Math.floor(x / a);
        s = (d > 35 ? String.fromCharCode(d + 29) : d.toString(36)) + s;
      } while (x > 0);
      return s;
    };
    const decoded = payload.replace(/\b\w+\b/g, (token) => {
      const n = parseInt(token, 36);
      if (!Number.isFinite(n) || n >= c || !dict[n]) return token;
      return dict[n];
    });
    return decoded;
  });
  return out;
}

/** Media URLs in a JW Player config: `sources:[{file|src}]`, `file: "…"`, and bare manifest strings. */
export function jwSources(html: string): { hls: string[]; mp4: string[] } {
  const into = { hls: [] as string[], mp4: [] as string[] };
  for (const m of html.matchAll(/\b(?:file|src|source|hls\d*|hls|mp4|video_url|videoUrl)\s*["']?\s*[:=]\s*["']((?:https?:)?\/\/[^"']+)["']/gi)) {
    push(into, m[1]);
  }
  for (const m of html.matchAll(/["']((?:https?:)?\/\/[^"']+\.(?:m3u8|mp4)[^"']*)["']/gi)) push(into, m[1]);
  return { hls: [...new Set(into.hls)], mp4: [...new Set(into.mp4)] };
}

/** Which challenge page this is, for the one-sentence failure. Null when the page looks like a normal player page. */
export function challengeOn(html: string): "cloudflare" | "ddos-guard" | "hcaptcha" | null {
  const h = html.toLowerCase();
  if (h.includes("just a moment") || h.includes("cf-chl") || h.includes("challenges.cloudflare.com")) return "cloudflare";
  if (h.includes("ddos-guard")) return "ddos-guard";
  if (h.includes("h-captcha") || h.includes("hcaptcha.com")) return "hcaptcha";
  return null;
}

/** The `/pass_md5/…` handshake path the DoodStream family uses, made absolute against the page. */
export function passMd5(html: string, pageUrl: string): { url: string; token: string } | null {
  const m = /\/pass_md5\/[^\s'"<>\\]+/.exec(html);
  if (!m) return null;
  const raw = m[0];
  return { url: raw.startsWith("http") ? raw : new URL(raw, pageUrl).toString(), token: raw.split("?")[0].split("/").filter(Boolean).pop() ?? "" };
}

export const replayHeaders = (ctx: { pageUrl: string; userAgent: string; cookies: string }, extra?: Record<string, string>) => {
  let origin = "";
  try {
    origin = new URL(ctx.pageUrl).origin;
  } catch {
    origin = "";
  }
  return {
    Referer: ctx.pageUrl,
    ...(origin ? { Origin: origin } : {}),
    "User-Agent": ctx.userAgent,
    ...(ctx.cookies ? { Cookie: ctx.cookies } : {}),
    ...(extra ?? {}),
  };
};
