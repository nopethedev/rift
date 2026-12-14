/**
 * The token path's health check, against a real loopback server. No internet: every server here is on 127.0.0.1, and the
 * four answers the downloader must survive are all covered — healthy, HTTP 500, nothing listening, and a service that
 * accepts the request and never answers.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { solverHealth, solverLine, solverOff, solverPort, solverTimeoutMs, solverUrl, type SolverHealth } from "./solver";

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

/** One loopback server, answering `/health` with `handler`. Returns its base URL. */
async function serve(handler: (request: IncomingMessage, answer: ServerResponse) => void): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const json = (answer: ServerResponse, code: number, body: unknown) => {
  const data = JSON.stringify(body);
  answer.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(data) });
  answer.end(data);
};

describe("the solver service's address", () => {
  it("uses EZ_SOLVER_URL when it is set, else loopback on EZ_SOLVER_PORT", () => {
    expect(solverUrl({ EZ_SOLVER_URL: "http://solver.internal:9000/" })).toBe("http://solver.internal:9000");
    expect(solverUrl({})).toBe("http://127.0.0.1:8191");
    expect(solverUrl({ EZ_SOLVER_PORT: "9200" })).toBe("http://127.0.0.1:9200");
    // A port that is not a port falls back to the service's own default.
    expect(solverPort({ EZ_SOLVER_PORT: "nope" })).toBe(8191);
    expect(solverPort({ EZ_SOLVER_PORT: "70000" })).toBe(8191);
  });

  it("is turned off only by the exact value off, and clamps the health timeout", () => {
    expect(solverOff({ WEB_DL_SOLVER: "off" })).toBe(true);
    expect(solverOff({ WEB_DL_SOLVER: " OFF " })).toBe(true);
    expect(solverOff({ WEB_DL_SOLVER: "on" })).toBe(false);
    expect(solverOff({})).toBe(false);
    expect(solverTimeoutMs({})).toBe(2000);
    expect(solverTimeoutMs({ EZ_SOLVER_HEALTH_S: "5" })).toBe(5000);
    expect(solverTimeoutMs({ EZ_SOLVER_HEALTH_S: "600" })).toBe(10_000);
  });
});

describe("ask the service how it is", () => {
  it("reads a healthy service and its counts", async () => {
    const url = await serve((request, answer) => {
      if (request.url === "/health") json(answer, 200, { status: "ok", active: 0, queued: 0 });
      else json(answer, 404, { error: "not found" });
    });
    const health = await solverHealth({ url });
    expect(health).toMatchObject({ ok: true, kind: "ok", status: "ok", active: 0, queued: 0 });
    expect(health.detail).toBe("healthy (0 solving, 0 queued)");
    expect(solverLine(health, url)).toBe(`solver: healthy (0 solving, 0 queued) at ${url}`);
  });

  it("keeps the service's own words when it answers HTTP 500", async () => {
    const url = await serve((_request, answer) =>
      json(answer, 500, { error: "Cloudflare Turnstile error 110200: Domain not authorized for this sitekey" }),
    );
    const health = await solverHealth({ url });
    expect(health.ok).toBe(false);
    expect(health.kind).toBe("error");
    expect(health.detail).toContain("HTTP 500");
    expect(health.detail).toContain("110200");
    expect(solverLine(health, url)).toBe(
      "solver: the service answered HTTP 500: Cloudflare Turnstile error 110200: Domain not authorized for this sitekey",
    );
  });

  it("names a service that is not running", async () => {
    const url = await serve((_request, answer) => json(answer, 200, { status: "ok" }));
    // Take the port away: the next call gets the same address, with nothing listening on it.
    const server = servers.pop();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    const health = await solverHealth({ url, timeoutMs: 1000 });
    expect(health.ok).toBe(false);
    expect(health.kind).toBe("down");
    expect(health.detail).toMatch(/connection refused|nothing is listening/);
    expect(solverLine(health, url)).toMatch(new RegExp(`^solver: not answering at ${url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(`));
  });

  it("cuts off a service that never answers", async () => {
    const url = await serve(() => {
      // Never answer: the request must be aborted, not waited on.
    });
    const started = Date.now();
    const health = await solverHealth({ url, timeoutMs: 300 });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(health.ok).toBe(false);
    expect(health.kind).toBe("down");
    expect(health.detail).toBe("the request timed out after 0.3 s");
    expect(solverLine(health, url)).toBe(`solver: not answering at ${url} (the request timed out after 0.3 s)`);
  });

  it("never throws, whatever the service does", async () => {
    const bodies: Array<(answer: ServerResponse) => void> = [
      (answer) => json(answer, 200, { status: "starting" }),
      (answer) => answer.end("this is not JSON"),
      (answer) => json(answer, 503, {}),
      // The connection is dropped mid-request: the client must read that as "down", not as a throw.
      (answer) => answer.destroy(),
    ];
    for (const body of bodies) {
      const url = await serve((_request, answer) => body(answer));
      const health = await solverHealth({ url, timeoutMs: 1000 });
      expect(health.ok).toBe(false);
      expect(typeof health.detail).toBe("string");
      expect(health.detail.length).toBeGreaterThan(0);
      expect(solverLine(health, url).startsWith("solver: ")).toBe(true);
    }
  });

  it("says the token path is off when WEB_DL_SOLVER says so, without asking the service", async () => {
    const saved = process.env.WEB_DL_SOLVER;
    process.env.WEB_DL_SOLVER = "off";
    try {
      const health: SolverHealth = await solverHealth({ url: "http://127.0.0.1:1", timeoutMs: 200 });
      expect(health).toMatchObject({ ok: false, kind: "off" });
      expect(solverLine(health)).toBe("solver: turned off (WEB_DL_SOLVER=off)");
    } finally {
      if (saved === undefined) delete process.env.WEB_DL_SOLVER;
      else process.env.WEB_DL_SOLVER = saved;
    }
  });
});
