import { db } from "@/lib/db/db";
import { createGoogleDriveTransport } from "./drive-transport";
import {
  SyncEngine,
  SyncEngineError,
  type SyncCycleOptions,
  type SyncCycleResult,
} from "./engine";
import { getAccessToken, SyncAuthError } from "./google-auth";

export const SYNC_ENABLED_STORAGE_KEY = "nbx.sync.enabled";
const LEADER_LOCK_NAME = "nanoboardx-sync-leader";
const BROADCAST_CHANNEL_NAME = "nanoboardx-sync";

export const SYNC_DEBOUNCE_MS = 850;
export const SYNC_MAX_DEBOUNCE_WAIT_MS = 3_000;
export const SYNC_ACTIVE_POLL_MS = 5_000;
export const SYNC_IDLE_POLL_MS = 15_000;
export const SYNC_DEEP_IDLE_POLL_MS = 30_000;
export const SYNC_IDLE_THRESHOLD_MS = 60_000;
export const SYNC_DEEP_IDLE_THRESHOLD_MS = 3 * 60_000;

const BASE_BACKOFF_MS = 2_000;
const MAX_BACKOFF_MS = 5 * 60 * 1000;

export function computeAdaptivePollIntervalMs(idleMs: number): number {
  if (idleMs < SYNC_IDLE_THRESHOLD_MS) return SYNC_ACTIVE_POLL_MS;
  if (idleMs < SYNC_DEEP_IDLE_THRESHOLD_MS) return SYNC_IDLE_POLL_MS;
  return SYNC_DEEP_IDLE_POLL_MS;
}

export type SyncRuntimePhase =
  | "idle"
  | "syncing"
  | "error"
  | "needs_key"
  | "needs_password"
  | "wrong_key"
  | "account_mismatch"
  | "needs_join_choice"
  | "device_revoked"
  | "auth_required";

export interface SyncRuntimeState {
  enabled: boolean;
  phase: SyncRuntimePhase;
  lastSyncedAt: number | null;
  lastError: string | null;
  accountMismatch?: {
    expectedPermissionId?: string;
    actualPermissionId?: string;
    email?: string | null;
  };
  isLeader: boolean;
}

type RuntimeListener = (state: SyncRuntimeState) => void;

const listeners = new Set<RuntimeListener>();

let state: SyncRuntimeState = {
  enabled: readEnabledFlag(),
  phase: "idle",
  lastSyncedAt: null,
  lastError: null,
  isLeader: false,
};

let engine: SyncEngine | null = null;
let started = false;
let startPromise: Promise<void> | null = null;
let inFlightSync: Promise<SyncCycleResult | null> | null = null;
let resyncRequestedWhileInFlight = false;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
let backoffTimer: ReturnType<typeof setTimeout> | null = null;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let consecutiveErrors = 0;
let lastActivityAt = Date.now();
let channel: BroadcastChannel | null = null;
let releaseLeaderLock: (() => void) | null = null;

