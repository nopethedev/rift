import { describe, expect, it } from "vitest";
import { joinSession, leaveSession, sessionRestarted } from "./hls-viewers";

describe("hls viewers", () => {
  it("stops a session only when the last viewer leaves", () => {
    joinSession("a", "v1"); joinSession("a", "v2"); joinSession("a", "v2");
    expect(leaveSession("a", "v1")).toBe(false);
    expect(leaveSession("a", "v1")).toBe(false); // leaving twice changes nothing
    expect(leaveSession("a", "stranger")).toBe(false);
    expect(leaveSession("a", "v2")).toBe(true);
    expect(leaveSession("a", "v2")).toBe(false);
  });
  it("forgets viewers of a session that no longer existed on the worker", () => {
    joinSession("b", "crashed", 100);
    joinSession("b", "new", 200);
    sessionRestarted("b", 200);
    expect(leaveSession("b", "new")).toBe(true);
  });
});
