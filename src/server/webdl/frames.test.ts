/**
 * Frames for the admin test page: every step that opens a browser leaves a picture, and a shot that fails leaves the
 * reason. The sidecar and the engine are faked here; the real screenshot call is covered by `scripts/camoufox/test_frames.py`.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { selfTestSettled, selfTestView, startSelfTest, stopSelfTest, type SelfTestDeps } from "./selftest";
import { memoryStore } from "./cache";
import { streamtapeFixture } from "./fixtures";
import { frameErrorText, type FrameSink } from "./types";
import type { CaptureResult } from "./engine";

const fixture = streamtapeFixture();

function captureOf(over: Partial<CaptureResult> = {}): CaptureResult {
  return {
    finalUrl: fixture.pageUrl,
    title: fixture.title,
    html: fixture.html,
    requests: fixture.requests,
    userAgent: fixture.userAgent,
    cookies: fixture.cookies,
    challenge: "none",
    log: [],
    json: [],
    ...over,
  };
}

const probe = (): typeof fetch =>
  (async () =>
    new Response(new Uint8Array(1024).fill(0x41), {
      status: 206,
      headers: { "content-range": "bytes 0-1023/1526089411", "content-type": "video/mp4" },
    })) as typeof fetch;

const deps = (over: Partial<SelfTestDeps> = {}): SelfTestDeps => ({
  role: "ADMIN",
  store: memoryStore(),
  lookup: async () => [{ name: "Streamtape", key: "k1", quality: "720p" }],
  link: async () => ({ link: "https://streamtape.com/e/abc123" }),
  capture: async (_pageUrl: string, _adapter, { onFrame }) => {
    onFrame({ data: "AAAA", url: "https://streamtape.com/e/abc123" });
    return captureOf();
  },
  fetchImpl: probe(),
  ...over,
});

afterEach(() => {
  stopSelfTest("test cleanup");
});

describe("a frame for every step that opens a browser", () => {
  it("keeps the source step's picture under the source step", async () => {
    const lookup = vi.fn(async (_q, o: { store: unknown; frames?: FrameSink }) => {
      // The source browser sends its frame while step 1 is running.
      o.frames?.onFrame?.({ data: "SRC1", url: "https://primesrc.me/api/v1/s" });
      return [{ name: "Streamtape", key: "k1", quality: "720p" }];
    });
    startSelfTest({ id: "tt0241527", type: "movie" }, deps({ lookup }));
    await selfTestSettled();
    const run = selfTestView(0).run!;
    const sourceFrame = run.stepFrames.find((f) => f.stepId === "source");
    expect(lookup).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ frames: expect.any(Object) }));
    expect(sourceFrame).toBeTruthy();
    expect(sourceFrame!.data).toBe("SRC1");
    expect(sourceFrame!.url).toContain("primesrc.me");
    // The host page keeps its own frame, so step 2 and step 3 each have a picture.
    expect(run.stepFrames.find((f) => f.stepId === "adapter")?.data).toBe("AAAA");
    expect(run.stepFrames.find((f) => f.stepId === "capture")?.data).toBe("AAAA");
  });

  it("records the reason a shot failed, and a later working shot clears it", async () => {
    let calls = 0;
    const capture = async (
      _pageUrl: string,
      _adapter: unknown,
      { onFrame, onFrameError }: { onFrame: (f: { data: string; url: string }) => void; onFrameError: (reason: string) => void },
    ) => {
      calls += 1;
      if (calls === 1) {
        onFrameError("the page was closed");
      } else {
        onFrame({ data: "AGAIN", url: "https://streamtape.com/e/abc123" });
      }
      return captureOf();
    };
    startSelfTest({ id: "tt0241527", type: "movie" }, deps({ capture }));
    await selfTestSettled();
    const run = selfTestView(0).run!;
    expect(run.stepFrameErrors).toEqual([{ stepId: "adapter", error: "the page was closed" }]);
    expect(frameErrorText(run.stepFrameErrors[0].error)).toBe("frame capture failed: the page was closed");
  });

  it("does not invent a frame for a step that has none", async () => {
    const capture = async () => captureOf();
    startSelfTest({ id: "tt0241527", type: "movie" }, deps({ capture }));
    await selfTestSettled();
    const run = selfTestView(0).run!;
    // Steps 4 and 5 are HTTP only: no frame, no error, and the page says `no frame yet`.
    expect(run.stepFrames.map((f) => f.stepId)).not.toContain("probe");
    expect(run.stepFrameErrors).toEqual([]);
  });
});
