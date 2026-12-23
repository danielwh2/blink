import { SOURCES } from "@pond/schema/db";
import type { Source } from "@pond/schema/db";
import type { ReportDownloadActivity } from "@shared/download-activity";
import { BrowserWindow, powerMonitor, session } from "electron";
import { resolvePreload } from "../../../lib/resolve-preload";
import { acquire, sourcePausedUntil } from "../../pipeline/rate-governor";
import { unpaced } from "../../pipeline/request-pace";
import type { RequestPace } from "../../pipeline/request-pace";
import { loadBrowserAgent, presentBrowserAgent } from "./browser-agent";
import { PARTITION } from "./constants";
import { shouldCancelHarvestRequest } from "./resource-filter";
import type { HarvestMediaMode } from "./resource-filter";

export const GLOBAL_POOL_CAP = 3;

/** Keep a released window warm briefly so paced consecutive fetches reuse the same Chromium renderer instead of cold-booting a fresh process per item. */
const BLANK_GRACE_MS = 15_000;
/** Idle windows keep a heavy SPA resident in a full renderer process; blank after the reuse grace and tear down after this timeout so a finished sync doesn't pin CPU/memory. */
const IDLE_EVICT_MS = 35_000;

/** Cap concurrent hidden Chromium SPAs to 2 normally and 1 when macOS warms up so fans never spin up. */
function effectivePoolCap(): number {
  if (process.platform === "darwin") {
    const thermal = powerMonitor.getCurrentThermalState();
    if (thermal === "fair" || thermal === "serious" || thermal === "critical") {
      return 1;
    }
  }
  return Math.min(2, GLOBAL_POOL_CAP);
}

const PER_SOURCE_CAP = {
  twitter: 2,
  instagram: 2,
  tiktok: 2,
  youtube: 2,
  cosmos: 2,
  pinterest: 2,
  arena: 2,
  reddit: 2,
  threads: 2,
  github: 2,
  substack: 2,
  tumblr: 2,
  savee: 2,
  behance: 1,
  vimeo: 1,
  dribbble: 1,
  unsplash: 1,
  bluesky: 1,
  marked: 1,
  linkedin: 1,
  mymind: 0,
  web: 2,
  local: 0,
} satisfies Record<Source, number>;

interface PoolSlot {
  win: BrowserWindow;
  /** Session partition the window was created on; immutable per window, so serving another account means replacing the window. */
  partition: string;
  busy: boolean;
  source: Source | null;
  blankTimer: ReturnType<typeof setTimeout> | null;
  evictTimer: ReturnType<typeof setTimeout> | null;
}

interface Waiter {
  partition: string;
  mediaMode: HarvestMediaMode;
  resolve: (slot: PoolSlot) => void;
}

const pool: Array<PoolSlot> = [];
const windowMediaMode = new Map<number, HarvestMediaMode>();
const busyBySource = {
  twitter: 0,
  instagram: 0,
  tiktok: 0,
  youtube: 0,
  cosmos: 0,
  pinterest: 0,
  arena: 0,
  reddit: 0,
  threads: 0,
  github: 0,
  substack: 0,
  tumblr: 0,
  savee: 0,
  behance: 0,
  vimeo: 0,
  dribbble: 0,
  unsplash: 0,
  bluesky: 0,
  marked: 0,
  linkedin: 0,
  mymind: 0,
  web: 0,
  local: 0,
} satisfies Record<Source, number>;
const waitQueues = new Map<Source, Array<Waiter>>();
let roundRobinCursor = 0;

function queueFor(source: Source): Array<Waiter> {
  const existing = waitQueues.get(source);
  if (existing) {
    return existing;
  }
  const created: Array<Waiter> = [];
  waitQueues.set(source, created);
  return created;
}

const filteredSessions = new WeakSet<Electron.Session>();

/**
 * Single unified `onBeforeRequest` per session partition:
 * 1) Always blocks YouTube/Google session cookie rotation (Pond borrows the user's browser session).
 * 2) Cancels unneeded Chromium subresources (video streams, webfonts, timeline images on API walks)
 *    keyed strictly by `webContentsId`, leaving Main-process `session.fetch` calls untouched.
 */
