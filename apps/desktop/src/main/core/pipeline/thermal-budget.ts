import type { Op } from "@pond/schema/db";
import type { ThermalState } from "../../../shared/machine-pace";
import {
  MAX_BACKGROUND_INFLIGHT,
  PER_OP_CONCURRENCY,
} from "./reconciler-config";

export interface ThermalBackgroundBudget {
  backgroundCap: number;
  opCap: (op: Op) => number;
}

const FAIR_OP_CAPS: Partial<Record<Op, number>> = {
  harvest_metadata: 2,
  fetch_blobs: 2,
  capture_tweet: 1,
  render_text_cover: 1,
  ensure_poster: 1,
  fetch_video_ytdlp: 1,
  fetch_avatar: 2,
  finalize: 2,
};

const SERIOUS_OP_CAPS: Partial<Record<Op, number>> = {
  harvest_metadata: 1,
  fetch_blobs: 1,
  capture_tweet: 1,
  render_text_cover: 1,
  archive_page: 0,
  ensure_poster: 1,
  fetch_video_ytdlp: 1,
  fetch_avatar: 1,
  finalize: 1,
};

/** Scales background ingest concurrency smoothly with macOS thermal state while leaving interactive saves untouched. */
export function effectiveBackgroundBudget(
  thermal: ThermalState,
): ThermalBackgroundBudget {
  if (thermal === "critical") {
    return {
      backgroundCap: 0,
      opCap: () => 0,
    };
  }
  if (thermal === "serious") {
    return {
      backgroundCap: 1,
      opCap: (op) => Math.min(PER_OP_CONCURRENCY[op], SERIOUS_OP_CAPS[op] ?? 1),
    };
  }
  if (thermal === "fair") {
    return {
      backgroundCap: Math.min(3, MAX_BACKGROUND_INFLIGHT),
      opCap: (op) =>
        Math.min(
          PER_OP_CONCURRENCY[op],
          FAIR_OP_CAPS[op] ?? PER_OP_CONCURRENCY[op],
        ),
    };
  }
  return {
    backgroundCap: MAX_BACKGROUND_INFLIGHT,
    opCap: (op) => PER_OP_CONCURRENCY[op],
  };
}
