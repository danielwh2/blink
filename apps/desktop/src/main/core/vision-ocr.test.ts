import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createVisionOcrClient } from "./vision-ocr";
import type { VisionOcrProcess } from "./vision-ocr";

const RequestSchema = z.object({ id: z.number(), path: z.string() });

class FakeOcrProcess extends EventEmitter implements VisionOcrProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;
  exitCode: number | null = null;
  killCount = 0;

  constructor(responder: (req: { id: number; path: string }) => string | null) {
    super();
    let buf = "";
    this.stdin.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let idx = buf.indexOf("\n");
      while (idx !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        const req = RequestSchema.parse(JSON.parse(line));
        const reply = responder(req);
        if (reply !== null) this.stdout.write(`${reply}\n`);
        idx = buf.indexOf("\n");
      }
    });
  }

  kill(): boolean {
    this.killCount += 1;
    this.killed = true;
    this.exitCode = 0;
    this.emit("close", 0);
    return true;
  }
}

describe("createVisionOcrClient", () => {
  it("returns unavailable on non-macOS or when helper binary is missing", async () => {
    let spawned = 0;
    const nonMac = createVisionOcrClient({
      platform: "linux",
      helperPath: () => "/bin/pond-vision-ocr",
      spawnHelper: () => {
        spawned += 1;
        return new FakeOcrProcess(() => null);
      },
    });
    expect(nonMac.available()).toBe(false);
    await expect(nonMac.recognize("/tmp/a.png")).resolves.toEqual({
      ok: false,
      reason: "unavailable",
    });

    const missing = createVisionOcrClient({
      platform: "darwin",
      helperPath: () => null,
      spawnHelper: () => {
        spawned += 1;
        return new FakeOcrProcess(() => null);
      },
    });
    expect(missing.available()).toBe(false);
    await expect(missing.recognize("/tmp/a.png")).resolves.toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(spawned).toBe(0);
  });

  it("reuses one persistent helper across sequential OCR requests and trims text", async () => {
    const fake = new FakeOcrProcess((req) =>
      JSON.stringify({
        id: req.id,
        ok: true,
        text: `  OCR for ${req.path}  `,
      }),
    );
    let spawnCount = 0;
    const client = createVisionOcrClient({
      platform: "darwin",
      helperPath: () => "/bin/pond-vision-ocr",
      spawnHelper: () => {
        spawnCount += 1;
        return fake;
      },
      idleExitMs: 60_000,
    });

    const [first, second] = await Promise.all([
      client.recognize("/tmp/one.png"),
      client.recognize("/tmp/two.png"),
    ]);

    expect(spawnCount).toBe(1);
    expect(first).toEqual({ ok: true, text: "OCR for /tmp/one.png" });
    expect(second).toEqual({ ok: true, text: "OCR for /tmp/two.png" });
    client.dispose();
    expect(fake.killCount).toBe(1);
  });

  it("maps missing/unsupported errors and recovers cleanly after a timeout", async () => {
    let calls = 0;
    const client = createVisionOcrClient({
      platform: "darwin",
      helperPath: () => "/bin/pond-vision-ocr",
      spawnHelper: () => {
        calls += 1;
        if (calls === 1) {
          return new FakeOcrProcess(() => null);
        }
        return new FakeOcrProcess((req) =>
          JSON.stringify({ id: req.id, ok: false, reason: "missing" }),
        );
      },
      requestTimeoutMs: 40,
    });

    await expect(client.recognize("/tmp/stuck.png")).resolves.toEqual({
      ok: false,
      reason: "timeout",
    });
    await expect(client.recognize("/tmp/gone.png")).resolves.toEqual({
      ok: false,
      reason: "missing",
    });
    expect(calls).toBe(2);
    client.dispose();
  });
});
