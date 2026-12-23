/**
 * Persistent macOS Blood Native Kit (`bnk`) client.
 * Speaks the v2 multiplexed JSON-lines `bnk session` protocol so background WebKit
 * page renders and Apple Silicon VideoToolbox/AVFoundation/ImageIO media calls share
 * one tiny (~444 KB) helper process that auto-exits to 0 MB after an idle window.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { constants as osConstants, setPriority } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
// oxlint-disable-next-line import/no-namespace -- queue workers load an `electron` module without `app`, so a named import would fail to link there
import * as electron from "electron";
import log from "electron-log/main.js";
import { z } from "zod";

const electronApp: typeof electron.app | undefined = electron.app;

export const NATIVE_KIT_PATH_ENV = "BLINK_NATIVE_KIT_PATH";

const HELPER = "bnk";
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const TRANSCODE_TIMEOUT_MS = 10 * 60_000;
const IDLE_EXIT_MS = 120_000;
const WEB_RENDER_SETTLE_MS = 1200;

const SessionEnvelopeSchema = z.object({
  v: z.number().optional(),
  id: z.union([z.string(), z.number()]).optional(),
  result: z.unknown().optional(),
  error: z.string().optional(),
});

const MediaProbeVideoSchema = z.object({
  type: z.literal("video"),
  width: z.number(),
  height: z.number(),
  duration: z.number().optional(),
  fps: z.number().optional(),
  codec: z.string().optional(),
  audioTracks: z.number().optional(),
});

const MediaProbeImageSchema = z.object({
  type: z.literal("image"),
  width: z.number(),
  height: z.number(),
  frames: z.number().optional(),
  format: z.string().optional(),
});

export const NativeKitMediaProbeSchema = z.discriminatedUnion("type", [
  MediaProbeVideoSchema,
  MediaProbeImageSchema,
]);
export type NativeKitMediaProbe = z.infer<typeof NativeKitMediaProbeSchema>;

const FilmFrameOutputSchema = z.object({
  screenshotPath: z.string().min(1),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});

const MediaTranscodeOutputSchema = z.object({
  output: z.string().min(1),
  codec: z.string().min(1),
  hardware: z.boolean().optional(),
});

const PreviewStatusSchema = z.object({
  tabId: z.string(),
  url: z.string(),
  title: z.string().optional(),
  loading: z.boolean().optional(),
});

const PreviewEvalHtmlSchema = z.object({
  value: z.object({
    html: z.string(),
    finalUrl: z.string(),
  }),
});

const PreviewTraceSchema = z.object({
  networkEntries: z
    .array(
      z.object({
        url: z.string().optional(),
        status: z.number().optional(),
        type: z.string().optional(),
      }),
    )
    .optional(),
});

const PreviewCloseSchema = z.object({
  closed: z.string().optional(),
});

export type NativeKitArgValue =
  | string
  | number
  | boolean
  | ReadonlyArray<number | string>;
export type NativeKitArgs = Record<string, NativeKitArgValue | undefined>;

export type NativeKitCallResult<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      reason: "unavailable" | "aborted" | "timeout" | "error" | "invalid";
      message?: string;
    };

export interface NativeKitProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly killed: boolean;
  readonly exitCode: number | null;
  kill(): boolean;
  on(event: "error", listener: (error: Error) => void): this;
  on(event: "close", listener: (code: number | null) => void): this;
}

export interface NativeKitPort {
  platform: NodeJS.Platform;
  helperPath: () => string | null;
  spawnHelper: (binaryPath: string) => NativeKitProcess;
  idleExitMs?: number;
  requestTimeoutMs?: number;
}

export function resolveNativeKitPath(): string | null {
  if (process.platform !== "darwin") return null;
  const fromEnv = process.env[NATIVE_KIT_PATH_ENV];
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const candidates: Array<string> = [];
  if (electronApp?.isPackaged) {
    candidates.push(join(process.resourcesPath, "bin", HELPER));
  } else {
    if (electronApp) {
      candidates.push(
        join(electronApp.getAppPath(), "resources", "bin", HELPER),
      );
    }
    candidates.push(
      join(process.cwd(), "resources", "bin", HELPER),
      join(process.cwd(), "apps", "desktop", "resources", "bin", HELPER),
    );
  }
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function defaultSpawnHelper(binaryPath: string): NativeKitProcess {
  const child = spawn(binaryPath, ["session"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (child.pid !== undefined) {
    try {
      setPriority(child.pid, osConstants.priority.PRIORITY_BELOW_NORMAL);
    } catch {
      /** Best-effort priority hint so background native work stays off foreground cores. */
    }
  }
  return child;
}

interface PendingRequest {
  resolve: (result: NativeKitCallResult<unknown>) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort: () => void;
}

