/**
 * Why a plain HTTP request to the source failed, in words an operator can act on.
 *
 * Node reports every network failure of `fetch` as one `TypeError: fetch failed` and puts the real reason in `cause`.
 * Printed raw that is four words of nothing, which is exactly what a Docker user saw at "Pick the host". This module
 * classifies the cause (DNS, refused, reset, timeout, TLS, proxy, HTTP status), keeps the URL and the wait, and says what
 * to do next. Transient causes (reset, timeout, 5xx) are retried with a short backoff; a 4xx is never retried.
 */
import { WebdlError } from "../types";
import { webdlConfig } from "../config";

export type FailureKind = "dns" | "refused" | "reset" | "timeout" | "tls" | "http" | "aborted" | "unknown";

export interface FailureInfo {
  kind: FailureKind;
  /** The underlying code and message, e.g. `ENOTFOUND: getaddrinfo ENOTFOUND primesrc.me`. */
  cause: string;
  /** `ENOTFOUND`, `ECONNRESET`, `UND_ERR_CONNECT_TIMEOUT`, or the HTTP status for a bad answer. */
  code: string | null;
  /** An answer or a network error that a second attempt can plausibly fix. */
  retryable: boolean;
  /** The HTTP status when the server answered, else null. */
  status: number | null;
}

const TLS_CODES = [
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "ERR_SSL_WRONG_VERSION_NUMBER",
  "ERR_TLS_CERT_SIGNATURE_ALGORITHM_UNSUPPORTED",
];

const codeAndMessage = (e: unknown): { code: string | null; message: string } => {
  if (e instanceof Error) {
    const cause = (e as Error & { cause?: unknown }).cause;
    const causeCode: string | null =
      cause && typeof cause === "object" && typeof (cause as { code?: unknown }).code === "string"
        ? (cause as { code: string }).code
        : null;
    const ownCode: string | null =
      typeof (e as NodeJS.ErrnoException).code === "string" ? ((e as NodeJS.ErrnoException).code as string) : null;
    const causeMessage = cause instanceof Error ? cause.message : "";
    return { code: causeCode ?? ownCode ?? null, message: causeMessage || e.message };
  }
  return { code: null, message: String(e) };
};

/** Classify one thrown fetch error (or one bad answer) without guessing: the codes Node puts in `cause` decide. */
export function classifyFetchError(error: unknown, status: number | null = null): FailureInfo {
  const { code, message } = codeAndMessage(error);
  if (status !== null) {
    return {
      kind: "http",
      cause: `HTTP ${status}`,
      code: String(status),
      // A 5xx is the server having a bad moment; a 4xx is a refusal and more attempts cannot change it.
      retryable: status >= 500 && status <= 599,
      status,
    };
  }
  const cause = code ? `${code}: ${message}` : message;
  const name = error instanceof Error ? error.name : "";
  if (name === "AbortError") return { kind: "aborted", cause: cause || "the request was stopped", code, retryable: false, status: null };
  if (name === "TimeoutError" || code === "UND_ERR_CONNECT_TIMEOUT" || code === "UND_ERR_HEADERS_TIMEOUT" || code === "ETIMEDOUT" || /timed out|aborted due to timeout/i.test(message)) {
    return { kind: "timeout", cause, code, retryable: true, status: null };
  }
  if (code === "ENOTFOUND") return { kind: "dns", cause, code, retryable: false, status: null };
  if (code === "EAI_AGAIN" || code === "EAI_FAIL") return { kind: "dns", cause, code, retryable: true, status: null };
  if (code === "ECONNREFUSED" || code === "EHOSTUNREACH" || code === "ENETUNREACH") {
    return { kind: "refused", cause, code, retryable: false, status: null };
  }
  if (code === "ECONNRESET" || code === "EPIPE" || code === "UND_ERR_SOCKET" || /socket hang up|other side closed/i.test(message)) {
    return { kind: "reset", cause, code, retryable: true, status: null };
  }
  if (code && TLS_CODES.includes(code)) return { kind: "tls", cause, code, retryable: false, status: null };
  if (code === "ERR_INVALID_URL") return { kind: "unknown", cause: `${code}: the URL is not valid`, code, retryable: false, status: null };
  return { kind: "unknown", cause: cause || "no reason was reported", code, retryable: false, status: null };
}

const KIND_TEXT: Record<FailureKind, string> = {
  dns: "the DNS lookup failed",
  refused: "the connection was refused",
  reset: "the connection was reset",
  timeout: "the request timed out",
  tls: "the TLS certificate did not verify",
  http: "the server refused the request",
  aborted: "the request was stopped",
  unknown: "the request failed",
};

/** What to do next, one sentence, chosen from the cause. */
export function nextStepFor(info: FailureInfo, url: string): string {
  switch (info.kind) {
    case "dns":
      return `Check the container's DNS and internet access (for example start it with --dns 1.1.1.1), then run the test again.`;
    case "refused":
      return `Nothing is listening on that host and port: check WEB_DL_SOURCE_URL and the port, then run the test again.`;
    case "reset":
      return "The connection dropped before an answer: run the test again in a moment.";
    case "timeout":
      return "The server took too long to answer: check the connection and any proxy, then run the test again.";
    case "tls":
      return "The server's certificate did not verify: check the container's CA bundle, or the proxy that ends TLS, then try again.";
    case "http": {
      const status = info.status ?? 0;
      if (status === 403 || status === 401) {
        return "The source refused this request: check the saved clearance cookie in Admin → Settings, then try again. A 4xx is not retried.";
      }
      if (status >= 400 && status <= 499) {
        return "The source refused this request: check WEB_DL_SOURCE_URL, then try again. A 4xx is not retried.";
      }
      return "The source itself failed: run the test again in a moment.";
    }
    case "aborted":
      return "Nothing to do: the run was stopped before this request finished.";
    default:
      return `Look for the same line in docker logs, then try ${new URL(url).hostname} again.`;
  }
}

