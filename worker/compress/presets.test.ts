import { describe, expect, it } from "vitest";
import { buildCompressArgs, COMPRESS_PRESETS, COMPRESS_PRESET_IDS, isCompressPreset, targetHeightFor } from "./presets";

describe("compression presets", () => {
  it("offers 480p, 720p and 1080p with 720p as the default choice", () => {
    expect(COMPRESS_PRESET_IDS).toEqual(["480p", "720p", "1080p"]);
    expect(COMPRESS_PRESETS["480p"].height).toBe(480);
    expect(COMPRESS_PRESETS["720p"].height).toBe(720);
    expect(COMPRESS_PRESETS["1080p"].height).toBe(1080);
    expect(isCompressPreset("720p")).toBe(true);
    expect(isCompressPreset("360p")).toBe(false);
  });

  it("caps the target height at the source height and keeps it even", () => {
    expect(targetHeightFor("720p", 1080)).toBe(720);
    expect(targetHeightFor("1080p", 720)).toBe(720);
    expect(targetHeightFor("480p", 360)).toBe(360);
    expect(targetHeightFor("720p", 361)).toBe(360);
  });

  it("builds FFmpeg arguments for video, good audio and Matroska output", () => {
    const args = buildCompressArgs({
      inputPath: "/media/Up (2009).mkv",
      outputPath: "/media/Up (2009).compressed-720p.mkv",
      preset: "720p",
      sourceHeight: 1080,
      hasAudio: true,
    });
    expect(args).toContain("-i");
    expect(args[args.indexOf("-i") + 1]).toBe("/media/Up (2009).mkv");
    expect(args[args.indexOf("-vf") + 1]).toBe("scale=-2:720");
    expect(args[args.indexOf("-c:v") + 1]).toBe("libx264");
    expect(args[args.indexOf("-crf") + 1]).toBe("23");
    expect(args[args.indexOf("-maxrate") + 1]).toBe("2500k");
    expect(args[args.indexOf("-c:a") + 1]).toBe("aac");
    expect(args[args.indexOf("-b:a") + 1]).toBe("192k");
    expect(args[args.indexOf("-f") + 1]).toBe("matroska");
    expect(args[args.length - 1]).toBe("/media/Up (2009).compressed-720p.mkv");
  });

  it("uses the preset height and omits audio flags for a silent source", () => {
    const args = buildCompressArgs({
      inputPath: "/media/silent.mp4",
      outputPath: "/media/silent-480.mkv",
      preset: "480p",
      sourceHeight: 1080,
      hasAudio: false,
    });
    expect(args[args.indexOf("-vf") + 1]).toBe("scale=-2:480");
    expect(args[args.indexOf("-crf") + 1]).toBe("24");
    expect(args).toContain("-an");
    expect(args).not.toContain("-c:a");
  });
});
