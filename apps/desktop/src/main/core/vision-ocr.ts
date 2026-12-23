/**
 * Persistent macOS Vision OCR client backed by `pond-vision-ocr` (`vision-ocr/main.swift`).
 * Keeps one tiny (~15 MB) helper alive across bursts so Apple Neural Engine OCR runs without
 * per-image process spawns, then exits after an idle window so memory returns to zero.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { constants as osConstants, setPriority } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { app } from "electron";
import log from "electron-log/main.js";
import { z } from "zod";

const HELPER = "pond-vision-ocr";
/** First request on a freshly spawned helper compiles Vision's CoreML/ANE graph (~13 s on macOS 27). */
const COLD_REQUEST_TIMEOUT_MS = 45_000;
const WARM_REQUEST_TIMEOUT_MS = 15_000;
/** Keep the helper warm across enrichment cooldown pauses so CoreML doesn't recompile mid-backlog. */
const IDLE_EXIT_MS = 120_000;
const DEFAULT_MAX_EDGE = 2048;

export type VisionOcrResult =
  | { ok: true; text: string }
  | {
      ok: false;
      reason:
        | "unavailable"
        | "missing"
        | "unsupported_media"
        | "timeout"
        | "failed";
    };

const ResponseSchema = z.object({
  id: z.number().nullable().optional(),
  ok: z.boolean(),
  text: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
});

