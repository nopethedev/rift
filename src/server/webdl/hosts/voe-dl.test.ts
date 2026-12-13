import { afterEach, describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import path from "node:path";
import { writeFile, rm } from "node:fs/promises";
import {
  forgetVoeDlCommit,
  parseVoeDlOutput,
  pinnedVoeDlCommit,
  voeDlArgs,
  voeDlAttempt,
  voeDlTag,
  type VoeDlRun,
  type VoeDlRunner,
} from "./voe-dl";

const SHA = "1f2e3d4c5b6a79887766554433221100aabbccdd";
const MP4 = "https://dl.voe.test/e/abc/1080.mp4?token=xyz&expiry=1700000000";
const HLS = "https://dl.voe.test/e/abc/master.m3u8?token=xyz";

const run = (o: Partial<VoeDlRun>): VoeDlRun => ({ code: 0, stdout: "", stderr: "", timedOut: false, ...o });
const runner = (o: Partial<VoeDlRun> | Error): VoeDlRunner => async () => {
  if (o instanceof Error) throw o;
  return run(o);
};

describe("voe-dl output", () => {
  it("takes the direct MP4 the piped tool prints, and its query string", () => {
    expect(parseVoeDlOutput(`${MP4}\n`)).toEqual({ url: MP4, kind: "mp4" });
  });

  it("prefers the MP4 over an HLS master when it prints both", () => {
    expect(parseVoeDlOutput(`resolving…\n${HLS}\n${MP4}\n`)?.kind).toBe("mp4");
    expect(parseVoeDlOutput(`${MP4}\n${HLS}\n`)?.url).toBe(MP4);
  });

  it("reads an HLS master on its own", () => {
    expect(parseVoeDlOutput(`downloading\n${HLS}`)).toEqual({ url: HLS, kind: "hls" });
  });

  it("finds nothing in output that holds no video URL", () => {
    expect(parseVoeDlOutput("")).toBeNull();
    expect(parseVoeDlOutput("ERROR: player settings not found")).toBeNull();
    expect(parseVoeDlOutput("https://voe.sx/e/notavideo")).toBeNull();
  });

  it("runs the documented command in the Camoufox Python", () => {
    expect(voeDlArgs("https://voe.sx/e/abc")).toEqual(["-m", "voe_dl", "-u", "https://voe.sx/e/abc"]);
  });
});

describe("one voe-dl attempt", () => {
  it("names the pinned commit and the link kind", async () => {
    const attempt = await voeDlAttempt("https://voe.sx/e/abc", { runner: runner({ stdout: `${MP4}\n` }), commit: SHA });
    expect(attempt.link).toEqual({ url: MP4, kind: "mp4" });
    expect(attempt.note).toBe(`voe-dl ${SHA.slice(0, 7)} gave the direct MP4`);
    expect(attempt.commit).toBe(SHA);
  });

  it("says a non-zero exit, with the tool's own reason", async () => {
    const attempt = await voeDlAttempt("https://voe.sx/e/abc", {
      runner: runner({ code: 1, stderr: "requests.exceptions.HTTPError: 404 Client Error" }),
      commit: SHA,
    });
    expect(attempt.link).toBeNull();
    expect(attempt.note).toBe(`voe-dl ${SHA.slice(0, 7)} exited 1: requests.exceptions.HTTPError: 404 Client Error`);
  });

  it("says a timeout and gives no link", async () => {
    const attempt = await voeDlAttempt("https://voe.sx/e/abc", {
      runner: runner({ timedOut: true, code: null }),
      commit: SHA,
      timeoutMs: 12_000,
    });
    expect(attempt.link).toBeNull();
    expect(attempt.note).toBe(`voe-dl ${SHA.slice(0, 7)} timed out after 12 s`);
  });

  it("says a tool that never started, so a build without it falls back in plain words", async () => {
    const attempt = await voeDlAttempt("https://voe.sx/e/abc", {
      runner: runner({ code: null, stderr: "spawn /opt/camoufox/bin/python ENOENT" }),
      commit: null,
    });
    expect(attempt.link).toBeNull();
    expect(attempt.note).toBe("voe-dl is not installed here: spawn /opt/camoufox/bin/python ENOENT");
  });

  it("says garbage output instead of guessing a URL", async () => {
    const attempt = await voeDlAttempt("https://voe.sx/e/abc", { runner: runner({ stdout: "Downloading 12%\n" }), commit: SHA });
    expect(attempt.link).toBeNull();
    expect(attempt.note).toBe(`voe-dl ${SHA.slice(0, 7)} printed no video link`);
  });

  it("never throws when the runner itself throws", async () => {
    const attempt = await voeDlAttempt("https://voe.sx/e/abc", { runner: runner(new Error("EPIPE")), commit: SHA });
    expect(attempt.link).toBeNull();
    expect(attempt.note).toContain("could not run");
  });

  it("prints a short tag for a row", () => {
    expect(voeDlTag(SHA)).toBe(`voe-dl ${SHA.slice(0, 7)}`);
    expect(voeDlTag(null)).toBe("voe-dl");
  });
});

describe("the pinned commit", () => {
  const file = path.join(tmpdir(), `rift-voe-dl-${process.pid}.txt`);
  const previous = process.env.VOE_DL_COMMIT_FILE;

  afterEach(async () => {
    forgetVoeDlCommit();
    if (previous === undefined) delete process.env.VOE_DL_COMMIT_FILE;
    else process.env.VOE_DL_COMMIT_FILE = previous;
    await rm(file, { force: true });
  });

  it("reads the sha the build wrote", async () => {
    await writeFile(file, `${SHA}\n`);
    process.env.VOE_DL_COMMIT_FILE = file;
    forgetVoeDlCommit();
    expect(await pinnedVoeDlCommit()).toBe(SHA);
  });

  it("is null without the file, and does not pretend a version", async () => {
    process.env.VOE_DL_COMMIT_FILE = path.join(tmpdir(), `rift-voe-dl-missing-${process.pid}`);
    forgetVoeDlCommit();
    expect(await pinnedVoeDlCommit()).toBeNull();
  });
});

describe("the Docker build installs it", () => {
  it("pins a commit, labels it, and fails loudly without a network", async () => {
    const { readFile } = await import("node:fs/promises");
    const dockerfile = await readFile(path.join(process.cwd(), "docker/webdl/Dockerfile"), "utf8");
    expect(dockerfile).toContain("ARG VOE_DL_COMMIT=");
    expect(dockerfile).toContain("org.rift.voe-dl.commit");
    expect(dockerfile).toContain("https://api.github.com/repos/p4ul17/voe-dl/commits/main");
    expect(dockerfile).toContain("codeload.github.com/p4ul17/voe-dl/tar.gz/");
    expect(dockerfile).toContain("/opt/voe-dl/COMMIT");
    // An install that does not import is a build failure too: voe-dl silences stdout when it is a pipe, so `-h` proves
    // nothing about its dependencies.
    expect(dockerfile).toContain("import voe_dl.cli, voe_dl.downloader, voe_dl.piping");
    // A failed download or install must stop the build, not warn.
    expect(dockerfile).toMatch(/could not (fetch|download|install) .*voe-dl[\s\S]{0,80}exit 1/i);
    expect(dockerfile).not.toMatch(/voe-dl[\s\S]{0,200}\|\| echo/i);
  });
});