export function createNativeKitClient(port: NativeKitPort) {
  const idleExitMs = port.idleExitMs ?? IDLE_EXIT_MS;
  const defaultTimeoutMs = port.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  let child: NativeKitProcess | null = null;
  let stdoutBuffer = "";
  let nextId = 1;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const pending = new Map<string, PendingRequest>();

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

  function settlePending(
    id: string,
    outcome: NativeKitCallResult<unknown>,
  ): void {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    clearTimeout(entry.timer);
    entry.cleanupAbort();
    entry.resolve(outcome);
    scheduleIdleExit();
  }

  function failAll(
    reason: Extract<NativeKitCallResult<unknown>, { ok: false }>["reason"],
    message?: string,
  ): void {
    for (const [id, entry] of pending) {
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.cleanupAbort();
      entry.resolve({ ok: false, reason, message });
    }
  }

  function handleLine(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(trimmed);
    } catch {
      log.warn(
        "[blink native-kit] malformed stdout line",
        trimmed.slice(0, 160),
      );
      return;
    }
    const envelope = SessionEnvelopeSchema.safeParse(parsedJson);
    if (!envelope.success) {
      log.warn("[blink native-kit] unexpected response envelope");
      return;
    }
    const id = envelope.data.id !== undefined ? String(envelope.data.id) : null;
    if (!id) return;
    if (envelope.data.error !== undefined) {
      settlePending(id, {
        ok: false,
        reason: "error",
        message: envelope.data.error,
      });
      return;
    }
    settlePending(id, { ok: true, data: envelope.data.result });
  }

  function ensureProcess(): NativeKitProcess | null {
    if (port.platform !== "darwin") return null;
    if (child && !child.killed && child.exitCode === null) return child;
    const binaryPath = port.helperPath();
    if (!binaryPath) return null;

    const proc = port.spawnHelper(binaryPath);
    child = proc;
    stdoutBuffer = "";

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      stdoutBuffer += chunk;
      let newlineIndex = stdoutBuffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = stdoutBuffer.slice(0, newlineIndex);
        stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
        handleLine(line);
        newlineIndex = stdoutBuffer.indexOf("\n");
      }
    });

    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk: string) => {
      const text = chunk.trim();
      if (text) log.debug("[blink native-kit] stderr", text.slice(0, 300));
    });

    proc.on("error", (error) => {
      log.warn("[blink native-kit] helper process error", error);
      if (child === proc) child = null;
      clearIdleTimer();
      failAll("error", error.message);
    });

    proc.on("close", (code) => {
      if (child === proc) child = null;
      clearIdleTimer();
      if (pending.size > 0) {
        failAll("error", `Native kit exited with code ${code ?? "null"}`);
      }
    });

    return proc;
  }

  function callRaw(
    name: string,
    args: NativeKitArgs,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<NativeKitCallResult<unknown>> {
    if (options?.signal?.aborted) {
      return Promise.resolve({ ok: false, reason: "aborted" });
    }
    const proc = ensureProcess();
    if (!proc) return Promise.resolve({ ok: false, reason: "unavailable" });
    clearIdleTimer();

    const id = String(nextId++);
    const timeoutMs = options?.timeoutMs ?? defaultTimeoutMs;
    const payload = `${JSON.stringify({ id, name, arguments: args })}\n`;

    return new Promise<NativeKitCallResult<unknown>>((resolve) => {
      const onAbort = () => {
        settlePending(id, { ok: false, reason: "aborted" });
      };
      const signal = options?.signal;
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      const cleanupAbort = () => {
        if (signal) signal.removeEventListener("abort", onAbort);
      };

      const timer = setTimeout(() => {
        settlePending(id, {
          ok: false,
          reason: "timeout",
          message: `Native kit ${name} timed out after ${timeoutMs}ms`,
        });
      }, timeoutMs);
      timer.unref?.();

      pending.set(id, { resolve, timer, cleanupAbort });

      try {
        proc.stdin.write(payload, (err) => {
          if (err) {
            settlePending(id, {
              ok: false,
              reason: "error",
              message: err.message,
            });
          }
        });
      } catch (error) {
        settlePending(id, {
          ok: false,
          reason: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    });
  }

  async function call<T>(
    name: string,
    args: NativeKitArgs,
    schema: z.ZodType<T>,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<NativeKitCallResult<T>> {
    const raw = await callRaw(name, args, options);
    if (!raw.ok) return raw;
    const parsed = schema.safeParse(raw.data);
    if (!parsed.success) {
      return {
        ok: false,
        reason: "invalid",
        message: `Unexpected ${name} response payload`,
      };
    }
    return { ok: true, data: parsed.data };
  }

  function isAvailable(): boolean {
    return port.platform === "darwin" && port.helperPath() !== null;
  }

  function dispose(): void {
    clearIdleTimer();
    const proc = child;
    child = null;
    stdoutBuffer = "";
    failAll("unavailable", "Native kit disposed");
    if (proc && !proc.killed && proc.exitCode === null) {
      try {
        proc.stdin.end();
      } catch {
        /** Best-effort EOF before SIGTERM. */
      }
      proc.kill();
    }
  }

  return { call, isAvailable, dispose };
}

const nativeKit = createNativeKitClient({
  platform: process.platform,
  helperPath: resolveNativeKitPath,
  spawnHelper: defaultSpawnHelper,
});

export const isNativeKitAvailable = nativeKit.isAvailable;
export const disposeNativeKit = nativeKit.dispose;

export async function probeMediaWithNativeKit(
  filePath: string,
): Promise<NativeKitMediaProbe | null> {
  const res = await nativeKit.call(
    "media_probe",
    { path: filePath },
    NativeKitMediaProbeSchema,
    { timeoutMs: 10_000 },
  );
  if (!res.ok) return null;
  return res.data;
}

export async function extractVideoFrameWithNativeKit(
  videoPath: string,
  timeSec: number,
  outputPath: string,
): Promise<{ path: string; width: number; height: number } | null> {
  const seek = Math.max(0, Number.isFinite(timeSec) ? timeSec : 0);
  const res = await nativeKit.call(
    "film_frames",
    {
      path: videoPath,
      seconds: [seek],
      output: outputPath,
    },
    FilmFrameOutputSchema,
    { timeoutMs: 15_000 },
  );
  if (!res.ok) return null;
  return {
    path: res.data.screenshotPath,
    width: res.data.width,
    height: res.data.height,
  };
}

export async function transcodeVideoProxyWithNativeKit(
  sourcePath: string,
  outputPath: string,
): Promise<{ output: string; hardware: boolean } | null> {
  const res = await nativeKit.call(
    "media_transcode",
    {
      path: sourcePath,
      output: outputPath,
      codec: "h264",
      bitrate: 4_000_000,
      preferSpeed: true,
    },
    MediaTranscodeOutputSchema,
    { timeoutMs: TRANSCODE_TIMEOUT_MS },
  );
  if (!res.ok) {
    log.debug("[blink native-kit] hardware transcode fallback", {
      sourcePath,
      reason: res.reason,
      message: res.message,
    });
    return null;
  }
  return {
    output: res.data.output,
    hardware: res.data.hardware ?? true,
  };
}

export type NativeKitRenderedPage =
  | { ok: true; html: string; status: number; finalUrl: string }
  | {
      ok: false;
      reason: "unavailable" | "navigation" | "read-timeout" | "empty";
    };

export async function renderWebPageWithNativeKit(
  url: string,
  options?: { signal?: AbortSignal; settleMs?: number; timeoutMs?: number },
): Promise<NativeKitRenderedPage> {
  if (!nativeKit.isAvailable()) return { ok: false, reason: "unavailable" };
  const signal = options?.signal;
  if (signal?.aborted) return { ok: false, reason: "navigation" };

  const tabId = `web-${randomUUID()}`;
  const navTimeoutMs = options?.timeoutMs ?? 20_000;
  let opened = false;

  try {
    const openRes = await nativeKit.call(
      "preview_open",
      {
        tabId,
        url,
        width: 1280,
        height: 800,
        safari: true,
        blockAssets: true,
        timeoutMs: navTimeoutMs,
      },
      PreviewStatusSchema,
      { timeoutMs: navTimeoutMs + 3000, signal },
    );
    if (!openRes.ok) {
      return {
        ok: false,
        reason: openRes.reason === "unavailable" ? "unavailable" : "navigation",
      };
    }
    opened = true;

    const settleMs = options?.settleMs ?? WEB_RENDER_SETTLE_MS;
    if (settleMs > 0) {
      await sleep(settleMs, undefined, { signal }).catch(() => {});
    }
    if (signal?.aborted) return { ok: false, reason: "navigation" };

    const evalRes = await nativeKit.call(
      "preview_evaluate",
      {
        tabId,
        expression:
          "({ html: document.documentElement ? document.documentElement.outerHTML : '', finalUrl: location.href })",
        timeoutMs: 10_000,
      },
      PreviewEvalHtmlSchema,
      { timeoutMs: 12_000, signal },
    );
    if (!evalRes.ok) {
      return {
        ok: false,
        reason: evalRes.reason === "timeout" ? "read-timeout" : "empty",
      };
    }
    const html = evalRes.data.value.html.trim();
    if (!html) return { ok: false, reason: "empty" };

    const traceRes = await nativeKit.call(
      "preview_trace",
      { tabId },
      PreviewTraceSchema,
      { timeoutMs: 5000, signal },
    );
    let status = 200;
    if (traceRes.ok && traceRes.data.networkEntries) {
      const navEntry = [...traceRes.data.networkEntries]
        .reverse()
        .find(
          (entry) => entry.type === "navigation" && (entry.status ?? 0) > 0,
        );
      if (navEntry?.status) status = navEntry.status;
    }

    return {
      ok: true,
      html,
      status,
      finalUrl: evalRes.data.value.finalUrl || openRes.data.url || url,
    };
  } finally {
    if (opened) {
      await nativeKit
        .call("preview_close", { tabId }, PreviewCloseSchema, {
          timeoutMs: 3000,
        })
        .catch(() => {});
    }
  }
}
