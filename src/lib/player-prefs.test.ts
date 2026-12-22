import { describe, expect, it } from "vitest";
import { langKey, pickAudio, pickSubtitle } from "./player-prefs";

describe("langKey", () => {
  it("treats the spellings of a language as one", () => {
    expect(new Set(["en", "eng", "en-US", "EN"].map(langKey))).toEqual(new Set(["en"]));
    expect(langKey(undefined)).toBe("");
    expect(langKey("not a tag!")).toBe("not a tag!");
  });
});

describe("pickSubtitle", () => {
  const tracks = [{ label: "English", language: "eng", isDefault: true }, { label: "English (SDH)", language: "eng" }, { label: "Español", language: "spa" }, { label: "sub.srt" }];
  it("uses the default until something was picked", () => {
    expect(pickSubtitle(tracks, undefined)).toBe(0);
    expect(pickSubtitle(tracks.slice(1), undefined)).toBe(-1);
  });
  it("stays off after switching subtitles off", () => expect(pickSubtitle(tracks, { off: true })).toBe(-1));
  it("finds the same track, then the same language", () => {
    expect(pickSubtitle(tracks, { language: "en", label: "English (SDH)" })).toBe(1);
    expect(pickSubtitle(tracks, { language: "es", label: "Spanish" })).toBe(2);
    expect(pickSubtitle(tracks, { label: "sub.srt" })).toBe(3);
  });
  it("falls back to the default when the language is missing", () => expect(pickSubtitle(tracks, { language: "de", label: "Deutsch" })).toBe(0));
});

describe("pickAudio", () => {
  const tracks = [{ language: "jpn" }, { language: "eng", default: true }, { language: "eng" }];
  it("picks the remembered language, else the default", () => {
    expect(pickAudio(tracks, undefined)).toBe(1);
    expect(pickAudio(tracks, "ja")).toBe(0);
    expect(pickAudio(tracks, "en")).toBe(1); // the default already matches
    expect(pickAudio(tracks, "fr")).toBe(1);
    expect(pickAudio([], "fr")).toBe(0);
  });
});
