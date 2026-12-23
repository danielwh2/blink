import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createNativeKitClient } from "./native-kit";
import type { NativeKitProcess } from "./native-kit";

class FakeProcess extends EventEmitter implements NativeKitProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;
  exitCode: number | null = null;
  readonly written: Array<string> = [];

  constructor() {
    super();
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk: string) => {
      this.written.push(chunk);
    });
  }

  kill(): boolean {
    this.killed = true;
    this.exitCode = 0;
    this.emit("close", 0);
    return true;
  }

  emitLine(obj: {
    v?: number;
    id?: string | number;
    result?: Record<string, number | boolean | string>;
    error?: string;
  }): void {
    this.stdout.write(`${JSON.stringify(obj)}\n`);
  }
}

describe("createNativeKitClient", () => {
  it("returns unavailable on non-darwin platforms without spawning", async () => {
    const spawnHelper = vi.fn();
    const client = createNativeKitClient({
      platform: "linux",
      helperPath: () => "/fake/bnk",
      spawnHelper,
    });

    expect(client.isAvailable()).toBe(false);
    const res = await client.call(
      "media_probe",
      { path: "/a.mp4" },
      z.object({}),
    );
    expect(res).toEqual({ ok: false, reason: "unavailable" });
    expect(spawnHelper).not.toHaveBeenCalled();
  });

  it("multiplexes concurrent v2 responses out of order by id", async () => {
    const proc = new FakeProcess();
    const client = createNativeKitClient({
      platform: "darwin",
      helperPath: () => "/fake/bnk",
      spawnHelper: () => proc,
    });

    const Schema = z.object({ value: z.number() });
    const first = client.call("preview_evaluate", { tabId: "a" }, Schema);
    const second = client.call("preview_evaluate", { tabId: "b" }, Schema);

    // Reply to request #2 before #1 to prove out-of-order multiplexing works.
    proc.emitLine({ v: 2, id: "2", result: { value: 20 } });
    proc.emitLine({ v: 2, id: "1", result: { value: 10 } });

    expect(await second).toEqual({ ok: true, data: { value: 20 } });
    expect(await first).toEqual({ ok: true, data: { value: 10 } });
    client.dispose();
  });

  it("propagates tool-level error responses cleanly", async () => {
    const proc = new FakeProcess();
    const client = createNativeKitClient({
      platform: "darwin",
      helperPath: () => "/fake/bnk",
      spawnHelper: () => proc,
    });

    const pending = client.call(
      "media_probe",
      { path: "/missing.mp4" },
      z.object({}),
    );
    proc.emitLine({ v: 2, id: "1", error: "File not found" });

    expect(await pending).toEqual({
      ok: false,
      reason: "error",
      message: "File not found",
    });
    client.dispose();
  });

  it("honors AbortSignal cancellation without crashing subsequent calls", async () => {
    const proc = new FakeProcess();
    const client = createNativeKitClient({
      platform: "darwin",
      helperPath: () => "/fake/bnk",
      spawnHelper: () => proc,
    });

    const controller = new AbortController();
    const aborted = client.call(
      "preview_open",
      { url: "https://example.org/" },
      z.object({}),
      { signal: controller.signal },
    );
    controller.abort();
    expect(await aborted).toEqual({ ok: false, reason: "aborted" });

    const next = client.call(
      "preview_evaluate",
      { expression: "6 * 7" },
      z.object({ value: z.number() }),
    );
    proc.emitLine({ v: 2, id: "2", result: { value: 42 } });
    expect(await next).toEqual({ ok: true, data: { value: 42 } });
    client.dispose();
  });

  it("auto-disposes idle helper process after idleExitMs", async () => {
    vi.useFakeTimers();
    try {
      const proc = new FakeProcess();
      const client = createNativeKitClient({
        platform: "darwin",
        helperPath: () => "/fake/bnk",
        spawnHelper: () => proc,
        idleExitMs: 500,
      });

      const pending = client.call(
        "media_probe",
        { path: "/a.png" },
        z.object({ ok: z.boolean() }),
      );
      proc.emitLine({ v: 2, id: "1", result: { ok: true } });
      expect(await pending).toEqual({ ok: true, data: { ok: true } });
      expect(proc.killed).toBe(false);

      vi.advanceTimersByTime(500);
      expect(proc.killed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("live bundled bnk session", () => {
  const bundled = join(process.cwd(), "resources", "bin", "bnk");
  const canRun = process.platform === "darwin" && existsSync(bundled);
  let client: ReturnType<typeof createNativeKitClient> | null = null;

  beforeAll(() => {
    if (!canRun) return;
    client = createNativeKitClient({
      platform: "darwin",
      helperPath: () => bundled,
      spawnHelper: (bin) =>
        spawn(bin, ["session"], { stdio: ["pipe", "pipe", "pipe"] }),
    });
  });

  afterAll(() => {
    client?.dispose();
    client = null;
  });

  it("evaluates JS in an ephemeral background tab and closes cleanly", async () => {
    if (!client) return;
    const open = await client.call(
      "preview_open",
      { tabId: "vitest-check", url: "about:blank" },
      z.object({ tabId: z.string(), url: z.string() }),
    );
    expect(open.ok).toBe(true);

    const ev = await client.call(
      "preview_evaluate",
      { tabId: "vitest-check", expression: "6 * 7" },
      z.object({ value: z.number() }),
    );
    expect(ev).toEqual({ ok: true, data: { value: 42 } });

    const closed = await client.call(
      "preview_close",
      { tabId: "vitest-check" },
      z.object({ closed: z.string() }),
    );
    expect(closed).toEqual({ ok: true, data: { closed: "vitest-check" } });
  });
});
