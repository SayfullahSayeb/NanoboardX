import { useLiveQuery } from "dexie-react-hooks";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cloud,
  CloudOff,
  KeyRound,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { SettingsControlItem } from "../../../control-item";
import { SettingsHeading } from "../../../heading";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "@/components/ui/dialog";
import { db } from "@/lib/db/db";
import type { SyncConflictRecord } from "@/lib/db/schema";
import {
  decryptJson,
  encryptJson,
  getOrCreateLocalTestKey,
} from "@/lib/sync/crypto";
import {
  deleteFile,
  downloadFile,
  type DriveAccountInfo,
  findOrCreateFolder,
  findOrCreateWorkspaceFolder,
  generateFileId,
  getDriveAccountInfo,
  uploadFile,
} from "@/lib/sync/drive-transport";
import {
  connectGoogleDrive,
  disconnectGoogleDrive,
  getAccessToken,
  SyncAuthError,
} from "@/lib/sync/google-auth";
import {
  getSyncRuntimeState,
  setSyncEnabled,
  startSyncRuntime,
  subscribeSyncRuntime,
  triggerSyncNow,
  type SyncRuntimeState,
} from "@/lib/sync/runtime";
import { DevicesPanel } from "./devices-panel";
import { PairingPanel } from "./pairing-panel";
import { RecoveryPanel } from "./recovery-panel";
import { SnapshotsPanel } from "./snapshots-panel";

type ConnectionStatus =
  | { kind: "checking" }
  | { kind: "not_configured" }
  | { kind: "disconnected"; notice?: string }
  | { kind: "connected"; account: DriveAccountInfo };

type SmokeTestResult =
  | { kind: "idle" }
  | { kind: "running" }
  | { kind: "passed"; fileId: string; deleted?: boolean }
  | { kind: "failed"; message: string };

interface Phase1TestPayload {
  kind: "phase1-smoke-test";
  nonce: string;
  createdAt: string;
}

const CALLBACK_NOTICE_KEY = "nbx.sync.callbackNotice";

function consumeSyncCallbackNotice(): {
  status: string;
  reason?: string;
} | null {
  try {
    const raw = window.sessionStorage.getItem(CALLBACK_NOTICE_KEY);
    if (!raw) return null;
    window.sessionStorage.removeItem(CALLBACK_NOTICE_KEY);
    const parsed = JSON.parse(raw) as { status?: string; reason?: string };
    if (typeof parsed.status === "string") {
      return {
        status: parsed.status,
        reason: typeof parsed.reason === "string" ? parsed.reason : undefined,
      };
    }
  } catch {
    // Ignore storage parse errors
  }
  return null;
}

function summarizeConflict(conflict: SyncConflictRecord): string {
  const local = conflict.localValue as Record<string, unknown> | undefined;
  if (
    conflict.kind === "page_conflict_copy" &&
    typeof local?.conflictCopyTitle === "string"
  ) {
    return local.conflictCopyTitle;
  }
  return conflict.entityId;
}

