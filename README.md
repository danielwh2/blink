<p align="center">
  <img src=".github/assets/blink-icon.png" width="96" height="96" alt="Blink icon" />
</p>

<h1 align="center">Blink</h1>

<p align="center">
  A quiet, fast local archive for everything you save across X, Pinterest, Instagram, YouTube, and the web.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/macOS-Apple%20Silicon-1f2126?style=flat-square" alt="macOS Apple Silicon" />
  <img src="https://img.shields.io/badge/local--first-SQLite-2c2f36?style=flat-square" alt="Local-first SQLite" />
  <img src="https://img.shields.io/badge/built%20on-Pond-2c2f36?style=flat-square" alt="Built on Pond" />
  <img src="https://img.shields.io/badge/license-MIT-2c2f36?style=flat-square" alt="MIT License" />
</p>

## Why Blink exists

First, full credit to [Raphael Salaja](https://github.com/raphaelsalaja). [Pond](https://github.com/raphaelsalaja/pond) is one of the best pieces of software I have used in years. The interface and local-first architecture are all his work, along with the native X sync that got me hooked in the first place. If you like what you see here, go check out upstream Pond and [support his work](https://github.com/sponsors/raphaelsalaja).

I forked Pond for one simple reason. While syncing my X bookmarks on an M4 Pro, the app sat at 4.2 GB of RAM and my laptop started running hot. I liked it too much to stop using it, so I wanted to see how quiet and fast I could make it on Apple Silicon without breaking what already works.

![Blink library view](.github/assets/library.webp)

## What changed so far

Physical memory dropped from **4.22 GB to 1.33 GB** on my M4 Pro, and background syncs stay cool.

- Moved OCR off Chromium WebGPU onto Apple Vision and the Neural Engine (64 ms warm, 0 MB when idle).
- Reused Main's ONNX runtime for text embeddings instead of loading a second model inside a Chromium worker.
- Trimmed hidden Chromium sync windows, capped native thread pools, and paused heavy indexing while a sync runs.
- Tightened keyword and hybrid vector search (`sqlite-vec` + weighted FTS5). On a 10k-save library, common keyword lookups dropped from ~3 ms to under 0.2 ms, and scoped hybrid search runs twice as fast.

## What I want to build next

Blink is my own playground on top of Pond's foundation. Here is where I want to take it:

- Faster, sharper AI search across everything I save, with clean hooks so my coding and design agents can query my bookmarks directly.
- Even lighter syncing across X, Pinterest, and web saves so the laptop never warms up.
- Small product and visual touches of my own, starting with Blink's icon and macOS app bundle.

## Run it locally

Needs Node.js 24, pnpm, and Xcode Command Line Tools on macOS.

```bash
pnpm install
pnpm --filter @pond/desktop build:vision-ocr
pnpm dev
```

## Credits

Built on [Pond](https://github.com/raphaelsalaja/pond) by [Raphael Salaja](https://github.com/raphaelsalaja) ([GitHub Sponsors](https://github.com/sponsors/raphaelsalaja) / [Buy Me a Coffee](https://buymeacoffee.com/raphaelsalaja)). Maintained as a standalone fork by [Daniel White](https://danielwhite.uk) under the [MIT license](LICENSE).
