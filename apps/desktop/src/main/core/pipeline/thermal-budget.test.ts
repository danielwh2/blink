import { describe, expect, it } from "vitest";
import {
  MAX_BACKGROUND_INFLIGHT,
  PER_OP_CONCURRENCY,
} from "./reconciler-config";
import { effectiveBackgroundBudget } from "./thermal-budget";

describe("effectiveBackgroundBudget", () => {
  it("preserves full concurrency when nominal or unknown", () => {
    for (const state of ["nominal", "unknown"] as const) {
      const budget = effectiveBackgroundBudget(state);
      expect(budget.backgroundCap).toBe(MAX_BACKGROUND_INFLIGHT);
      expect(budget.opCap("harvest_metadata")).toBe(
        PER_OP_CONCURRENCY.harvest_metadata,
      );
      expect(budget.opCap("archive_page")).toBe(
        PER_OP_CONCURRENCY.archive_page,
      );
    }
  });

  it("throttles background concurrency under fair and serious heat, and pauses under critical", () => {
    const fair = effectiveBackgroundBudget("fair");
    expect(fair.backgroundCap).toBe(3);
    expect(fair.opCap("harvest_metadata")).toBe(2);
    expect(fair.opCap("fetch_video_ytdlp")).toBe(1);

    const serious = effectiveBackgroundBudget("serious");
    expect(serious.backgroundCap).toBe(1);
    expect(serious.opCap("archive_page")).toBe(0);
    expect(serious.opCap("fetch_blobs")).toBe(1);

    const critical = effectiveBackgroundBudget("critical");
    expect(critical.backgroundCap).toBe(0);
    expect(critical.opCap("harvest_metadata")).toBe(0);
  });
});
