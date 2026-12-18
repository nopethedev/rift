// Compression presets and the FFmpeg argument builder. Pure functions: no I/O, easy to test.
import type { CompressPreset } from "../../shared/worker-protocol";

export interface CompressPresetSpec {
  id: CompressPreset;
  label: string;
  /** Target video height. The source is never upscaled above its own height. */
  height: number;
  crf: number;
  maxrateKbps: number;
  audioBitrateKbps: number;
}

export const COMPRESS_PRESETS: Record<CompressPreset, CompressPresetSpec> = {
  "480p": { id: "480p", label: "480p", height: 480, crf: 24, maxrateKbps: 1200, audioBitrateKbps: 192 },
  "720p": { id: "720p", label: "720p", height: 720, crf: 23, maxrateKbps: 2500, audioBitrateKbps: 192 },
  "1080p": { id: "1080p", label: "1080p", height: 1080, crf: 22, maxrateKbps: 5000, audioBitrateKbps: 192 },
};

export const COMPRESS_PRESET_IDS = Object.keys(COMPRESS_PRESETS) as CompressPreset[];

export function isCompressPreset(value: unknown): value is CompressPreset {
  return typeof value === "string" && value in COMPRESS_PRESETS;
}

/** Even target height, never above the source height (no upscaling). */
export function targetHeightFor(preset: CompressPreset, sourceHeight: number): number {
  const wanted = COMPRESS_PRESETS[preset].height;
  const capped = Math.min(wanted, Math.max(2, Math.floor(sourceHeight)));
  return Math.max(2, Math.floor(capped / 2) * 2);
}

export interface CompressArgsInput {
  inputPath: string;
  outputPath: string;
  preset: CompressPreset;
  sourceHeight: number;
  hasAudio: boolean;
}

/** FFmpeg arguments: H.264 video at the preset height, AAC 192k audio, Matroska output. */
export function buildCompressArgs(input: CompressArgsInput): string[] {
  const spec = COMPRESS_PRESETS[input.preset];
  const targetHeight = targetHeightFor(input.preset, input.sourceHeight);
  return [
    "-y",
    "-nostdin",
    "-hide_banner",
    "-loglevel",
    "error",
    "-progress",
    "pipe:1",
    "-nostats",
    "-i",
    input.inputPath,
    "-map",
    "0:v:0",
    ...(input.hasAudio ? ["-map", "0:a:0?"] : []),
    "-vf",
    `scale=-2:${targetHeight}`,
    "-c:v",
    "libx264",
    "-preset",
    "fast",
    "-crf",
    String(spec.crf),
    "-maxrate",
    `${spec.maxrateKbps}k`,
    "-bufsize",
    `${spec.maxrateKbps * 2}k`,
    "-pix_fmt",
    "yuv420p",
    ...(input.hasAudio ? ["-c:a", "aac", "-b:a", `${spec.audioBitrateKbps}k`] : ["-an"]),
    "-sn",
    "-dn",
    "-map_metadata",
    "-1",
    "-map_chapters",
    "-1",
    "-f",
    "matroska",
    input.outputPath,
  ];
}
