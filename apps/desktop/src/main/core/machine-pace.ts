import { execFile } from "node:child_process";
import { powerMonitor } from "electron";
import { IPC } from "../../shared/constants";
import { MachinePaceWireSchema } from "../../shared/machine-pace";
import type { MachinePaceWire } from "../../shared/machine-pace";
import { safeHandle } from "../ipc/helpers";
import { broadcast } from "../lib/broadcast";
import { setPipelineThermalState } from "./pipeline/reconciler";
import {
  onRunningIngestChange,
  runningIngestCount,
} from "./pipeline/running-ingest";
import { activeSyncCount, onActiveSyncChange } from "./sync/sync-status";

/** Keep WebGPU/WASM enrichment paused briefly after the last sync/ingest task finishes so back-to-back waves don't thrash models. */
const INGEST_SETTLE_MS = 3000;

let memoryPressure: "normal" | "warning" | "critical" = "normal";
let ingestBusy = false;
let ingestSettleTimer: ReturnType<typeof setTimeout> | null = null;

function readPace(): MachinePaceWire {
  const parsed = MachinePaceWireSchema.safeParse({
    thermal:
      process.platform === "darwin"
        ? powerMonitor.getCurrentThermalState()
        : "unknown",
    onBattery: powerMonitor.isOnBatteryPower(),
    memoryPressure,
    ingestBusy,
  });
  return parsed.success
    ? parsed.data
    : { thermal: "unknown", onBattery: false };
}

const publish = (): void => {
  const pace = readPace();
  setPipelineThermalState(pace.thermal);
  broadcast(IPC.machinePaceChanged, pace);
};

const update = (next: typeof memoryPressure): void => {
  if (memoryPressure === next) {
    return;
  }
  memoryPressure = next;
  publish();
};

const currentBusyCount = (): number => runningIngestCount() + activeSyncCount();

const updateIngestBusy = (): void => {
  if (currentBusyCount() > 0) {
    if (ingestSettleTimer) {
      clearTimeout(ingestSettleTimer);
      ingestSettleTimer = null;
    }
    if (!ingestBusy) {
      ingestBusy = true;
      publish();
    }
    return;
  }
  if (!ingestBusy || ingestSettleTimer) return;
  ingestSettleTimer = setTimeout(() => {
    ingestSettleTimer = null;
    if (currentBusyCount() === 0 && ingestBusy) {
      ingestBusy = false;
      publish();
    }
  }, INGEST_SETTLE_MS);
  ingestSettleTimer.unref();
};

const updatePressure = (): void => {
  if (process.platform === "darwin") {
    /** macOS fills free RAM with reclaimable caches, so free memory says nothing; read kernel pressure. */
    execFile(
      "/usr/sbin/sysctl",
      ["-n", "kern.memorystatus_vm_pressure_level"],
      { timeout: 1500, maxBuffer: 1024 },
      (error, stdout) => {
        if (error) {
          return;
        }
        const level = Number(stdout.trim());
        update(level === 4 ? "critical" : level === 2 ? "warning" : "normal");
      },
    );
  } else {
    const info = process.getSystemMemoryInfo();
    const ratio = (info.available ?? info.free) / info.total;
    update(ratio < 0.02 ? "critical" : ratio < 0.05 ? "warning" : "normal");
  }
};

/** macOS thermal state is main-process only. The renderer uses it to stop inference and decorative motion. */
export function startMachinePace(): void {
  safeHandle(IPC.machinePace, () => readPace());
  setPipelineThermalState(readPace().thermal);
  updateIngestBusy();
  const stopIngest = onRunningIngestChange(updateIngestBusy);
  const stopSync = onActiveSyncChange(updateIngestBusy);
  updatePressure();
  const timer = setInterval(updatePressure, 5000);
  timer.unref();
  process.once("exit", () => {
    clearInterval(timer);
    if (ingestSettleTimer) clearTimeout(ingestSettleTimer);
    stopIngest();
    stopSync();
  });
  powerMonitor.on("on-battery", publish);
  powerMonitor.on("on-ac", publish);
  if (process.platform === "darwin") {
    powerMonitor.on("thermal-state-change", publish);
  }
}
