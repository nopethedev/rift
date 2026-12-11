import { describe, expect, it } from "vitest";
import { headedDisplayError, headlessFrom } from "./engine";

describe("WEB_DL_HEADLESS parsing", () => {
  it("stays headless when the value is missing or not `false`", () => {
    expect(headlessFrom(undefined)).toBe(true);
    expect(headlessFrom("")).toBe(true);
    expect(headlessFrom("true")).toBe(true);
    expect(headlessFrom("0")).toBe(true);
    expect(headlessFrom("no")).toBe(true);
  });

  it("opens a window only for `false`, in any case and with spaces", () => {
    expect(headlessFrom("false")).toBe(false);
    expect(headlessFrom("FALSE")).toBe(false);
    expect(headlessFrom("  False  ")).toBe(false);
  });
});

describe("headed run without a display", () => {
  it("says nothing when the run is headless", () => {
    expect(headedDisplayError(true, {}, "linux")).toBeNull();
  });

  it("says nothing when DISPLAY or WAYLAND_DISPLAY is set", () => {
    expect(headedDisplayError(false, { DISPLAY: ":99" }, "linux")).toBeNull();
    expect(headedDisplayError(false, { WAYLAND_DISPLAY: "wayland-1" }, "linux")).toBeNull();
  });

  it("gives one clear sentence on Linux with no display", () => {
    expect(headedDisplayError(false, {}, "linux")).toBe(
      "A headed browser needs a display: set DISPLAY (a desktop session or Xvfb) or run with WEB_DL_HEADLESS=true.",
    );
  });

  it("never asks for a display on Windows or macOS", () => {
    expect(headedDisplayError(false, {}, "win32")).toBeNull();
    expect(headedDisplayError(false, {}, "darwin")).toBeNull();
  });
});