function installSessionRequestFilter(persistent: Electron.Session): void {
  if (filteredSessions.has(persistent)) return;
  filteredSessions.add(persistent);
  persistent.webRequest.onBeforeRequest((details, callback) => {
    const mode =
      details.webContentsId !== undefined
        ? windowMediaMode.get(details.webContentsId)
        : undefined;
    callback({
      cancel: shouldCancelHarvestRequest({
        url: details.url,
        resourceType: details.resourceType,
        mode,
      }),
    });
  });
}

function setWindowMediaMode(win: BrowserWindow, mode: HarvestMediaMode): void {
  if (win.isDestroyed()) return;
  windowMediaMode.set(win.webContents.id, mode);
}

function createHiddenWindow(
  partition: string,
  initialMode: HarvestMediaMode = "minimal",
): BrowserWindow {
  const persistent = session.fromPartition(partition);
  presentBrowserAgent(persistent, partition);
  installSessionRequestFilter(persistent);

  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 1024,
    webPreferences: {
      session: persistent,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: resolvePreload("scrape.cjs"),
      plugins: false,
      webgl: false,
      spellcheck: false,
      enableWebSQL: false,
      autoplayPolicy: "document-user-activation-required",
    },
  });
  const webContentsId = win.webContents.id;
  windowMediaMode.set(webContentsId, initialMode);
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.setAudioMuted(true);
  win.on("closed", () => {
    windowMediaMode.delete(webContentsId);
    const idx = pool.findIndex((s) => s.win === win);
    if (idx !== -1) pool.splice(idx, 1);
  });
  return win;
}

interface Lease {
  win: BrowserWindow;
  release: () => void;
}

function cancelEviction(slot: PoolSlot): void {
  if (slot.blankTimer) {
    clearTimeout(slot.blankTimer);
    slot.blankTimer = null;
  }
  if (slot.evictTimer) {
    clearTimeout(slot.evictTimer);
    slot.evictTimer = null;
  }
}

/** The next lease navigates the window again, which aborts this blank load. */
function ignoreInterruptedBlank(): void {}

function blankAndScheduleEviction(slot: PoolSlot): void {
  cancelEviction(slot);
  if (slot.win.isDestroyed()) {
    return;
  }
  setWindowMediaMode(slot.win, "minimal");
  slot.blankTimer = setTimeout(() => {
    slot.blankTimer = null;
    if (!slot.busy && !slot.win.isDestroyed()) {
      void slot.win.loadURL("about:blank").catch(ignoreInterruptedBlank);
    }
  }, BLANK_GRACE_MS);
  slot.blankTimer.unref?.();
  slot.evictTimer = setTimeout(() => {
    slot.evictTimer = null;
    if (!slot.busy && !slot.win.isDestroyed()) slot.win.destroy();
  }, IDLE_EVICT_MS);
  slot.evictTimer.unref?.();
}

function claimSlot(
  slot: PoolSlot,
  source: Source,
  mediaMode: HarvestMediaMode,
): Lease {
  cancelEviction(slot);
  setWindowMediaMode(slot.win, mediaMode);
  slot.busy = true;
  slot.source = source;
  busyBySource[source] += 1;
  let released = false;
  return {
    win: slot.win,
    release: () => {
      if (released) return;
      released = true;
      slot.busy = false;
      slot.source = null;
      busyBySource[source] = Math.max(0, busyBySource[source] - 1);
      drainQueues();
      if (!slot.busy) blankAndScheduleEviction(slot);
    },
  };
}

interface LeaseOptions {
  firstSync?: boolean;
  signal?: AbortSignal;
  partition?: string;
  reportActivity?: ReportDownloadActivity;
  mediaMode?: HarvestMediaMode;
}

function retargetSlot(
  slot: PoolSlot,
  partition: string,
  mediaMode: HarvestMediaMode,
): void {
  if (slot.partition === partition) {
    setWindowMediaMode(slot.win, mediaMode);
    return;
  }
  const old = slot.win;
  slot.win = createHiddenWindow(partition, mediaMode);
  slot.partition = partition;
  if (!old.isDestroyed()) old.destroy();
}

