import { describe, expect, it } from "vitest";
import {
  normalizeNativeKitMetadata,
  parseFfmpegMetadata,
} from "./media-metadata";

describe("normalizeNativeKitMetadata", () => {
  it("normalizes video codec FourCC and dimensions from Blood Native Kit", () => {
    expect(
      normalizeNativeKitMetadata(
        {
          type: "video",
          width: 1920,
          height: 1080,
          duration: 12.5,
          fps: 30,
          codec: "avc1",
          audioTracks: 1,
        },
        "/tmp/motion.mp4",
      ),
    ).toEqual({
      width: 1920,
      height: 1080,
      container: "mp4",
      videoCodec: "h264",
      audioCodec: "aac",
    });

    expect(
      normalizeNativeKitMetadata(
        {
          type: "video",
          width: 1280,
          height: 720,
          codec: "hvc1",
          audioTracks: 0,
        },
        "/tmp/clip.mov",
      ),
    ).toEqual({
      width: 1280,
      height: 720,
      container: "mov",
      videoCodec: "hevc",
      audioCodec: undefined,
    });
  });

  it("normalizes image dimensions and container", () => {
    expect(
      normalizeNativeKitMetadata(
        {
          type: "image",
          width: 2400,
          height: 1600,
          frames: 1,
          format: "public.png",
        },
        "/tmp/shot.png",
      ),
    ).toEqual({
      width: 2400,
      height: 1600,
      container: "png",
    });
  });
});

describe("parseFfmpegMetadata", () => {
  it("reads container, codecs, bitrate, and color space", () => {
    const output = `
Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'clip.mp4':
  Duration: 00:00:10.00, start: 0.000000, bitrate: 1420 kb/s
  Stream #0:0: Video: h264 (High), yuv420p(tv, bt709), 1920x1080
  Stream #0:1: Audio: aac (LC), 48000 Hz, stereo
`;
    expect(parseFfmpegMetadata(output)).toEqual({
      width: 1920,
      height: 1080,
      container: "mov",
      videoCodec: "h264",
      audioCodec: "aac",
      bitrate: 1_420_000,
      colorSpace: "bt709",
    });
  });

  it("swaps dimensions for rotated video", () => {
    const output = `
Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'clip.mp4':
  Stream #0:0: Video: h264 (High), yuv420p(tv, bt709), 1920x1080
    Side data:
      displaymatrix: rotation of 90.00 degrees
`;
    expect(parseFfmpegMetadata(output)).toMatchObject({
      width: 1080,
      height: 1920,
    });
  });
});
