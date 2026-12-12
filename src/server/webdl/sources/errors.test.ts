/**
 * The source request errors: never a bare "fetch failed". Every failure names the URL, the cause (DNS, refused, reset,
 * timeout, TLS, HTTP status) and the wait, and says what to do next. Transient answers are retried; a 4xx is not.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyFetchError, describeRequestFailure, proxyForSource, sourceFetch } from "./errors";

const refuse = () => {
  const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8443"), { code: "ECONNREFUSED" });
  return Object.assign(new TypeError("fetch failed"), { cause });
};

const timeoutError = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });

/** A fetch that always throws `e`, and counts how often it was called. */
const failingFetch = (e: unknown): { fetchImpl: typeof fetch; calls: () => number } => {
  let calls = 0;
  return {
    fetchImpl: (async () => {
      calls += 1;
      throw e;
    }) as typeof fetch,
    calls: () => calls,
  };
};

const noWait = { backoffMs: [1, 1, 1] };
const quiet = { log: () => {} };

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("classifyFetchError", () => {
  it("reads the cause Node hides behind 'fetch failed'", () => {
    expect(classifyFetchError(refuse())).toMatchObject({ kind: "refused", code: "ECONNREFUSED", retryable: false });
    const dns = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("getaddrinfo ENOTFOUND primesrc.me"), { code: "ENOTFOUND" }),
    });
    expect(classifyFetchError(dns)).toMatchObject({ kind: "dns", code: "ENOTFOUND" });
  });

  it("names a timeout, a reset and a TLS error", () => {
    expect(classifyFetchError(timeoutError())).toMatchObject({ kind: "timeout", retryable: true });
    const reset = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    });
    expect(classifyFetchError(reset)).toMatchObject({ kind: "reset", retryable: true });
    const tls = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("certificate has expired"), { code: "CERT_HAS_EXPIRED" }),
    });
    expect(classifyFetchError(tls)).toMatchObject({ kind: "tls", retryable: false });
  });
});

describe("sourceFetch", () => {
  it("shows the cause and the URL when the connection is refused, and does not retry it", async () => {
    const f = failingFetch(refuse());
    const error = (await sourceFetch("https://primesrc.me/api/v1/l?key=abc", {}, { fetchImpl: f.fetchImpl, ...noWait, ...quiet }).catch(
      (e: unknown) => e,
    )) as Error;

    expect(f.calls()).toBe(1);
    expect(error.message).toContain("https://primesrc.me/api/v1/l?key=abc");
    expect(error.message).toContain("the connection was refused");
    expect(error.message).toContain("ECONNREFUSED");
    expect(error.message).toMatch(/1 attempt\(s\) in \d+ ms/);
    // The next step tells the user what to do about it.
    expect(error.message).toContain("WEB_DL_SOURCE_URL");
    expect(error.message).not.toBe("fetch failed");
  });

  it("retries a timeout with a short backoff, then reports it", async () => {
    const f = failingFetch(timeoutError());
    const error = (await sourceFetch("https://primesrc.me/api/v1/s?imdb=tt0241527", {}, { fetchImpl: f.fetchImpl, ...noWait, ...quiet }).catch(
      (e: unknown) => e,
    )) as Error;

    expect(f.calls()).toBe(3);
    expect(error.message).toContain("the request timed out");
    expect(error.message).toContain("3 attempt(s)");
    expect(error.message).toContain("https://primesrc.me/api/v1/s?imdb=tt0241527");
  });

  it("never retries a 404", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    const out = await sourceFetch("https://primesrc.me/api/v1/l?key=gone", {}, { fetchImpl, ...noWait, ...quiet });

    expect(calls).toBe(1);
    expect(out.response.status).toBe(404);
    expect(out.attempts).toBe(1);
  });

  it("retries a 503 and then returns the answer", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return calls === 1 ? new Response("busy", { status: 503 }) : new Response('{"servers":[]}', { status: 200 });
    }) as typeof fetch;
    const out = await sourceFetch("https://primesrc.me/api/v1/s?imdb=tt1", {}, { fetchImpl, ...noWait, ...quiet });

    expect(calls).toBe(2);
    expect(out.response.status).toBe(200);
    expect(out.attempts).toBe(2);
  });

  it("logs the same detail to the server log for docker logs", async () => {
    const lines: string[] = [];
    const f = failingFetch(refuse());
    await sourceFetch("https://primesrc.me/api/v1/l?key=abc", {}, { fetchImpl: f.fetchImpl, ...noWait, log: (line) => lines.push(line) }).catch(
      () => {},
    );
    const last = lines.at(-1) ?? "";
    expect(last).toContain("[webdl]");
    expect(last).toContain("https://primesrc.me/api/v1/l?key=abc");
    expect(last).toContain("ECONNREFUSED");
  });
});

describe("proxyForSource", () => {
  it("reads the same proxy variables the browser path uses", () => {
    expect(proxyForSource("https://primesrc.me/api/v1")).toBeUndefined();
    vi.stubEnv("WEB_DL_PROXY", "http://user:pass@proxy.local:8080");
    expect(proxyForSource("https://primesrc.me/api/v1")).toBe("http://user:pass@proxy.local:8080");
    vi.stubEnv("WEB_DL_PROXY_PRIMESRC_ME", "http://only-source:8080");
    expect(proxyForSource("https://primesrc.me/api/v1")).toBe("http://only-source:8080");
  });
});

describe("describeRequestFailure", () => {
  it("turns any error into URL, cause and next step", () => {
    const text = describeRequestFailure({
      what: "Source request",
      url: "https://primesrc.me/api/v1/s?imdb=tt0241527",
      error: new TypeError("fetch failed"),
    });
    expect(text).toContain("https://primesrc.me/api/v1/s?imdb=tt0241527");
    expect(text).toContain("the request failed");
    expect(text.length).toBeGreaterThan("fetch failed".length);
  });
});
