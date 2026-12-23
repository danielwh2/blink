/**
 * Decides which Chromium network subresources a hidden harvest window may skip.
 * Data/list walks only need HTML, scripts, stylesheets, and API responses — skipping
 * full-res images, video/audio streams, webfonts, and telemetry beacons keeps hidden
 * Chromium renderers cool and lean without affecting DOM scraping or GraphQL hooks.
 */
export type HarvestMediaMode = "minimal" | "item" | "screenshot" | "archive";

const SESSION_ROTATION_RE =
  /^https?:\/\/accounts\.(?:youtube|google)\.com\/RotateCookies/i;

/** Bot/challenge interstitials may inspect their own assets, so never cancel them. */
const CHALLENGE_URL_RE =
  /(?:challenges\.cloudflare\.com|arkoselabs\.com|funcaptcha\.com|recaptcha|hcaptcha|turnstile|\/\.within\.website)/i;

const MINIMAL_BLOCKED_TYPES = new Set([
  "media",
  "font",
  "image",
  "ping",
  "cspReport",
]);

const ITEM_BLOCKED_TYPES = new Set(["media", "font", "ping", "cspReport"]);

const SCREENSHOT_BLOCKED_TYPES = new Set(["media", "ping", "cspReport"]);

export function isSessionRotationUrl(url: string): boolean {
  return SESSION_ROTATION_RE.test(url);
}

export function shouldCancelHarvestRequest(args: {
  url: string;
  resourceType: string;
  mode: HarvestMediaMode | undefined;
}): boolean {
  if (isSessionRotationUrl(args.url)) return true;
  if (!args.mode || args.mode === "archive") return false;
  if (CHALLENGE_URL_RE.test(args.url)) return false;
  if (args.mode === "minimal") {
    return MINIMAL_BLOCKED_TYPES.has(args.resourceType);
  }
  if (args.mode === "item") {
    return ITEM_BLOCKED_TYPES.has(args.resourceType);
  }
  return SCREENSHOT_BLOCKED_TYPES.has(args.resourceType);
}