function readEnabledFlag(): boolean {
  try {
    return window.localStorage.getItem(SYNC_ENABLED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeEnabledFlag(enabled: boolean): void {
  try {
    if (enabled) {
      window.localStorage.setItem(SYNC_ENABLED_STORAGE_KEY, "1");
    } else {
      window.localStorage.removeItem(SYNC_ENABLED_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors
  }
}

function setState(patch: Partial<SyncRuntimeState>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) {
    try {
      listener(state);
    } catch {
      // Ignore subscriber errors
    }
  }
  try {
    channel?.postMessage({ type: "state", state });
  } catch {
    // Ignore channel errors
  }
}

export function getSyncRuntimeState(): SyncRuntimeState {
  return state;
}

export function subscribeSyncRuntime(listener: RuntimeListener): () => void {
  listeners.add(listener);
  listener(state);
  return () => {
    listeners.delete(listener);
  };
}

export function getSyncTransport() {
  return createGoogleDriveTransport((opts) => getAccessToken(opts));
}

export function getSyncEngine(): SyncEngine {
  if (!engine) {
    engine = new SyncEngine(db, getSyncTransport());
  }
  return engine;
}

function getOrCreateEngine(): SyncEngine {
  return getSyncEngine();
}

function clearDebounceTimers(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  if (maxWaitTimer) {
    clearTimeout(maxWaitTimer);
    maxWaitTimer = null;
  }
}

function clearTimers(): void {
  clearDebounceTimers();
  if (backoffTimer) {
    clearTimeout(backoffTimer);
    backoffTimer = null;
  }
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}

function isDocumentVisible(): boolean {
  return (
    typeof document === "undefined" || document.visibilityState === "visible"
  );
}

function scheduleNextPoll(): void {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (!started || !state.enabled || !state.isLeader || !isDocumentVisible()) {
    return;
  }
  if (backoffTimer) {
    return;
  }
  const idleMs = Math.max(0, Date.now() - lastActivityAt);
  const delay = computeAdaptivePollIntervalMs(idleMs);
  pollTimer = setTimeout(() => {
    pollTimer = null;
    if (state.enabled && state.isLeader && isDocumentVisible()) {
      void triggerSyncNow({ fastPoll: true });
    }
  }, delay);
}

function markActivity(): void {
  const wasIdle = Date.now() - lastActivityAt >= SYNC_IDLE_THRESHOLD_MS;
  lastActivityAt = Date.now();
  if (wasIdle && state.enabled && state.isLeader && isDocumentVisible()) {
    scheduleNextPoll();
  }
}

function scheduleDebouncedSync(): void {
  if (!state.enabled) return;
  markActivity();
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    clearDebounceTimers();
    void triggerSyncNow({ fastPoll: true });
  }, SYNC_DEBOUNCE_MS);

  if (!maxWaitTimer) {
    maxWaitTimer = setTimeout(() => {
      clearDebounceTimers();
      void triggerSyncNow({ fastPoll: true });
    }, SYNC_MAX_DEBOUNCE_WAIT_MS);
  }
}

function scheduleBackoff(): void {
  if (!state.enabled) return;
  const exp = Math.min(
    MAX_BACKOFF_MS,
    BASE_BACKOFF_MS * 2 ** Math.min(consecutiveErrors, 8),
  );
  const jitter = Math.random() * 500;
  if (backoffTimer) clearTimeout(backoffTimer);
  backoffTimer = setTimeout(() => {
    backoffTimer = null;
    void triggerSyncNow();
  }, exp + jitter);
}

async function runSyncCycleInternal(
  options?: SyncCycleOptions,
): Promise<SyncCycleResult | null> {
  if (!state.enabled && !options?.joinMode) return null;
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return null;
  }

  setState({ phase: "syncing", lastError: null, accountMismatch: undefined });

  try {
    const result = await getOrCreateEngine().syncOnce(options);
    consecutiveErrors = 0;
    if (result.appliedOps > 0 || result.pushedOps > 0) {
      lastActivityAt = Date.now();
    }
    setState({
      phase: "idle",
      lastSyncedAt: Date.now(),
      lastError: null,
      accountMismatch: undefined,
    });
    if (result.pushedOps > 0 || result.appliedOps > 0) {
      try {
        channel?.postMessage({
          type: "synced",
          appliedOps: result.appliedOps,
          pushedOps: result.pushedOps,
        });
      } catch {
        // Ignore channel errors
      }
    }
    return result;
  } catch (err) {
    if (err instanceof SyncEngineError) {
      if (err.code === "needs_password") {
        setState({ phase: "needs_password", lastError: err.message });
        return null;
      }
      if (err.code === "needs_key") {
        setState({ phase: "needs_key", lastError: err.message });
        return null;
      }
      if (err.code === "wrong_key") {
        setState({ phase: "wrong_key", lastError: err.message });
        return null;
      }
      if (err.code === "account_mismatch") {
        setState({
          phase: "account_mismatch",
          lastError: err.message,
          accountMismatch: err.details as SyncRuntimeState["accountMismatch"],
        });
        return null;
      }
      if (err.code === "needs_join_choice") {
        setState({ phase: "needs_join_choice", lastError: err.message });
        return null;
      }
      if (err.code === "device_revoked") {
        setState({ phase: "device_revoked", lastError: err.message });
        return null;
      }
    }

    if (
      err instanceof SyncAuthError &&
      (err.code === "no_session" ||
        err.code === "invalid_grant" ||
        err.code === "invalid_cookie" ||
        err.code === "not_configured")
    ) {
      setState({ phase: "auth_required", lastError: err.message });
      return null;
    }

    consecutiveErrors += 1;
    const message = err instanceof Error ? err.message : String(err);
    setState({ phase: "error", lastError: message });
    scheduleBackoff();
    return null;
  }
}

export async function triggerSyncNow(
  options?: SyncCycleOptions,
): Promise<SyncCycleResult | null> {
  if (inFlightSync) {
    resyncRequestedWhileInFlight = true;
    return inFlightSync;
  }

  // If another tab holds the leader lock, ask it to sync unless caller passed explicit joinMode
  if (!state.isLeader && channel && !options?.joinMode) {
    channel.postMessage({ type: "request_sync" });
    return null;
  }

  clearTimers();
  resyncRequestedWhileInFlight = false;
  inFlightSync = runSyncCycleInternal(options).finally(() => {
    inFlightSync = null;
    if (resyncRequestedWhileInFlight && state.enabled && consecutiveErrors === 0) {
      resyncRequestedWhileInFlight = false;
      void triggerSyncNow({ fastPoll: true });
    } else {
      scheduleNextPoll();
    }
  });
  return inFlightSync;
}

function acquireLeaderLock(): Promise<boolean> {
  if (
    typeof navigator === "undefined" ||
    !navigator.locks ||
    typeof navigator.locks.request !== "function"
  ) {
    setState({ isLeader: true });
    return Promise.resolve(true);
  }

  return new Promise<boolean>((resolve) => {
    void navigator.locks.request(
      LEADER_LOCK_NAME,
      { ifAvailable: true },
      (lock) => {
        if (!lock) {
          setState({ isLeader: false });
          resolve(false);
          return;
        }
        setState({ isLeader: true });
        resolve(true);
        return new Promise<void>((release) => {
          releaseLeaderLock = release;
        });
      },
    );
  });
}

const onLocalOutbox = () => {
  if (state.enabled) {
    scheduleDebouncedSync();
  }
};

const onOnline = () => {
  if (state.enabled) {
    consecutiveErrors = 0;
    markActivity();
    void triggerSyncNow();
  }
};

const onFocusOrVisible = () => {
  if (!state.enabled) return;
  if (isDocumentVisible()) {
    markActivity();
    void triggerSyncNow();
  } else if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
};

const onUserInteraction = () => {
  if (state.enabled) {
    markActivity();
  }
};

export function startSyncRuntime(): Promise<void> {
  if (startPromise) return startPromise;
  started = true;
  startPromise = startSyncRuntimeInternal();
  return startPromise;
}

async function startSyncRuntimeInternal(): Promise<void> {
  // Daily automatic backups run from this lazy chunk so the initial bundle
  // does not grow. The scheduler itself decides whether a backup is due.
  void import("@/lib/backup/auto-backup")
    .then((m) => m.startAutoBackupScheduler())
    .catch(() => undefined);

  const lastSyncedRow = await db.syncMeta.get("lastSyncedAt").catch(() => null);
  const lastSyncedAt =
    typeof lastSyncedRow?.value === "number" ? lastSyncedRow.value : null;
  const enabled = readEnabledFlag();
  setState({ enabled, lastSyncedAt });

  if (typeof BroadcastChannel !== "undefined") {
    channel = new BroadcastChannel(BROADCAST_CHANNEL_NAME);
    channel.onmessage = (event: MessageEvent) => {
      const msg = event.data as
        | { type: "request_sync" }
        | { type: "state"; state: SyncRuntimeState }
        | { type: "synced"; appliedOps: number; pushedOps: number }
        | undefined;
      if (!msg) return;
      if (msg.type === "request_sync" && state.isLeader && state.enabled) {
        markActivity();
        void triggerSyncNow({ fastPoll: true });
      } else if (msg.type === "state" && !state.isLeader) {
        state = { ...msg.state, isLeader: false };
        for (const listener of listeners) {
          try {
            listener(state);
          } catch {
            // Ignore
          }
        }
      }
    };
  }

  await acquireLeaderLock();

  if (typeof window !== "undefined") {
    window.addEventListener("nbx:outbox", onLocalOutbox);
    window.addEventListener("online", onOnline);
    window.addEventListener("focus", onFocusOrVisible);
    window.addEventListener("pointerdown", onUserInteraction, { passive: true });
    window.addEventListener("keydown", onUserInteraction, { passive: true });
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onFocusOrVisible);
  }

  if (enabled) {
    void triggerSyncNow();
  } else {
    scheduleNextPoll();
  }
}

export async function setSyncEnabled(
  enabled: boolean,
  options?: SyncCycleOptions,
): Promise<SyncCycleResult | null> {
  writeEnabledFlag(enabled);
  await db.syncMeta.put({ key: "syncEnabled", value: enabled });
  setState({ enabled, lastError: null });

  if (!enabled) {
    clearTimers();
    setState({ phase: "idle" });
    return null;
  }

  await startSyncRuntime();
  markActivity();
  return triggerSyncNow(options);
}

export function stopSyncRuntime(): void {
  if (!started) return;
  started = false;
  startPromise = null;
  clearTimers();
  if (typeof window !== "undefined") {
    window.removeEventListener("nbx:outbox", onLocalOutbox);
    window.removeEventListener("online", onOnline);
    window.removeEventListener("focus", onFocusOrVisible);
    window.removeEventListener("pointerdown", onUserInteraction);
    window.removeEventListener("keydown", onUserInteraction);
  }
  if (typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", onFocusOrVisible);
  }
  releaseLeaderLock?.();
  releaseLeaderLock = null;
  channel?.close();
  channel = null;
}
