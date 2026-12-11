/**
 * The waiting line and the panel rules: slot count, creation order, duplicate ids, the boot sweep and the labels the
 * Downloads page shows. No database, no files, no timers.
 */
import { describe, expect, it } from "vitest";
import { JobQueue, hostPanelState, isReusableStatus, maxJobsFrom, planSweep } from "./queue";

describe("maxJobsFrom", () => {
  it("defaults to 2, accepts 1 and up, and never returns 0", () => {
    expect(maxJobsFrom(undefined)).toBe(2);
    expect(maxJobsFrom("")).toBe(2);
    expect(maxJobsFrom("2")).toBe(2);
    expect(maxJobsFrom("5")).toBe(5);
    expect(maxJobsFrom("0")).toBe(2);
    expect(maxJobsFrom("abc")).toBe(2);
    expect(maxJobsFrom("1.9")).toBe(1);
  });
});

describe("JobQueue", () => {
  it("starts the first two at once and waits for the third in creation order", () => {
    const q = new JobQueue(2);
    expect(q.add("a")).toBe(true);
    expect(q.add("b")).toBe(true);
    expect(q.add("c")).toBe(false);
    expect(q.add("d")).toBe(false);
    expect(q.size).toBe(2);
    expect(q.waitingIds).toEqual(["c", "d"]);
    expect(q.position("c")).toBe(1);
    expect(q.position("d")).toBe(2);
  });

  it("releases a slot to the next in line only", () => {
    const q = new JobQueue(2);
    q.add("a");
    q.add("b");
    q.add("c");
    q.add("d");
    q.finish("a");
    expect(q.size).toBe(1);
    expect(q.next()).toBe("c");
    expect(q.size).toBe(2);
    expect(q.next()).toBeNull();
    q.finish("b");
    expect(q.next()).toBe("d");
  });

  it("does not add the same id twice", () => {
    const q = new JobQueue(2);
    expect(q.add("a")).toBe(true);
    expect(q.add("a")).toBe(true);
    expect(q.size).toBe(1);
    q.add("b");
    q.add("c");
    expect(q.add("c")).toBe(false);
    expect(q.waitingIds).toEqual(["c"]);
  });

  it("removes a waiting or running id, and promotes early", () => {
    const q = new JobQueue(1);
    q.add("a");
    q.add("b");
    q.add("c");
    expect(q.promote("c")).toBe(true);
    expect(q.waitingIds).toEqual(["b"]);
    q.remove("c");
    expect(q.size).toBe(1); // "a" still holds the only slot
    expect(q.next()).toBeNull();
    q.finish("a");
    expect(q.next()).toBe("b");
    expect(q.promote("nope")).toBe(false);
  });

  it("knows which rows are the same job", () => {
    expect(["queued", "downloading", "metadata"].every(isReusableStatus)).toBe(true);
    expect(isReusableStatus("interrupted")).toBe(false);
    expect(isReusableStatus("error")).toBe(false);
  });
});

describe("planSweep", () => {
  it("marks rows left active with nothing to continue, and deletes orphan states", () => {
    const plan = planSweep({
      rows: [
        { id: "a", status: "downloading" },
        { id: "b", status: "queued" },
        { id: "c", status: "downloading" },
        { id: "d", status: "imported" },
        { id: "e", status: "downloading" },
      ],
      states: [
        { jobId: "c", temp: "/tmp/c.part" },
        { jobId: "gone", temp: "/tmp/gone.part" },
      ],
    });
    expect(plan.interrupt.sort()).toEqual(["a", "b", "e"]);
    expect(plan.resumable).toEqual(["c"]);
    expect(plan.orphanStates).toEqual(["/tmp/gone.part"]);
    expect(plan.staleStates).toEqual([]);
  });

  it("deletes a state file whose row already ended", () => {
    const plan = planSweep({
      rows: [{ id: "a", status: "error" }],
      states: [{ jobId: "a", temp: "/tmp/a.part" }],
    });
    expect(plan.staleStates).toEqual(["/tmp/a.part"]);
    expect(plan.resumable).toEqual([]);
    expect(plan.interrupt).toEqual([]);
  });

  it("leaves a live transfer alone", () => {
    const plan = planSweep({ rows: [{ id: "a", status: "downloading" }], states: [], live: ["a"] });
    expect(plan.interrupt).toEqual([]);
  });
});

describe("hostPanelState", () => {
  it("maps each status to the label the page shows", () => {
    expect(hostPanelState({ status: "queued", progress: 0 }, 0).label).toBe("queued");
    expect(hostPanelState({ status: "downloading", progress: 0.42 }, 1_500_000).label).toBe("running");
    expect(hostPanelState({ status: "interrupted", progress: 0.3 }, 0).label).toBe("interrupted");
    expect(hostPanelState({ status: "imported", progress: 1 }, 0).label).toBe("done");
    expect(hostPanelState({ status: "error", progress: 0.1 }, 0).label).toBe("failed");
    expect(hostPanelState({ status: "metadata", progress: 0 }, 0).label).toBe("running");
  });

  it("shows percent and speed, and decides the buttons", () => {
    const running = hostPanelState({ status: "downloading", progress: 1.4 }, 2_400_000);
    expect(running.percent).toBe(1);
    expect(running.speed).toBe(2_400_000);
    expect(running.canCancel).toBe(true);
    expect(running.needsResume).toBe(false);
    expect(hostPanelState({ status: "interrupted", progress: 0.5 }, 0).needsResume).toBe(true);
    expect(hostPanelState({ status: "imported", progress: 1 }, 0).canCancel).toBe(false);
  });
});
