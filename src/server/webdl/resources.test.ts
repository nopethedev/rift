/**
 * The box the browser must fit in.
 *
 * The owner's VPS killed a headed Camoufox with SIGKILL in the middle of a source call: the container was too small, and
 * the row only said "the browser did not finish". These tests keep the numbers and the exact sentence, so the same box
 * fails at once, in words that name the fix, instead of after two dead browsers.
 */
import { describe, expect, it } from "vitest";
import { boxProblem, boxSummary, browserNeed, readBoxSize } from "./resources";
import { browserConcurrencyFrom } from "./queue";

describe("the container size check", () => {
  it("names a 512 MB box with a 64 MB /dev/shm in one sentence, with the fix", () => {
    const text = boxProblem({ memoryMb: 512, shmMb: 64 }, false);
    expect(text).toBe(
      "container too small: memory 512 MB, /dev/shm 64 MB — a headed browser needs about 1.5 GB and --shm-size=1g. Run with --shm-size=1g --memory=2g",
    );
  });

  it("passes a box that can hold one browser", () => {
    expect(boxProblem({ memoryMb: 2048, shmMb: 1024 }, false)).toBeNull();
    expect(boxProblem({ memoryMb: 1600, shmMb: 512 }, false)).toBeNull();
  });

  it("fails on a small /dev/shm even with memory to spare", () => {
    // The Docker default is 64 MB: the browser starts, then dies when it needs shared surfaces.
    expect(boxProblem({ memoryMb: 4096, shmMb: 64 }, false)).toContain("/dev/shm 64 MB");
  });

  it("asks a headless browser for less, and does not need the large /dev/shm", () => {
    expect(browserNeed(true).memoryMb).toBeLessThan(browserNeed(false).memoryMb);
    // A headless browser in a 64 MB shm still runs: only the headed case needs --shm-size.
    expect(boxProblem({ memoryMb: 1200, shmMb: 64 }, true)).toBeNull();
    expect(boxProblem({ memoryMb: 700, shmMb: 64 }, true)).toContain("container too small: memory 700 MB");
  });

  it("says unknown, never zero, when a limit cannot be read", () => {
    const text = boxProblem({ memoryMb: null, shmMb: null }, false);
    expect(text).toBeNull();
    expect(boxSummary({ memoryMb: null, shmMb: null }, true)).toContain("memory unknown MB");
  });

  it("reads this container's own numbers", () => {
    const size = readBoxSize();
    // Either a real number or null: never a zero that would look like a limit.
    expect(size.memoryMb === null || size.memoryMb > 0).toBe(true);
    expect(size.shmMb === null || size.shmMb > 0).toBe(true);
  });
});

describe("browsers at once", () => {
  it("is one by default, and never more than four", () => {
    expect(browserConcurrencyFrom(undefined)).toBe(1);
    expect(browserConcurrencyFrom("2")).toBe(2);
    expect(browserConcurrencyFrom("9")).toBe(4);
    expect(browserConcurrencyFrom("nonsense")).toBe(1);
  });
});