function enqueueWaiter(
  source: Source,
  partition: string,
  mediaMode: HarvestMediaMode,
  signal: AbortSignal | undefined,
): Promise<Lease> {
  return new Promise<Lease>((resolve, reject) => {
    const waiter: Waiter = {
      partition,
      mediaMode,
      resolve: (slot) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(claimSlot(slot, source, mediaMode));
      },
    };
    const onAbort = (): void => {
      const queue = queueFor(source);
      const idx = queue.indexOf(waiter);
      if (idx !== -1) queue.splice(idx, 1);
      reject(new Error("window lease wait aborted"));
    };
    if (signal?.aborted) {
      reject(new Error("window lease wait aborted"));
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    queueFor(source).push(waiter);
  });
}

function activePoolCount(): number {
  let active = 0;
  for (const slot of pool) {
    if (slot.busy && !slot.win.isDestroyed()) active += 1;
  }
  return active;
}

export async function leaseWindow(
  source: Source,
  opts: LeaseOptions = {},
): Promise<Lease> {
  const partition = opts.partition ?? PARTITION;
  const mediaMode: HarvestMediaMode = opts.mediaMode ?? "item";
  await loadBrowserAgent(partition);
  if (opts.reportActivity && sourcePausedUntil(source) > 0) {
    opts.reportActivity({ phase: "waiting" });
  }
  await acquire(source, { firstSync: opts.firstSync, signal: opts.signal });
  const cap = effectivePoolCap();
  if (
    busyBySource[source] >= PER_SOURCE_CAP[source] ||
    activePoolCount() >= cap
  ) {
    return enqueueWaiter(source, partition, mediaMode, opts.signal);
  }
  const idle =
    pool.find(
      (s) => !s.busy && !s.win.isDestroyed() && s.partition === partition,
    ) ?? pool.find((s) => !s.busy && !s.win.isDestroyed());
  if (idle) {
    retargetSlot(idle, partition, mediaMode);
    return claimSlot(idle, source, mediaMode);
  }
  if (pool.length < cap) {
    const win = createHiddenWindow(partition, mediaMode);
    const slot: PoolSlot = {
      win,
      partition,
      busy: false,
      source: null,
      blankTimer: null,
      evictTimer: null,
    };
    pool.push(slot);
    return claimSlot(slot, source, mediaMode);
  }
  return enqueueWaiter(source, partition, mediaMode, opts.signal);
}

const connectWindows = new Set<BrowserWindow>();

/** Connecting an Account opens a window of its own: the pool can stay paused or full for as long as downloads are. */
export async function leaseProbeWindow(
  source: Source,
  partition: string,
  pace: RequestPace,
): Promise<Lease> {
  if (pace !== unpaced) {
    return leaseWindow(source, { partition, mediaMode: "minimal" });
  }
  await loadBrowserAgent(partition);
  const win = createHiddenWindow(partition, "minimal");
  connectWindows.add(win);
  return {
    win,
    release: () => {
      connectWindows.delete(win);
      if (!win.isDestroyed()) win.destroy();
    },
  };
}

function drainQueues(): void {
  let progress = true;
  while (progress) {
    progress = false;
    const cap = effectivePoolCap();
    if (activePoolCount() >= cap) return;
    for (let i = 0; i < SOURCES.length; i += 1) {
      if (activePoolCount() >= cap) return;
      const source = SOURCES[(roundRobinCursor + i) % SOURCES.length];
      if (!source) continue;
      const queue = queueFor(source);
      if (queue.length === 0) continue;
      if (busyBySource[source] >= PER_SOURCE_CAP[source]) continue;
      const next = queue[0];
      if (!next) continue;
      const idle =
        pool.find(
          (s) =>
            !s.busy && !s.win.isDestroyed() && s.partition === next.partition,
        ) ?? pool.find((s) => !s.busy && !s.win.isDestroyed());
      if (!idle) return;
      queue.shift();
      retargetSlot(idle, next.partition, next.mediaMode);
      next.resolve(idle);
      roundRobinCursor = (SOURCES.indexOf(source) + 1) % SOURCES.length;
      progress = true;
    }
  }
}

export function disposeHiddenWindow(): void {
  for (const win of connectWindows) {
    if (!win.isDestroyed()) win.destroy();
  }
  connectWindows.clear();
  for (const slot of pool) {
    cancelEviction(slot);
    if (!slot.win.isDestroyed()) slot.win.destroy();
  }
  pool.length = 0;
  windowMediaMode.clear();
  for (const source of SOURCES) {
    queueFor(source).length = 0;
    busyBySource[source] = 0;
  }
}
