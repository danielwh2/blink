#!/usr/bin/env node
/** Compiles `pond-vision-ocr` into resources/bin for native macOS Vision OCR on the Apple Neural Engine. */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const source = resolve(root, "vision-ocr/main.swift");
const out = resolve(root, "resources/bin/pond-vision-ocr");

function skip(reason) {
  console.log(`[pond vision-ocr] skipped: ${reason}`);
  process.exit(0);
}

function fail(message) {
  console.error(`[pond vision-ocr] ${message}`);
  process.exit(1);
}

if (process.platform !== "darwin") skip("Vision OCR is macOS only");
const sdk = spawnSync("xcrun", ["--show-sdk-path"], { encoding: "utf8" });
if (sdk.status !== 0) {
  if (process.env.CI) fail("the macOS SDK is required");
  skip("the macOS SDK is not installed");
}

const work = mkdtempSync(join(tmpdir(), "pond-vision-ocr-"));
try {
  const slices = ["arm64", "x86_64"].map((arch) => {
    const slice = join(work, arch);
    const result = spawnSync(
      "xcrun",
      [
        "swiftc",
        "-O",
        "-target",
        `${arch}-apple-macos13.5`,
        "-framework",
        "Vision",
        "-framework",
        "ImageIO",
        source,
        "-o",
        slice,
      ],
      { stdio: "inherit" },
    );
    if (result.status !== 0) fail(`swiftc failed for ${arch}`);
    return slice;
  });
  mkdirSync(dirname(out), { recursive: true });
  const lipo = spawnSync("lipo", ["-create", ...slices, "-output", out], {
    stdio: "inherit",
  });
  if (lipo.status !== 0) fail("lipo failed");
  console.log(`[pond vision-ocr] built ${out}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