export const SyncSettings = () => {
  const { t } = useTranslation("settings");
  const [status, setStatus] = useState<ConnectionStatus>({ kind: "checking" });
  const [banner, setBanner] = useState<{
    tone: "success" | "error";
    text: string;
  } | null>(null);
  const [testResult, setTestResult] = useState<SmokeTestResult>({
    kind: "idle",
  });
  const [isDisconnecting, setDisconnecting] = useState(false);
  const [isDeletingFile, setDeletingFile] = useState(false);
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator === "undefined" ? true : navigator.onLine !== false,
  );
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [pairingDialogOpen, setPairingDialogOpen] = useState(false);
  const [recoveryDialogOpen, setRecoveryDialogOpen] = useState(false);
  const [conflictsDialogOpen, setConflictsDialogOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [runtimeState, setRuntimeState] = useState<SyncRuntimeState>(() =>
    getSyncRuntimeState(),
  );

  const pendingChangesCount =
    useLiveQuery(
      () =>
        db.syncOutbox
          .where("status")
          .anyOf("pending", "uploading")
          .count(),
      [],
      0,
    ) ?? 0;

  // Surface only real page conflict copies to the user (internal non-page
  // entries like field_conflict or task_number_remap are never shown).
  const pageConflicts =
    useLiveQuery(
      () =>
        db.syncConflicts
          .where("status")
          .equals("open")
          .filter((c) => c.kind === "page_conflict_copy")
          .toArray(),
      [],
      [] as SyncConflictRecord[],
    ) ?? [];

  const hasStoredKey =
    useLiveQuery(
      async () => Boolean((await db.syncMeta.get("workspaceKeyRaw"))?.value),
      [],
      false,
    ) ?? false;

  const recoveryState =
    useLiveQuery(async () => {
      const [verRow, staleRow] = await db.syncMeta.bulkGet([
        "recoveryKeyVersion",
        "recoveryKeyStale",
      ]);
      return {
        isSet: typeof verRow?.value === "number",
        stale: staleRow?.value === true,
      };
    }, []) ?? { isSet: false, stale: false };

  useEffect(() => {
    const unsub = subscribeSyncRuntime(setRuntimeState);
    void startSyncRuntime();
    return unsub;
  }, []);

  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    const interval = window.setInterval(() => setNowTick(Date.now()), 30_000);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
      window.clearInterval(interval);
    };
  }, []);

  useEffect(() => {
    let active = true;
    void db.syncMeta
      .get("deviceId")
      .then((row) => {
        if (active && typeof row?.value === "string") setDeviceId(row.value);
      })
      .catch(() => {
        // Ignore initialization errors in read-only indicator
      });
    return () => {
      active = false;
    };
  }, []);

  const formatCallbackError = useCallback(
    (reason?: string): string => {
      switch (reason) {
        case "access_denied":
          return t("sync.callbackErrors.access_denied");
        case "invalid_state":
          return t("sync.callbackErrors.invalid_state");
        case "not_configured":
          return t("sync.callbackErrors.not_configured");
        case "missing_refresh_token":
          return t("sync.callbackErrors.missing_refresh_token");
        default:
          return t("sync.errors.generic", {
            message: reason ?? "Authorization failed",
          });
      }
    },
    [t],
  );

  const checkConnection = useCallback(async () => {
    setStatus({ kind: "checking" });
    try {
      const accessToken = await getAccessToken();
      const account = await getDriveAccountInfo(accessToken);
      setStatus({ kind: "connected", account });
    } catch (err) {
      if (err instanceof SyncAuthError) {
        if (err.code === "not_configured") {
          setStatus({ kind: "not_configured" });
          return;
        }
        if (err.code === "no_session") {
          setStatus({ kind: "disconnected" });
          return;
        }
        if (err.code === "invalid_grant") {
          setStatus({
            kind: "disconnected",
            notice: t("sync.errors.invalid_grant"),
          });
          return;
        }
        setStatus({
          kind: "disconnected",
          notice: err.message,
        });
        return;
      }
      setStatus({
        kind: "disconnected",
        notice:
          err instanceof Error ? err.message : t("sync.errors.network"),
      });
    }
  }, [t]);

  useEffect(() => {
    const notice = consumeSyncCallbackNotice();
    if (notice) {
      if (notice.status === "connected") {
        setBanner({ tone: "success", text: t("sync.callbackConnected") });
      } else {
        setBanner({
          tone: "error",
          text: formatCallbackError(notice.reason),
        });
      }
    }
    void checkConnection();
  }, [checkConnection, formatCallbackError, t]);

  const handleDisconnect = async () => {
    setDisconnecting(true);
    setBanner(null);
    setTestResult({ kind: "idle" });
    try {
      await setSyncEnabled(false);
      await disconnectGoogleDrive();
      setStatus({ kind: "disconnected" });
    } catch (err) {
      setBanner({
        tone: "error",
        text:
          err instanceof Error
            ? err.message
            : t("sync.errors.generic", { message: "Disconnect failed" }),
      });
    } finally {
      setDisconnecting(false);
    }
  };

  const handleToggleSync = async (nextEnabled: boolean) => {
    setBanner(null);
    await setSyncEnabled(nextEnabled);
  };

  const handleSyncNow = async (joinMode?: "merge" | "replace") => {
    setBanner(null);
    await triggerSyncNow(joinMode ? { joinMode } : undefined);
  };

  const handleResolveConflict = async (conflictId: string) => {
    await db.syncConflicts.update(conflictId, {
      status: "resolved",
      resolvedAt: Date.now(),
    });
  };

  const handleRunSmokeTest = async () => {
    setTestResult({ kind: "running" });
    try {
      const accessToken = await getAccessToken();
      const workspaceFolder = await findOrCreateWorkspaceFolder(accessToken);
      const testFolder = await findOrCreateFolder(
        accessToken,
        "phase1-test",
        workspaceFolder.id,
      );
      const fileId = await generateFileId(accessToken);
      const key = await getOrCreateLocalTestKey();
      const payload: Phase1TestPayload = {
        kind: "phase1-smoke-test",
        nonce: crypto.randomUUID(),
        createdAt: new Date().toISOString(),
      };
      const aad = `phase1-test:${fileId}`;
      const encrypted = await encryptJson(payload, key, aad);

      const uploaded = await uploadFile(accessToken, {
        id: fileId,
        name: `smoke-${Date.now()}.nbx`,
        parentId: testFolder.id,
        mimeType: "application/octet-stream",
        body: encrypted,
      });

      const downloaded = await downloadFile(accessToken, uploaded.id);
      const decrypted = await decryptJson<Phase1TestPayload>(
        downloaded,
        key,
        aad,
      );

      if (decrypted.nonce !== payload.nonce) {
        throw new Error(t("sync.errors.generic", { message: "Verification mismatch" }));
      }

      setTestResult({ kind: "passed", fileId: uploaded.id });
    } catch (err) {
      setTestResult({
        kind: "failed",
        message:
          err instanceof Error ? err.message : t("sync.errors.generic", { message: "Smoke test failed" }),
      });
    }
  };

  const handleDeleteTestFile = async (fileId: string) => {
    setDeletingFile(true);
    try {
      const accessToken = await getAccessToken();
      await deleteFile(accessToken, fileId);
      setTestResult({ kind: "passed", fileId, deleted: true });
    } catch (err) {
      setTestResult({
        kind: "failed",
        message:
          err instanceof Error ? err.message : t("sync.errors.generic", { message: "Delete failed" }),
      });
    } finally {
      setDeletingFile(false);
    }
  };

  const statusLine = (() => {
    if (!isOnline) return t("sync.offlineStatus");
    if (runtimeState.phase === "syncing") return t("sync.statusSyncing");
    if (runtimeState.phase === "error" && runtimeState.lastError) {
      return t("sync.syncError", { message: runtimeState.lastError });
    }
    if (runtimeState.lastSyncedAt) {
      const elapsed = nowTick - runtimeState.lastSyncedAt;
      if (elapsed < 60_000) return t("sync.syncedJustNow");
      return t("sync.syncedAt", {
        time: new Date(runtimeState.lastSyncedAt).toLocaleTimeString(),
      });
    }
    return t("sync.readyToSync");
  })();

  return (
    <div className="flex flex-col gap-6">
      <SettingsHeading
        title={t("sync.title")}
        description={t("sync.simpleDescription")}
      />

      {banner && (
        <div
          role="status"
          className={`flex items-start gap-2 rounded-md border p-3 text-sm ${
            banner.tone === "success"
              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
              : "border-destructive/30 bg-destructive/10 text-destructive"
          }`}
        >
          {banner.tone === "success" ? (
            <CheckCircle2 className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          ) : (
            <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          )}
          <span>{banner.text}</span>
        </div>
      )}

      <div className="flex flex-col gap-4">
        {/* 1. Google Drive Account */}
        <SettingsControlItem
          title={t("sync.statusTitle")}
          description={
            status.kind === "checking"
              ? t("sync.statusChecking")
              : status.kind === "not_configured"
                ? t("sync.statusNotConfiguredDescription")
                : status.kind === "connected"
                  ? status.account.emailAddress
                    ? t("sync.statusConnected", {
                        account: status.account.emailAddress,
                      })
                    : t("sync.statusConnectedUnknown")
                  : status.notice ?? t("sync.statusDisconnected")
          }
          control={
            status.kind === "checking" ? (
              <Button variant="outline" size="sm" disabled>
                <Loader2 className="animate-spin" aria-hidden="true" />
                {t("sync.statusChecking")}
              </Button>
            ) : status.kind === "not_configured" ? (
              <Button variant="outline" size="sm" disabled>
                <CloudOff aria-hidden="true" />
                {t("sync.statusNotConfiguredTitle")}
              </Button>
            ) : status.kind === "connected" ? (
              <Button
                variant="outline"
                size="sm"
                onClick={handleDisconnect}
                disabled={isDisconnecting}
              >
                {isDisconnecting ? (
                  <Loader2 className="animate-spin" aria-hidden="true" />
                ) : (
                  <CloudOff aria-hidden="true" />
                )}
                {isDisconnecting
                  ? t("sync.disconnecting")
                  : t("sync.disconnectButton")}
              </Button>
            ) : (
              <Button size="sm" onClick={connectGoogleDrive}>
                <Cloud aria-hidden="true" />
                {t("sync.connectButton")}
              </Button>
            )
          }
        />

        {status.kind === "connected" && (
          <>
            {/* 2. Sync Switch + Single Status Line */}
            <section className="flex flex-col gap-3 rounded-md border border-border p-4">
              <div className="flex items-center justify-between gap-4">
                <div className="flex flex-col gap-0.5">
                  <h4 className="text-sm font-medium text-primary">
                    {t("sync.syncSwitchTitle")}
                  </h4>
                  <p
                    className={`text-xs ${
                      runtimeState.phase === "error"
                        ? "text-destructive"
                        : "text-muted-foreground"
                    }`}
                  >
                    {statusLine}
                  </p>
                </div>

                <div className="flex items-center gap-2">
                  {runtimeState.phase === "error" ? (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void handleSyncNow()}
                      disabled={!runtimeState.enabled}
                    >
                      <RefreshCw aria-hidden="true" />
                      {t("sync.retryButton")}
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void handleSyncNow()}
                      disabled={
                        !runtimeState.enabled ||
                        !isOnline ||
                        runtimeState.phase === "syncing"
                      }
                    >
                      <RefreshCw
                        className={
                          runtimeState.phase === "syncing" ? "animate-spin" : ""
                        }
                        aria-hidden="true"
                      />
                      {t("sync.syncNowButton")}
                    </Button>
                  )}

                  <button
                    type="button"
                    role="switch"
                    aria-checked={runtimeState.enabled}
                    aria-label={t("sync.syncSwitchTitle")}
                    onClick={() => void handleToggleSync(!runtimeState.enabled)}
                    className={`inline-flex h-[18px] w-8 shrink-0 cursor-pointer items-center rounded-full border border-transparent p-0.5 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background ${
                      runtimeState.enabled
                        ? "bg-brand-800 dark:bg-brand-700"
                        : "bg-input dark:bg-white/20"
                    }`}
                  >
                    <span
                      className={`pointer-events-none block size-3.5 rounded-full bg-white shadow-xs transition-transform duration-150 ease-out ${
                        runtimeState.enabled ? "translate-x-3.5" : "translate-x-0"
                      }`}
                    />
                  </button>
                </div>
              </div>

              {runtimeState.phase === "device_revoked" && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive"
                >
                  <AlertCircle
                    className="mt-0.5 size-4 shrink-0"
                    aria-hidden="true"
                  />
                  <span>{t("sync.deviceRevokedWarning")}</span>
                </div>
              )}

              {runtimeState.phase === "account_mismatch" && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive"
                >
                  <AlertCircle
                    className="mt-0.5 size-4 shrink-0"
                    aria-hidden="true"
                  />
                  <span>{t("sync.accountMismatchWarning")}</span>
                </div>
              )}

              {(runtimeState.phase === "needs_key" ||
                runtimeState.phase === "wrong_key") && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-200"
                >
                  <KeyRound
                    className="mt-0.5 size-4 shrink-0"
                    aria-hidden="true"
                  />
                  <span>
                    {runtimeState.phase === "wrong_key"
                      ? t("sync.wrongKeyWarning")
                      : t("sync.needsKeyWarning")}
                  </span>
                </div>
              )}

              {runtimeState.phase === "needs_join_choice" && (
                <div
                  role="alert"
                  className="flex flex-col gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-900 dark:text-amber-100"
                >
                  <span>{t("sync.joinChoicePrompt")}</span>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="default"
                      onClick={() => void handleSyncNow("merge")}
                    >
                      {t("sync.joinMergeButton")}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void handleSyncNow("replace")}
                    >
                      {t("sync.joinReplaceButton")}
                    </Button>
                  </div>
                </div>
              )}
            </section>

            {/* 3. Add a device / Connect to my other device */}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant={hasStoredKey ? "outline" : "default"}
                onClick={() => setPairingDialogOpen(true)}
              >
                <Smartphone aria-hidden="true" />
                {hasStoredKey
                  ? t("sync.addDeviceButton")
                  : t("sync.connectOtherDeviceButton")}
              </Button>

              {!hasStoredKey && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setRecoveryDialogOpen(true)}
                >
                  <KeyRound aria-hidden="true" />
                  {t("sync.restoreWithPassphraseButton")}
                </Button>
              )}
            </div>

            {/* 4. Recovery Passphrase (prominent only if not set or stale; compact once saved) */}
            {hasStoredKey &&
              (!recoveryState.isSet || recoveryState.stale ? (
                <section className="flex items-center justify-between gap-4 rounded-md border border-amber-500/40 bg-amber-500/5 p-4">
                  <div className="flex flex-col gap-0.5">
                    <h4 className="flex items-center gap-1.5 text-sm font-medium text-primary">
                      <KeyRound
                        className="size-4 text-amber-600"
                        aria-hidden="true"
                      />
                      {recoveryState.stale
                        ? t("sync.recoveryUpdateTitle")
                        : t("sync.recoverySetupTitle")}
                    </h4>
                    <p className="text-xs text-muted-foreground">
                      {t("sync.recoverySetupRecommended")}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setRecoveryDialogOpen(true)}
                  >
                    {recoveryState.stale
                      ? t("sync.recoveryUpdateButton")
                      : t("sync.recoverySetupButton")}
                  </Button>
                </section>
              ) : (
                <div className="flex items-center justify-between gap-2 rounded-md border border-border px-4 py-2.5 text-xs">
                  <span className="font-medium text-emerald-700 dark:text-emerald-300">
                    {t("sync.recoverySavedStatus")}
                  </span>
                  <button
                    type="button"
                    onClick={() => setRecoveryDialogOpen(true)}
                    className="cursor-pointer text-xs text-muted-foreground underline underline-offset-2 hover:text-primary"
                  >
                    {t("sync.recoveryChangeLink")}
                  </button>
                </div>
              ))}

            {/* 5. Real Page Conflicts Notice (only if there are page conflict copies) */}
            {pageConflicts.length > 0 && (
              <section className="flex items-center justify-between gap-3 rounded-md border border-amber-500/40 bg-amber-500/5 px-4 py-3 text-xs">
                <div className="flex items-center gap-2 text-primary">
                  <AlertCircle
                    className="size-4 shrink-0 text-amber-600"
                    aria-hidden="true"
                  />
                  <span>
                    {t("sync.pageConflictsNotice", {
                      count: pageConflicts.length,
                    })}
                  </span>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setConflictsDialogOpen(true)}
                >
                  {t("sync.reviewConflictsButton")}
                </Button>
              </section>
            )}

            {/* 6. Collapsed Advanced Section */}
            <section className="rounded-md border border-border">
              <button
                type="button"
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((prev) => !prev)}
                className="flex w-full cursor-pointer items-center justify-between gap-2 px-4 py-3 text-left text-sm font-medium text-primary hover:bg-muted/40"
              >
                <div className="flex flex-col gap-0.5">
                  <span>{t("sync.advancedToggle")}</span>
                  <span className="text-xs font-normal text-muted-foreground">
                    {t("sync.advancedDescription")}
                  </span>
                </div>
                {advancedOpen ? (
                  <ChevronDown
                    className="size-4 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                ) : (
                  <ChevronRight
                    className="size-4 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                )}
              </button>

              {advancedOpen && (
                <div className="flex flex-col gap-4 border-t border-border p-4">
                  {/* Paired Devices & Revocation */}
                  {hasStoredKey && <DevicesPanel myDeviceId={deviceId ?? null} />}

                  {/* Encrypted Snapshots & Restore */}
                  {hasStoredKey && <SnapshotsPanel />}

                  {/* Restore with Recovery Passphrase */}
                  <div className="flex items-center justify-between gap-3 rounded-md border border-border p-3">
                    <span className="text-xs text-muted-foreground">
                      {t("sync.recoveryDialogTitle")}
                    </span>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setRecoveryDialogOpen(true)}
                    >
                      <KeyRound aria-hidden="true" />
                      {t("sync.restoreWithPassphraseButton")}
                    </Button>
                  </div>

                  {/* Phase 1 Encrypted Smoke Test */}
                  <section className="flex flex-col gap-3 rounded-md border border-border p-4">
                    <div className="flex items-start justify-between gap-4">
                      <div className="flex flex-col gap-1">
                        <h4 className="text-sm font-medium text-primary">
                          {t("sync.testTitle")}
                        </h4>
                        <p className="text-xs text-muted-foreground">
                          {t("sync.testDescription")}
                        </p>
                      </div>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={handleRunSmokeTest}
                        disabled={testResult.kind === "running"}
                      >
                        {testResult.kind === "running" ? (
                          <Loader2
                            className="animate-spin"
                            aria-hidden="true"
                          />
                        ) : (
                          <ShieldCheck aria-hidden="true" />
                        )}
                        {testResult.kind === "running"
                          ? t("sync.testing")
                          : t("sync.testButton")}
                      </Button>
                    </div>

                    {testResult.kind === "passed" && (
                      <div
                        role="status"
                        className="flex flex-col gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-700 dark:text-emerald-300"
                      >
                        <div className="flex items-center gap-2 font-medium">
                          <CheckCircle2
                            className="size-4 shrink-0"
                            aria-hidden="true"
                          />
                          <span>
                            {testResult.deleted
                              ? t("sync.testFileDeleted")
                              : t("sync.testPassed")}
                          </span>
                        </div>
                        <p className="font-mono text-[11px] opacity-80">
                          {t("sync.testFileId", { id: testResult.fileId })}
                        </p>
                        {!testResult.deleted && (
                          <div>
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={isDeletingFile}
                              onClick={() =>
                                handleDeleteTestFile(testResult.fileId)
                              }
                            >
                              <Trash2 aria-hidden="true" />
                              {isDeletingFile
                                ? t("sync.deletingTestFile")
                                : t("sync.deleteTestFile")}
                            </Button>
                          </div>
                        )}
                      </div>
                    )}

                    {testResult.kind === "failed" && (
                      <div
                        role="alert"
                        className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive"
                      >
                        <AlertCircle
                          className="mt-0.5 size-4 shrink-0"
                          aria-hidden="true"
                        />
                        <span>
                          {t("sync.testFailed", { message: testResult.message })}
                        </span>
                      </div>
                    )}
                  </section>

                  {/* Local Change Tracking & Technical Notes */}
                  <section className="rounded-md border border-border bg-muted/30 p-4">
                    <div className="flex flex-col gap-1.5">
                      <h4 className="text-sm font-medium text-primary">
                        {t("sync.localTrackingTitle")}
                      </h4>
                      <p className="text-xs text-muted-foreground">
                        {t("sync.pendingChanges", {
                          count: pendingChangesCount,
                        })}
                      </p>
                      {deviceId && (
                        <p className="font-mono text-[11px] text-muted-foreground">
                          {t("sync.deviceIdLabel", { id: deviceId })}
                        </p>
                      )}
                      <p className="pt-1 text-xs text-muted-foreground">
                        {t("sync.mobileBackgroundNote")}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {t("sync.localKeyNote")}
                      </p>
                    </div>
                  </section>
                </div>
              )}
            </section>

            {/* Dialog: Pair / Add a device */}
            <Dialog
              open={pairingDialogOpen}
              onOpenChange={setPairingDialogOpen}
            >
              <DialogContent className="max-w-lg">
                <DialogHeader>
                  <DialogTitle>
                    {hasStoredKey
                      ? t("sync.addDeviceDialogTitle")
                      : t("sync.connectOtherDeviceDialogTitle")}
                  </DialogTitle>
                </DialogHeader>
                <DialogPanel>
                  <PairingPanel
                    hasWorkspaceKey={Boolean(hasStoredKey)}
                    accountPermissionId={status.account.permissionId}
                    onPaired={async () => {
                      setPairingDialogOpen(false);
                      await setSyncEnabled(true);
                      await triggerSyncNow();
                    }}
                  />
                </DialogPanel>
              </DialogContent>
            </Dialog>

            {/* Dialog: Recovery Passphrase */}
            <Dialog
              open={recoveryDialogOpen}
              onOpenChange={setRecoveryDialogOpen}
            >
              <DialogContent className="max-w-lg">
                <DialogHeader>
                  <DialogTitle>{t("sync.recoveryDialogTitle")}</DialogTitle>
                </DialogHeader>
                <DialogPanel>
                  <RecoveryPanel
                    hasWorkspaceKey={Boolean(hasStoredKey)}
                    accountPermissionId={status.account.permissionId}
                    onRestored={async () => {
                      setRecoveryDialogOpen(false);
                      await setSyncEnabled(true);
                      await triggerSyncNow();
                    }}
                  />
                </DialogPanel>
              </DialogContent>
            </Dialog>

            {/* Dialog: Review Page Conflicts */}
            <Dialog
              open={conflictsDialogOpen}
              onOpenChange={setConflictsDialogOpen}
            >
              <DialogContent className="max-w-lg">
                <DialogHeader>
                  <DialogTitle>
                    {t("sync.reviewConflictsDialogTitle")}
                  </DialogTitle>
                </DialogHeader>
                <DialogPanel>
                  <div className="flex flex-col gap-3">
                    <p className="text-xs text-muted-foreground">
                      {t("sync.conflictsDescription")}
                    </p>
                    <ul className="flex flex-col gap-2">
                      {pageConflicts.map((conflict) => (
                        <li
                          key={conflict.id}
                          className="flex items-center justify-between gap-3 rounded border border-border bg-background p-2.5 text-xs"
                        >
                          <span className="font-medium text-primary">
                            {summarizeConflict(conflict)}
                          </span>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() =>
                              void handleResolveConflict(conflict.id)
                            }
                          >
                            {t("sync.dismissConflictButton")}
                          </Button>
                        </li>
                      ))}
                    </ul>
                  </div>
                </DialogPanel>
              </DialogContent>
            </Dialog>
          </>
        )}
      </div>
    </div>
  );
};