interface PendingEntry {
  resolve: (result: VisionOcrResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface VisionOcrProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly killed: boolean;
  readonly exitCode: number | null;
  kill(): boolean;
  on(event: "error", listener: (error: Error) => void): this;
  on(event: "close", listener: (code: number | null) => void): this;
}

export interface VisionOcrPort {
  platform: NodeJS.Platform;
  helperPath: () => string | null;
  spawnHelper: (binaryPath: string) => VisionOcrProcess;
  idleExitMs?: number;
  requestTimeoutMs?: number;
}

function defaultHelperPath(): string | null {
  if (process.platform !== "darwin") return null;
  const candidates = app.isPackaged
    ? [join(process.resourcesPath, "bin", HELPER)]
    : [
        join(app.getAppPath(), "resources", "bin", HELPER),
        join(process.cwd(), "resources", "bin", HELPER),
      ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function defaultSpawnHelper(binaryPath: string): VisionOcrProcess {
  const child = spawn(binaryPath, ["--serve"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (child.pid !== undefined) {
    try {
      setPriority(child.pid, osConstants.priority.PRIORITY_BELOW_NORMAL);
    } catch {
      /** Best-effort priority hint so background OCR stays off foreground cores. */
    }
  }
  return child;
}

function normalizeFailureReason(
  reason: string | null | undefined,
): Extract<VisionOcrResult, { ok: false }>["reason"] {
  if (reason === "missing") return "missing";
  if (reason === "unsupported_media") return "unsupported_media";
  return "failed";
}

export function createVisionOcrClient(port: VisionOcrPort) {
  const idleExitMs = port.idleExitMs ?? IDLE_EXIT_MS;
  const coldRequestTimeoutMs = port.requestTimeoutMs ?? COLD_REQUEST_TIMEOUT_MS;
  const warmRequestTimeoutMs = port.requestTimeoutMs ?? WARM_REQUEST_TIMEOUT_MS;

  let child: VisionOcrProcess | null = null;
  let childWarmed = false;
  let stdoutBuffer = "";
  let nextId = 1;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const pending = new Map<number, PendingEntry>();
  let queue: Promise<unknown> = Promise.resolve();

  function clearIdleTimer(): void {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleExit(): void {
    clearIdleTimer();
    if (!child || pending.size > 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (pending.size === 0) dispose();
    }, idleExitMs);
    idleTimer.unref?.();
  }

  function failAll(
    reason: Extract<VisionOcrResult, { ok: false }>["reason"],
  ): void {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, reason });
    }
    pending.clear();
  }

  function handleLine(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let parsed: z.infer<typeof ResponseSchema>;
    try {
      parsed = ResponseSchema.parse(JSON.parse(trimmed));
    } catch {
      return;
    }
    const id = parsed.id;
    if (id === null || id === undefined) return;
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    clearTimeout(entry.timer);
    if (parsed.ok) {
      if (!childWarmed) {
        childWarmed = true;
        log.info("[pond vision-ocr] native Apple Vision OCR ready");
      }
      entry.resolve({ ok: true, text: (parsed.text ?? "").trim() });
    } else {
      entry.resolve({
        ok: false,
        reason: normalizeFailureReason(parsed.reason),
      });
    }
    scheduleIdleExit();
  }

  function ensureProcess(): VisionOcrProcess | null {
    if (port.platform !== "darwin") return null;
    if (child && !child.killed && child.exitCode === null) return child;
    const binary = port.helperPath();
    if (!binary) return null;
    stdoutBuffer = "";
    childWarmed = false;
    const spawned = port.spawnHelper(binary);
    spawned.stdout.on("data", (chunk: Buffer) => {
      stdoutBuffer += chunk.toString("utf8");
      let newlineIndex = stdoutBuffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = stdoutBuffer.slice(0, newlineIndex);
        stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
        handleLine(line);
        newlineIndex = stdoutBuffer.indexOf("\n");
      }
    });
    spawned.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (text) log.warn("[pond vision-ocr] helper stderr", text);
    });
    spawned.on("error", (error) => {
      log.warn("[pond vision-ocr] helper error", error);
      if (child === spawned) child = null;
      clearIdleTimer();
      failAll("failed");
    });
    spawned.on("close", () => {
      if (child === spawned) child = null;
      clearIdleTimer();
      failAll("failed");
    });
    child = spawned;
    return spawned;
  }

  function recognizeOnce(
    imagePath: string,
    maxEdge = DEFAULT_MAX_EDGE,
  ): Promise<VisionOcrResult> {
    clearIdleTimer();
    const proc = ensureProcess();
    if (!proc) return Promise.resolve({ ok: false, reason: "unavailable" });
    const id = nextId++;
    const timeoutMs = childWarmed ? warmRequestTimeoutMs : coldRequestTimeoutMs;
    return new Promise<VisionOcrResult>((resolve) => {
      const timer = setTimeout(() => {
        if (!pending.delete(id)) return;
        dispose();
        resolve({ ok: false, reason: "timeout" });
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, timer });
      try {
        proc.stdin.write(
          `${JSON.stringify({ id, path: imagePath, maxEdge })}\n`,
        );
      } catch {
        pending.delete(id);
        clearTimeout(timer);
        dispose();
        resolve({ ok: false, reason: "failed" });
      }
    });
  }

  function recognize(
    imagePath: string,
    maxEdge = DEFAULT_MAX_EDGE,
  ): Promise<VisionOcrResult> {
    if (port.platform !== "darwin") {
      return Promise.resolve({ ok: false, reason: "unavailable" });
    }
    const run = queue.then(() => recognizeOnce(imagePath, maxEdge));
    queue = run.catch(() => undefined);
    return run;
  }

  function available(): boolean {
    return port.platform === "darwin" && port.helperPath() !== null;
  }

  function dispose(): void {
    clearIdleTimer();
    const current = child;
    child = null;
    childWarmed = false;
    stdoutBuffer = "";
    failAll("failed");
    if (!current) return;
    try {
      current.stdin.end();
    } catch {
      /** stdin may already be closed. */
    }
    try {
      current.kill();
    } catch {
      /** Process may already have exited. */
    }
  }

  return { available, recognize, dispose };
}

const visionOcr = createVisionOcrClient({
  platform: process.platform,
  helperPath: defaultHelperPath,
  spawnHelper: defaultSpawnHelper,
});

export const visionOcrAvailable = visionOcr.available;
export const recognizeImageTextNative = visionOcr.recognize;
export const disposeVisionOcr = visionOcr.dispose;
