/** Cancel and pause must leave no temp file, segment or state behind, and must not touch anything else in the folder. */
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeJobTemp, hasJobFiles } from "./cleanup";
import { stateFileFor } from "./resume";

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "webdl-clean-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("removeJobTemp", () => {
  it("removes the temp file, every segment, and the state file; other jobs keep theirs", async () => {
    const temp = path.join(dir, "job1.part");
    await writeFile(temp, "bytes");
    await writeFile(path.join(dir, "job1.part.part.0"), "range");
    await writeFile(path.join(dir, "job1.seg.0"), "segment");
    await writeFile(path.join(dir, "job1.seg.7"), "segment");
    await writeFile(stateFileFor(temp), JSON.stringify({ version: 1 }));
    await writeFile(path.join(dir, "job2.part"), "other");
    await writeFile(path.join(dir, "job2.seg.0"), "other");

    const result = await removeJobTemp({ temp });
    expect(result.removed.sort()).toEqual(["job1.part.part.0", "job1.seg.0", "job1.seg.7"]);
    expect((await readdir(dir)).sort()).toEqual(["job2.part", "job2.seg.0"]);
    await expect(readFile(stateFileFor(temp))).rejects.toThrow();
  });

  it("does not fail when the files are already gone", async () => {
    const result = await removeJobTemp({ temp: path.join(dir, "missing.part") });
    expect(result.removed).toEqual([]);
  });

  it("reports leftover files until every one of them is gone", async () => {
    const temp = path.join(dir, "job3.part");
    await writeFile(temp, "bytes");
    await writeFile(path.join(dir, "job3.part.part.0"), "range");
    expect(await hasJobFiles({ temp })).toBe(true);
    await removeJobTemp({ temp });
    expect(await hasJobFiles({ temp })).toBe(false);
  });
});
