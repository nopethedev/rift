/**
 * The durable state beside the temp files: written and read back, cookie values never on disk, and a cancelled job is
 * not offered to the startup scan.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listUnfinished, readState, redactedHeaders, removeState, stateFileFor, writeState, type TransferState } from "./resume";

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "webdl-state-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const make = (over: Partial<TransferState> = {}): TransferState => ({
  version: 1,
  jobId: "abc",
  pageUrl: "https://streamtape.com/v/x",
  url: "https://cdn.test/v.mp4",
  total: 40,
  connections: 4,
  segments: [10, 10, 10, 10],
  temp: path.join(dir, "abc.part"),
  final: path.join(dir, "abc.mkv"),
  headers: { Referer: "https://streamtape.com/", Cookie: "a=secret" },
  status: "running",
  createdAt: "2026-12-11T15:00:00.000Z",
  updatedAt: "2026-12-11T15:00:00.000Z",
  ...over,
});

describe("resume state", () => {
  it("writes and reads the state back, and never stores a cookie value", async () => {
    const file = stateFileFor(path.join(dir, "abc.part"));
    expect(path.basename(file)).toBe("abc.state.json");
    const state = make({ headers: redactedHeaders({ Referer: "https://x/", Cookie: "sid=very-secret" }) });
    await writeState(file, state);
    const raw = await readFile(file, "utf8");
    expect(raw).not.toContain("very-secret");
    expect(raw).toContain("\"Cookie\": \"[redacted]\"");
    const back = await readState(file);
    expect(back).toMatchObject({ jobId: "abc", total: 40, connections: 4, segments: [10, 10, 10, 10] });
    expect((back?.updatedAt ?? "") >= "2026-12-11T15:00:00.000Z").toBe(true);
  });

  it("lists only running jobs with bytes, and ignores a cancelled one", async () => {
    await writeState(stateFileFor(path.join(dir, "a.part")), make({ jobId: "a" }));
    await writeState(stateFileFor(path.join(dir, "b.part")), make({ jobId: "b", status: "cancelled" }));
    await writeState(stateFileFor(path.join(dir, "c.part")), make({ jobId: "c", segments: [0, 0, 0, 0] }));
    await writeState(stateFileFor(path.join(dir, "d.part")), make({ jobId: "d", status: "done" }));

    const found = await listUnfinished(dir);
    expect(found.map((s) => s.jobId)).toEqual(["a"]);
  });

  it("reads a broken or missing file as null", async () => {
    const file = path.join(dir, "bad.state.json");
    await writeFile(file, "{not json");
    expect(await readState(file)).toBeNull();
    expect(await readState(path.join(dir, "nope.state.json"))).toBeNull();
    await removeState(file);
    expect(await readState(file)).toBeNull();
  });
});
