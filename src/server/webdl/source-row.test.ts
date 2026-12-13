/**
 * A download row must never ask the source for a link without a live browser of its own.
 *
 * The sources layer can clear a challenge and retry, but only a session the row keeps open lets the owner's click reach
 * that page. These tests keep one way in: `linkFromSourceRow`, which refuses to run without a live session, and the only
 * call to `primesrcProvider.link` in the manager.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { linkFromSourceRow, rowErrorText, type RowSourceLive } from "./manager";
import { WebdlError } from "./types";

const MANAGER = readFileSync(path.join(process.cwd(), "src", "server", "webdl", "manager.ts"), "utf8");

describe("a source call from a row", () => {
  it("refuses to start without the row's live session", async () => {
    // A caller that forgot the session must fail loudly, never run the source call one-shot and leave the owner with a
    // failed row and no frame.
    const without = {} as RowSourceLive;
    const error = await linkFromSourceRow("abc", without).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WebdlError);
    expect((error as WebdlError).code).toBe("source-no-session");
    expect((error as Error).message).toContain("needs its live session");
  });

  it("is the only way a ROW asks for the link", () => {
    const calls = [...MANAGER.matchAll(/primesrcProvider\.link\(/g)];
    const rowStart = MANAGER.indexOf("if (needsResolve) {");
    // A row never calls the provider itself: every call after the row starts would be one without a live session.
    const inRow = calls.filter((c) => (c.index ?? 0) > rowStart);
    expect(inRow).toHaveLength(0);
    // The one call in the row helper carries the session, the waiting card and the frames.
    const helper = MANAGER.slice(
      MANAGER.indexOf("export async function linkFromSourceRow("),
      MANAGER.indexOf("export async function fromIdForAdmin("),
    );
    expect([...helper.matchAll(/primesrcProvider\.link\(/g)]).toHaveLength(1);
    expect(helper).toContain("session: live.session");
    expect(helper).toContain("onHandoff: live.onHandoff");
    // The admin test mode may still ask without a row; that path never becomes a download row.
    expect(calls.length).toBe(2);
  });

  it("starts a row from a source key, in that row's browser", () => {
    // A start with `source` creates the row first and resolves through the same live session as a pasted page.
    expect(MANAGER).toContain("source?: { key: string; gosUrl?: string | null }");
    expect(MANAGER).toContain("const r = input.source");
    expect(MANAGER).toContain("linkFromSourceRow(input.source!.key, { ...shared, ...liveFrames }, input.source!.gosUrl)");
    // The row's magnet keeps the real page once the source answers, so a resume opens it.
    expect(MANAGER).toContain("magnet: data.magnet");
  });

  it("names the source host in the row when its saved click was used", () => {
    // The row says the saved SOURCE click ran and the page cleared, in the owner's words.
    expect(MANAGER).toContain("if (link.calibrationUsed) calibrationNote = SOURCE_CLICK_CLEARED;");
  });

  it("points a stalled source row at Calibrations, like a host page", () => {
    const timeout = rowErrorText("challenge: unsolved after 120 s — no click came");
    expect(timeout.endsWith("open Calibrations to fix this host")).toBe(true);
    expect(rowErrorText("challenge: unsolved after 25 s: the source's link page stayed behind a Cloudflare challenge.")).toContain(
      "open Calibrations to fix this host",
    );
  });
});
