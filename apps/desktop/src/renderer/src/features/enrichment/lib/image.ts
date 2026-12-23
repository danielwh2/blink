import type { RawImage } from "@huggingface/transformers";
import { pickPrimaryUnit } from "@/features/saves/media";
import type { Save } from "@/features/saves/types";

/** On-device vision models downsample inputs well below 1024 px, so decoding a cached thumbnail avoids pulling multi-megapixel originals into the renderer heap. */
const ENRICHMENT_IMAGE_WIDTH = 1024;

function sizedPondUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (
      parsed.protocol !== "pond:" ||
      parsed.searchParams.has("w") ||
      parsed.searchParams.has("tw") ||
      parsed.searchParams.has("preview")
    ) {
      return rawUrl;
    }
    parsed.searchParams.set("w", String(ENRICHMENT_IMAGE_WIDTH));
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

export function representativeImageUrl(save: Save): string | null {
  const unit = pickPrimaryUnit(save);
  if (!unit) return null;
  return unit.isVideo ? (unit.posterUrl ?? null) : unit.url;
}

/** img crossOrigin is rejected for the pond:// scheme, so fetch the bytes and hand the Blob to transformers.js. */
export async function loadImage(url: string): Promise<RawImage> {
  const candidate = sizedPondUrl(url);
  let res = await fetch(candidate);
  if (!res.ok && candidate !== url) {
    res = await fetch(url);
  }
  if (!res.ok) throw new Error(`fetch failed (${res.status}) for ${url}`);
  const { RawImage } = await import("@huggingface/transformers");
  return RawImage.fromBlob(await res.blob());
}