export interface FailureLine {
  what: string;
  url: string;
  info: FailureInfo;
  attempts?: number;
  waitedMs?: number;
  /** True when a proxy is configured for this host (then a direct failure means the proxy was not used). */
  proxied?: boolean;
}

/**
 * One paragraph: what was called, what came back, how long it waited, and what to do next. The first sentence carries
 * the URL, the status and the cause, so a one-line row keeps every fact; the second carries the next step.
 */
export function failureSentence(line: FailureLine): string {
  const { what, url, info } = line;
  const timing =
    line.attempts && line.attempts > 0
      ? `${line.attempts} attempt(s) in ${Math.max(0, Math.round(line.waitedMs ?? 0))} ms`
      : "one attempt";
  const status = info.status !== null ? `HTTP ${info.status}, ` : "";
  const via = line.proxied ? " through the configured proxy" : "";
  const head = `${what} ${url} failed after ${timing}${via}: ${status}${KIND_TEXT[info.kind]} (${info.cause})`;
  return `${head}. ${nextStepFor(info, url)}`;
}

/** The sentence for any thrown error from a request, even one that never reached the classifier (a bare "fetch failed"). */
export function describeRequestFailure(o: {
  what: string;
  url: string;
  error: unknown;
  attempts?: number;
  waitedMs?: number;
  proxied?: boolean;
}): string {
  const info = classifyFetchError(o.error);
  return failureSentence({ what: o.what, url: o.url, info, attempts: o.attempts, waitedMs: o.waitedMs, proxied: o.proxied });
}

/** HTTP status an admin API call should carry for this failure. */
const httpStatusFor = (info: FailureInfo): number => (info.kind === "timeout" ? 504 : 502);

export interface SourceFetchOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Total attempts, retries included. */
  attempts?: number;
  /** Wait before each retry, in ms. */
  backoffMs?: number[];
  log?: (line: string) => void;
  what?: string;
  proxied?: boolean;
}

export interface SourceFetchResult {
  response: Response;
  attempts: number;
  /** Total time from the first attempt to the answer. */
  waitedMs: number;
}

/**
 * `fetch` for the source API: a per-attempt timeout, a short backoff for the transient cases (reset, timeout, 5xx), no
 * retry for a 4xx, one honest sentence and one log line when it finally fails.
 *
 * A 4xx answer is returned to the caller, not thrown: the caller reads the body (a challenge page is a 403) and the
 * classifier only names the status when nothing usable came back.
 */
export async function sourceFetch(
  url: string,
  init: RequestInit = {},
  opts: SourceFetchOptions = {},
): Promise<SourceFetchResult> {
  const doFetch = opts.fetchImpl ?? fetch;
  const attempts = Math.max(1, Math.min(5, opts.attempts ?? 3));
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const backoff = opts.backoffMs ?? [300, 900, 2000, 4000];
  const log = opts.log ?? ((line: string) => console.log(line));
  const what = opts.what ?? "Source request";
  const started = Date.now();
  let last: FailureInfo | null = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const before = Date.now();
    try {
      const response = await doFetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      const waited = Date.now() - started;
      const info = classifyFetchError(new Error(`HTTP ${response.status}`), response.status);
      if (info.retryable && attempt < attempts) {
        const pause = backoff[Math.min(attempt - 1, backoff.length - 1)];
        log(
          `[webdl] ${what} ${url} answered HTTP ${response.status} on attempt ${attempt}/${attempts} after ${Date.now() - before} ms; retrying in ${pause} ms`,
        );
        last = info;
        await new Promise((r) => setTimeout(r, pause));
        continue;
      }
      return { response, attempts: attempt, waitedMs: waited };
    } catch (e) {
      const info = classifyFetchError(e);
      const waited = Date.now() - started;
      if (info.retryable && attempt < attempts) {
        const pause = backoff[Math.min(attempt - 1, backoff.length - 1)];
        log(
          `[webdl] ${what} ${url} failed on attempt ${attempt}/${attempts} after ${Date.now() - before} ms: ${KIND_TEXT[info.kind]} (${info.cause}); retrying in ${pause} ms`,
        );
        last = info;
        await new Promise((r) => setTimeout(r, pause));
        continue;
      }
      const sentence = failureSentence({ what, url, info, attempts: attempt, waitedMs: waited, proxied: opts.proxied });
      log(`[webdl] ${sentence}`);
      throw new WebdlError(sentence, httpStatusFor(info), `source-${info.kind}`);
    }
  }
  // The loop only ends here when every attempt was retryable and all of them were used.
  const info = last ?? classifyFetchError(new Error("no attempt finished"));
  const sentence = failureSentence({ what, url, info, attempts, waitedMs: Date.now() - started, proxied: opts.proxied });
  log(`[webdl] ${sentence}`);
  throw new WebdlError(sentence, httpStatusFor(info), `source-${info.kind}`);
}

/**
 * The proxy the browser path would use for this host (`WEB_DL_PROXY_<HOST>` or `WEB_DL_PROXY`). A Node request cannot
 * use it, so the plain-HTTP strategy stays off when one is set: the request must never go out direct while the
 * deployment needs the proxy.
 */
export function proxyForSource(url: string): string | undefined {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return undefined;
  }
  const key = host.replace(/[^a-z0-9]/gi, "_").toUpperCase();
  // The per-host env var wins, then the admin setting (database value first, then WEB_DL_PROXY).
  return process.env[`WEB_DL_PROXY_${key}`] || webdlConfig().proxy || undefined;
}
