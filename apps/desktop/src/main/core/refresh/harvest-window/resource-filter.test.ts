import { describe, expect, it } from "vitest";
import { shouldCancelHarvestRequest } from "./resource-filter";

describe("shouldCancelHarvestRequest", () => {
  it("always blocks Google and YouTube session cookie rotation regardless of mode", () => {
    for (const mode of [
      undefined,
      "minimal",
      "item",
      "screenshot",
      "archive",
    ] as const) {
      expect(
        shouldCancelHarvestRequest({
          url: "https://accounts.youtube.com/RotateCookies?foo=1",
          resourceType: "xhr",
          mode,
        }),
      ).toBe(true);
      expect(
        shouldCancelHarvestRequest({
          url: "https://accounts.google.com/RotateCookies",
          resourceType: "fetch",
          mode,
        }),
      ).toBe(true);
    }
  });

  it("blocks images, media, fonts, and pings in minimal list-walk mode while keeping scripts, CSS, and XHR", () => {
    expect(
      shouldCancelHarvestRequest({
        url: "https://pbs.twimg.com/media/abc.jpg",
        resourceType: "image",
        mode: "minimal",
      }),
    ).toBe(true);
    expect(
      shouldCancelHarvestRequest({
        url: "https://video.twimg.com/ext_tw_video/1.m3u8",
        resourceType: "media",
        mode: "minimal",
      }),
    ).toBe(true);
    expect(
      shouldCancelHarvestRequest({
        url: "https://abs.twimg.com/fonts/chirp.woff2",
        resourceType: "font",
        mode: "minimal",
      }),
    ).toBe(true);
    expect(
      shouldCancelHarvestRequest({
        url: "https://x.com/i/api/graphql/123/Bookmarks",
        resourceType: "xhr",
        mode: "minimal",
      }),
    ).toBe(false);
    expect(
      shouldCancelHarvestRequest({
        url: "https://abs.twimg.com/responsive-web/main.js",
        resourceType: "script",
        mode: "minimal",
      }),
    ).toBe(false);
  });

  it("keeps images in item mode and images+fonts in screenshot mode, and allows everything in archive mode", () => {
    expect(
      shouldCancelHarvestRequest({
        url: "https://pbs.twimg.com/media/abc.jpg",
        resourceType: "image",
        mode: "item",
      }),
    ).toBe(false);
    expect(
      shouldCancelHarvestRequest({
        url: "https://abs.twimg.com/fonts/chirp.woff2",
        resourceType: "font",
        mode: "item",
      }),
    ).toBe(true);
    expect(
      shouldCancelHarvestRequest({
        url: "https://abs.twimg.com/fonts/chirp.woff2",
        resourceType: "font",
        mode: "screenshot",
      }),
    ).toBe(false);
    expect(
      shouldCancelHarvestRequest({
        url: "https://video.twimg.com/1.mp4",
        resourceType: "media",
        mode: "screenshot",
      }),
    ).toBe(true);
    expect(
      shouldCancelHarvestRequest({
        url: "https://video.twimg.com/1.mp4",
        resourceType: "media",
        mode: "archive",
      }),
    ).toBe(false);
  });

  it("never cancels bot-challenge or captcha assets", () => {
    expect(
      shouldCancelHarvestRequest({
        url: "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/img.png",
        resourceType: "image",
        mode: "minimal",
      }),
    ).toBe(false);
  });
});
