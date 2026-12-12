/**
 * The words and the status a real job shows while it waits for the owner's click. The browser side is proven with the
 * fixture host; this keeps the row lines and the active-status list honest without a browser or a database.
 */
import { describe, expect, it } from "vitest";
import { HOST_ACTIVE_STATUSES, handoffNotes, pageHost } from "./manager";

describe("the waiting row of a real job", () => {
  it("is active: the job still owns the browser, so nothing treats the row as finished", () => {
    expect(HOST_ACTIVE_STATUSES).toContain("waiting");
    expect([...HOST_ACTIVE_STATUSES]).toEqual(["queued", "downloading", "metadata", "waiting"]);
  });

  it("says where it waits, which page, and how long is left", () => {
    expect(handoffNotes.waiting("streamtape.com", 96)).toBe("waiting for your click · streamtape.com · 96 s left");
    expect(handoffNotes.waiting("127.0.0.1", 0)).toBe("waiting for your click · 127.0.0.1 · 0 s left");
    expect(pageHost("http://127.0.0.1:8899/v/abc?gate=1")).toBe("127.0.0.1");
    expect(pageHost("not a url")).toBe("not a url");
  });

  it("says the click cleared it, in whole seconds", () => {
    expect(handoffNotes.cleared(31)).toBe("cleared by hand after 31 s");
    expect(handoffNotes.cleared(30.6)).toBe("cleared by hand after 31 s");
  });

  it("says a click did not clear the page, and keeps the browser's own reason", () => {
    expect(handoffNotes.rejected()).toBe("the page did not clear after that click");
    expect(handoffNotes.rejected("the page cleared but the player asked for no file")).toBe(
      "the page cleared but the player asked for no file",
    );
  });

  it("fails the row with the time it waited when nobody clicks", () => {
    expect(handoffNotes.noClick(120)).toBe("challenge: unsolved after 120 s — no click came");
  });
});
