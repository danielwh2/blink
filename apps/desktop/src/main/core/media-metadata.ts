import { execFile } from "node:child_process";
import { extname } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { ImageMetadata } from "./image-metadata";
import { probeMediaWithNativeKit } from "./native-kit";
import type { NativeKitMediaProbe } from "./native-kit";
import { binariesAvailable } from "./refresh/binaries";

const execFileAsync = promisify(execFile);
const ProcessErrorSchema = z.object({ stderr: z.string() });

export function parseFfmpegMetadata(output: string): ImageMetadata {
  const container = /Input #0,\s*([^,\s]+)/.exec(output)?.[1];
  const bitrate = /bitrate:\s*(\d+)\s*kb\/s/i.exec(output)?.[1];
  const videoCodec = /Video:\s*([^,\s]+)/i.exec(output)?.[1];
  const audioCodec = /Audio:\s*([^,\s]+)/i.exec(output)?.[1];
  const dimensions = /Video:[^\n]*?\b(\d{2,5})x(\d{2,5})\b/i.exec(output);
  let width = dimensions ? Number(dimensions[1]) : undefined;
  let height = dimensions ? Number(dimensions[2]) : undefined;
  const rotation =
    /rotation of (-?\d+(?:\.\d+)?)/i.exec(output) ??
    /rotate\s*:\s*(-?\d+)/i.exec(output);
  if (
    width !== undefined &&
    height !== undefined &&
    rotation &&
    Math.abs(Number(rotation[1])) % 180 === 90
  ) {
    [width, height] = [height, width];
  }
  const colorSpace =
    /\b(bt(?:601|709|2020)[a-z0-9-]*|smpte[a-z0-9-]+|iec61966[a-z0-9-]*)\b/i.exec(
      output,
    )?.[1];
  return {
    width,
    height,
    container,
    videoCodec,
    audioCodec,
    bitrate: bitrate ? Number(bitrate) * 1000 : undefined,
    colorSpace,
  };
}

export function normalizeNativeKitMetadata(
  probe: NativeKitMediaProbe,
  path: string,
): ImageMetadata {
  const ext = extname(path).replace(/^\./, "").toLowerCase() || undefined;
  if (probe.type === "video") {
    const codec = probe.codec?.trim().toLowerCase();
    const videoCodec =
      codec === "avc1"
        ? "h264"
        : codec === "hvc1" || codec === "hev1"
          ? "hevc"
          : codec || undefined;
    return {
      width: probe.width > 0 ? Math.round(probe.width) : undefined,
      height: probe.height > 0 ? Math.round(probe.height) : undefined,
      container: ext,
      videoCodec,
      audioCodec: (probe.audioTracks ?? 0) > 0 ? "aac" : undefined,
    };
  }
  return {
    width: probe.width > 0 ? Math.round(probe.width) : undefined,
    height: probe.height > 0 ? Math.round(probe.height) : undefined,
    container: ext ?? probe.format?.split(".").at(-1)?.toLowerCase(),
  };
}

export async function extractMediaMetadata(
  path: string,
): Promise<ImageMetadata> {
  const nativeProbe = await probeMediaWithNativeKit(path);
  if (nativeProbe && nativeProbe.width > 0 && nativeProbe.height > 0) {
    return normalizeNativeKitMetadata(nativeProbe, path);
  }
  const ffmpeg = binariesAvailable().ffmpeg;
  if (!ffmpeg) return {};
  try {
    await execFileAsync(ffmpeg, ["-hide_banner", "-i", path], {
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    return {};
  } catch (error) {
    const parsed = ProcessErrorSchema.safeParse(error);
    const output = parsed.success ? parsed.data.stderr : "";
    return parseFfmpegMetadata(output);
  }
}
