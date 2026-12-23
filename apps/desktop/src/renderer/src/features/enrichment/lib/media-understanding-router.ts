import type { Prefs } from "@pond/schema/db";
import type {
  MediaUnderstandInput,
  MediaUnderstandResult,
  NativeOcrResult,
} from "@shared/query-contracts-system";
import { florenceModelVersion, runFlorence } from "./florence";
import { loadImage } from "./image";

export type MediaUnderstandingTask = MediaUnderstandInput["task"];

type MediaUnderstandingRouterDependencies = {
  florenceModelVersion: () => string;
  runFlorence: (
    task: MediaUnderstandingTask,
    imageUrl: string,
  ) => Promise<string>;
  understandMedia: (
    saveId: string,
    task: MediaUnderstandInput["task"],
  ) => Promise<MediaUnderstandResult>;
  nativeOcr: (saveId: string, imageUrl: string) => Promise<NativeOcrResult>;
};

type MediaUnderstandingRunInput = {
  saveId: string;
  imageUrl: string;
  task: MediaUnderstandingTask;
  prefs: Prefs["ai"];
};

type MediaUnderstandingText = { text: string; model: string };

class GemmaMediaUnderstandingError extends Error {
  readonly reason: Extract<MediaUnderstandResult, { ok: false }>["reason"];

  constructor(result: Extract<MediaUnderstandResult, { ok: false }>) {
    super(`Local media understanding failed: ${result.reason}`);
    this.name = "GemmaMediaUnderstandingError";
    this.reason = result.reason;
  }
}

const FLORENCE_TASK = {
  caption: "<CAPTION>",
  ocr: "<OCR>",
} as const;

const defaultDependencies: MediaUnderstandingRouterDependencies = {
  florenceModelVersion,
  async runFlorence(task, imageUrl) {
    const image = await loadImage(imageUrl);
    return runFlorence(image, FLORENCE_TASK[task]);
  },
  understandMedia(saveId, task) {
    return window.pond.query("saves.understandMedia", { saveId, task });
  },
  async nativeOcr(saveId, imageUrl) {
    if (!("window" in globalThis) || !("pond" in window)) {
      return { ok: false, reason: "unavailable" };
    }
    return window.pond.query("saves.nativeOcr", { saveId, imageUrl });
  },
};

function gemmaModelVersion(
  task: MediaUnderstandingTask,
  prefs: Prefs["ai"],
): string {
  return `${prefs.mediaUnderstandingProvider}/${prefs.mediaUnderstandingModelId.trim()}:${task}:v1`;
}

function gemmaFailure(result: Extract<MediaUnderstandResult, { ok: false }>) {
  return new GemmaMediaUnderstandingError(result);
}

/** The Save has no file the local model can read, so a failed attempt must not stay eligible. Transient failures stay out so the next sweep retries them. */
const UNREADABLE_MEDIA = new Set<
  Extract<MediaUnderstandResult, { ok: false }>["reason"]
>([
  "unsupported_media",
  "too_large",
  "auxiliary_file",
  "no_files",
  "missing",
  "out_of_range",
]);

/** Native OCR reports these when the Save has no readable local file, so falling back to Florence would only repeat the failure. */
const NATIVE_OCR_TERMINAL_MISSING = new Set<
  Extract<NativeOcrResult, { ok: false }>["reason"]
>(["not_found", "no_files", "out_of_range", "missing", "auxiliary_file"]);

export function createMediaUnderstandingRouter(
  dependencies: Partial<MediaUnderstandingRouterDependencies> = {},
) {
  const resolved = { ...defaultDependencies, ...dependencies };

  async function runGemma(
    saveId: string,
    task: MediaUnderstandingTask,
  ): Promise<MediaUnderstandingText> {
    const result = await resolved.understandMedia(saveId, task);
    if (!result.ok) throw gemmaFailure(result);
    return { text: result.text, model: result.model };
  }

  async function runFlorencePrimary(
    input: MediaUnderstandingRunInput,
  ): Promise<MediaUnderstandingText> {
    if (input.task === "ocr") {
      const native = await resolved
        .nativeOcr(input.saveId, input.imageUrl)
        .catch(() => ({ ok: false as const, reason: "failed" as const }));
      if (native.ok) {
        /** Keep the active on-device OCR model stamp so existing Florence-stamped saves are not re-OCR'd in bulk on upgrade. */
        return {
          text: native.text,
          model: resolved.florenceModelVersion(),
        };
      }
      if (NATIVE_OCR_TERMINAL_MISSING.has(native.reason)) {
        return { text: "", model: resolved.florenceModelVersion() };
      }
    }
    return {
      text: await resolved.runFlorence(input.task, input.imageUrl),
      model: resolved.florenceModelVersion(),
    };
  }

  return {
    primaryModel(task: MediaUnderstandingTask, prefs: Prefs["ai"]): string {
      return prefs.mediaUnderstandingMode === "gemma4"
        ? gemmaModelVersion(task, prefs)
        : resolved.florenceModelVersion();
    },
    async run(
      input: MediaUnderstandingRunInput,
    ): Promise<MediaUnderstandingText> {
      if (input.prefs.mediaUnderstandingMode === "gemma4") {
        try {
          return await runGemma(input.saveId, input.task);
        } catch (error) {
          if (!(error instanceof GemmaMediaUnderstandingError)) throw error;
          if (UNREADABLE_MEDIA.has(error.reason)) {
            return {
              text: "",
              model: gemmaModelVersion(input.task, input.prefs),
            };
          }
          throw error;
        }
      }

      return await runFlorencePrimary(input);
    },
  };
}

export type MediaUnderstandingRouter = ReturnType<
  typeof createMediaUnderstandingRouter
>;

export const mediaUnderstandingRouter = createMediaUnderstandingRouter();
