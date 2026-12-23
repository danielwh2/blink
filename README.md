# Pond (performance fork)

This is a performance fork of [Pond](https://github.com/raphaelsalaja/pond) by [Raphael Salaja](https://github.com/raphaelsalaja), the local-first desktop app for saving posts, images, videos, links, and web pages from X, Pinterest, Instagram, Reddit, YouTube, Are.na, and [more](https://github.com/raphaelsalaja/pond/wiki/Supported-Sources).

I love using Pond, but stock `2.12.5` hit 4.22 GB of physical memory on my M4 Pro and got the laptop hot during X bookmark syncs. This fork makes no UI or UX changes. Every edit is under the hood to cut memory, quiet down background Chromium and WebGPU work, and speed up search.

![The Pond Library](.github/assets/library.webp)

## What changed

- **Native macOS Vision OCR.** Added a small Swift helper (`apps/desktop/vision-ocr/main.swift`) that runs `VNRecognizeTextRequest` on the Apple Neural Engine instead of loading Florence-2 into Chromium WebGPU. It exits to 0 MB after 2 minutes idle and falls back to Florence-2 on non-macOS systems.
- **Native text embeddings in Main.** Background text enrichment calls Main's existing `onnxruntime-node` `EmbeddingGemma-2` session instead of loading a second copy inside a Chromium WebGPU worker.
- **Smaller enrichment footprint.** Embedding loads stay text-only until media work needs vision or audio, model families dispose before switching, workers recycle every 32 runs, and enrichment images decode from 1024 px cached thumbnails instead of full-resolution originals.
- **Cooler background sync and Chromium windows.** Hidden harvest windows block unneeded subresources (video streams, webfonts, pings, and timeline images on list/API walks) while keeping scripts, CSS, API requests, and card screenshots intact. Active syncs and downloads pause enrichment, hidden browser concurrency caps at 2 (1 when macOS warms up), and background ingest scales down with macOS thermal state.
- **Faster, cleaner search.** Keyword search uses weighted FTS5 BM25 (prioritizing titles, tags, authors, and notes over URLs or OCR). Hybrid retrieval probes `sqlite-vec`'s B-tree rowids index, drops orthogonal vector noise when lexical hits match, caches query embeddings in a 64-entry LRU, and skips redundant scope queries.
- **Native thread and priority caps.** Capped `sharp`, `ffmpeg`, and `onnxruntime-node` thread pools, capped offscreen card rendering at 15 fps, lowered OS priority on `ffmpeg`, `yt-dlp`, and OCR child processes, and coalesced UI refetch bursts during sync.

## Measured results (Apple M4 Pro, 24 GB RAM)

| Metric | Stock `2.12.5` | This fork (`2.12.6-perf.2`) | Change |
| --- | ---: | ---: | ---: |
| Live total physical memory | 4,318 MB (4.22 GB) | 1,365 MB (1.33 GB) | 3.16x less (-2.95 GB) |
| GPU process memory | 2,180 MB | 533 MB (1.5% steady CPU) | 4.09x less |
| UI Renderer memory | 1,543 MB | 640 MB (8.7% steady CPU) | 2.41x less |
| Keyword search (10k saves, rare/medium/dense) | 3.01 / 3.14 / 4.04 ms | 0.03 / 0.20 / 1.27 ms | 94x / 16x / 3.2x faster |
| Scoped hybrid search (10k saves, `vec0` vs rowids) | 16.46 ms p50 | 7.99 ms p50 | 2.06x faster |
| Enrichment image decode (4K PNG vs 1024 px WebP) | 9.44 ms, 31.6 MB heap | 4.78 ms, 2.3 MB heap | 2.0x faster, 14x less heap |
| Sync UI reload storm (20 s stream) | 166 page / 111 count reloads | 26 / 26 reloads | 6.4x / 4.3x fewer |
| Native Vision OCR (warm, 1600x900) | Florence-2 in WebGPU | 63.9 ms p50 (0 MB WebGPU) | Offloaded to ANE |

Live stock memory was captured during an active X bookmark backfill; the fork capture ran post-launch with background hydration settled. All search, decode, OCR, and reload-storm numbers come from controlled A/B runs on the same machine.

## Build locally

Requires Node.js 24 and pnpm (plus Xcode Command Line Tools on macOS to compile `pond-vision-ocr`).

```bash
pnpm install
pnpm --filter @pond/desktop build:vision-ocr
pnpm dev
```

To package an Apple Silicon `.app` locally:

```bash
pnpm --filter @pond/desktop build
pnpm --filter @pond/desktop exec electron-builder --mac --arm64 --dir --publish never
```

## Upstream and credits

All product design, features, and original architecture belong to [raphaelsalaja/pond](https://github.com/raphaelsalaja/pond). See upstream for the [Wiki](https://github.com/raphaelsalaja/pond/wiki), [Responsible Use](https://pond.raphaelsalaja.com/responsible-use), official releases, and ways to support Raphael ([GitHub Sponsors](https://github.com/sponsors/raphaelsalaja), [Buy Me a Coffee](https://buymeacoffee.com/raphaelsalaja)).

Licensed under [MIT](LICENSE), same as upstream Pond.
