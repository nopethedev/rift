/**
 * Streamtape adapter (streamtape.com and its mirrors).
 *
 * The view page never contains the CDN URL. It builds a signed `/get_video` path with inline JavaScript:
 *   document.getElementById('robotlink').innerHTML = '//host/get_video?id=…' + ('&token=…').substring(3);
 * `/get_video` then answers 302 to `*.tapecontent.net`, which serves the MP4 and checks the Referer.
 *
 * We evaluate that tiny expression ourselves (string literals + `+` + `.substring`/`.slice`, no eval), and the browser
 * capture tells us where the redirect actually landed.
 */
import { mediaRequests } from "../media";
import type { HostAdapter, PickContext, ResolvedStream } from "../types";

const DOMAINS = ["streamtape.com", "streamtape.to", "streamtape.net", "streamtape.xyz", "streamtape.site", "shavetape.cash", "tapecontent.net"];

type Node =
  | { kind: "literal"; value: string }
  | { kind: "concat"; left: Node; right: Node }
  | { kind: "call"; target: Node; method: "substring" | "slice"; args: number[] };

/** Parse `'a' + ('bcdef').substring(3) + x.slice(1, 4)`. Returns the value, or null when the expression is not literal-only. */
export function evalConcat(expr: string): string | null {
  let i = 0;
  const ws = () => {
    while (i < expr.length && /\s/.test(expr[i])) i++;
  };
  const parseExpr = (): Node | null => {
    const first = parseFactor();
    if (!first) return null;
    let node = first;
    for (;;) {
      ws();
      if (expr[i] !== "+") break;
      i++;
      const next = parseFactor();
      if (!next) return null;
      node = { kind: "concat", left: node, right: next };
    }
    return node;
  };
  const parseFactor = (): Node | null => {
    ws();
    if (expr[i] === "(") {
      i++;
      const inner = parseExpr();
      ws();
      if (!inner || expr[i] !== ")") return null;
      i++;
      return parseChain(inner);
    }
    const q = expr[i];
    if (q === "'" || q === '"') {
      i++;
      let value = "";
      while (i < expr.length && expr[i] !== q) {
        if (expr[i] === "\\") i++;
        value += expr[i++];
      }
      i++;
      return parseChain({ kind: "literal", value });
    }
    return null;
  };
  const parseChain = (node: Node): Node => {
    for (;;) {
      ws();
      const m = /^\.?(substring|slice)\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)/.exec(expr.slice(i));
      if (!m) return node;
      i += m[0].length;
      node = { kind: "call", target: node, method: m[1] as "substring" | "slice", args: m[3] ? [Number(m[2]), Number(m[3])] : [Number(m[2])] };
    }
  };
  const evaluate = (node: Node): string => {
    if (node.kind === "literal") return node.value;
    if (node.kind === "call") {
      const v = evaluate(node.target);
      return node.method === "substring" ? v.substring(...(node.args as [number, number])) : v.slice(...(node.args as [number, number]));
    }
    return evaluate(node.left) + evaluate(node.right);
  };
  const tree = parseExpr();
  if (!tree) return null;
  try {
    return evaluate(tree);
  } catch {
    return null;
  }
}

function absolute(value: string, pageUrl: string): string {
  if (/^https?:\/\//i.test(value)) return value;
  const origin = new URL(pageUrl).origin;
  if (value.startsWith("//")) return `https:${value}`;
  if (value.startsWith("/")) return origin + value;
  return `${origin}/${value.replace(/^\.?\//, "")}`;
}

/** The `/get_video` URL hidden in the view page (robotlink block), with `&amp;` unescaped. */
export function extractStreamtapeLink(html: string): string | null {
  const blocks = [
    ...html.matchAll(/getElementById\(\s*['"](?:robotlink|norobotlink)['"]\s*\)\s*\.innerHTML\s*=\s*([^;]+);/g),
    ...html.matchAll(/id=["'](?:robotlink|norobotlink)["'][^>]*>([\s\S]{0,2000}?)<\/[a-z]+>/gi),
  ];
  for (const m of blocks) {
    const value = evalConcat(m[1].trim());
    if (value && /get_video/i.test(value)) return value.replace(/&amp;/g, "&");
  }
  // Last resort: the player script usually repeats the signed path in a JS string.
  const direct = /['"](?:https?:)?\/\/[^'"]*\/get_video\?[^'"]+['"]/.exec(html);
  if (direct) return direct[0].slice(1, -1).replace(/&amp;/g, "&");
  return null;
}

export function streamtapePageUrl(url: URL): string {
  const id = url.pathname.split("/").filter(Boolean).pop();
  return id ? `${url.origin}/v/${id}` : url.toString();
}

export const streamtapeAdapter: HostAdapter = {
  id: "streamtape",
  label: "Streamtape",
  domains: DOMAINS,
  matches: (url) => DOMAINS.some((d) => url.hostname === d || url.hostname.endsWith(`.${d}`)),
  pageUrl: streamtapePageUrl,
  settleMs: 4000,
  pick(ctx: PickContext): ResolvedStream | null {
    const notes: string[] = [];
    const base = { host: "streamtape", pageUrl: ctx.pageUrl, notes };
    const captured = mediaRequests(ctx.requests, { pageUrl: ctx.pageUrl, userAgent: ctx.userAgent, cookies: ctx.cookies });
    const mp4 = captured.filter((m) => m.kind === "mp4");
    const cdn = mp4.find((m) => /tapecontent\.net$/i.test(safeHost(m.url))) ?? mp4[0];
    if (cdn) {
      notes.push(`the player fetched ${safeHost(cdn.url)}; MP4 is served with a Referer check`);
      return { ...base, kind: "mp4", url: cdn.url, variants: [], headers: cdn.headers };
    }
    const link = extractStreamtapeLink(ctx.html);
    if (link) {
      notes.push("decoded the robotlink block to a signed /get_video path (it answers 302 to the CDN)");
      return {
        ...base,
        kind: "mp4",
        url: absolute(link, ctx.pageUrl),
        variants: [],
        headers: { Referer: ctx.pageUrl, Origin: new URL(ctx.pageUrl).origin, "User-Agent": ctx.userAgent, ...(ctx.cookies ? { Cookie: ctx.cookies } : {}) },
      };
    }
    return null;
  },
};

function safeHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}
