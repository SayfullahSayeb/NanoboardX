import {
  AlertCircle,
  Check,
  CheckCircle2,
  Cloud,
  CloudOff,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { useLiveQuery } from "dexie-react-hooks";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { db } from "@/lib/db/db";
import type { SyncConflictRecord } from "@/lib/db/schema";
import {
  decryptJson,
  encryptJson,
  getOrCreateLocalTestKey,
} from "@/lib/sync/crypto";
import {
  type DriveAccountInfo,
  deleteFile,
  downloadFile,
  findOrCreateFolder,
  findOrCreateWorkspaceFolder,
  generateFileId,
  getDriveAccountInfo,
  uploadFile,
} from "@/lib/sync/drive-transport";
import {
  SyncAuthError,
  connectGoogleDrive,
  disconnectGoogleDrive,
  getAccessToken,
} from "@/lib/sync/google-auth";
import {
  getSyncRuntimeState,
  setSyncEnabled,
  startSyncRuntime,
  subscribeSyncRuntime,
  triggerSyncNow,
  type SyncRuntimeState,
} from "@/lib/sync/runtime";
import {
  exportWorkspaceKeyCode,
  importWorkspaceKeyFromCode,
} from "@/lib/sync/workspace-key";
import { SettingsControlItem } from "../../../control-item";
import { SettingsHeading } from "../../../heading";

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
  kind: "nanoboardx-phase1-test";
  nonce: string;
  createdAt: string;
}

const CALLBACK_NOTICE_KEY = "nbx.sync.callbackNotice";

export function consumeSyncCallbackNotice(): {
  type: "connected" | "error";
  reason?: string;
} | null {
  try {
    const raw = window.sessionStorage.getItem(CALLBACK_NOTICE_KEY);
    if (!raw) return null;
    window.sessionStorage.removeItem(CALLBACK_NOTICE_KEY);
    return JSON.parse(raw) as { type: "connected" | "error"; reason?: string };
  } catch {
    return null;
  }
}

export function storeSyncCallbackNotice(notice: {
  type: "connected" | "error";
  reason?: string;
}): void {
  try {
    window.sessionStorage.setItem(CALLBACK_NOTICE_KEY, JSON.stringify(notice));
  } catch {
    // Ignore storage errors
  }
}

function summarizeConflict(conflict: SyncConflictRecord): string {
  const local = conflict.localValue as Record<string, unknown> | undefined;
  if (
    conflict.kind === "page_conflict_copy" &&
    typeof local?.conflictCopyTitle === "string"
  ) {
    return local.conflictCopyTitle;
  }
  if (conflict.kind === "task_number_remap") {
    const remapped =
      local?.remappedTo ??
      (conflict.remoteValue as Record<string, unknown> | undefined)?.remappedTo;
    if (remapped !== undefined) {
      return `#${String(remapped)}`;
    }
  }
  if (conflict.kind === "field_conflict" && typeof local?.field === "string") {
    return local.field;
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
  const [runtimeState, setRuntimeState] = useState<SyncRuntimeState>(() =>
    getSyncRuntimeState(),
  );

  // Interim Phase 3 sync key export/import UI state
  const [exportedKey, setExportedKey] = useState<string | null>(null);
  const [showKey, setShowKey] = useState(false);
  const [copiedKey, setCopiedKey] = useState(false);
  const [importInput, setImportInput] = useState("");
  const [keyMessage, setKeyMessage] = useState<{
    tone: "success" | "error";
    text: string;
  } | null>(null);

  const pendingChangesCount =
    useLiveQuery(
      () =>
        db.syncOutbox
          .where("status")
          .anyOf(["pending", "uploading"])
          .count(),
      [],
      0,
    ) ?? 0;

  const openConflicts =
    useLiveQuery(
      () => db.syncConflicts.where("status").equals("open").toArray(),
      [],
      [] as SyncConflictRecord[],
    ) ?? [];

  const hasStoredKey =
    useLiveQuery(
      async () => Boolean((await db.syncMeta.get("workspaceKeyRaw"))?.value),
      [],
      false,
    ) ?? false;

  useEffect(() => {
    const unsub = subscribeSyncRuntime(setRuntimeState);
    void startSyncRuntime();
    return unsub;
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
        case "not_configured":
          return t("sync.callbackErrors.not_configured");
        case "access_denied":
          return t("sync.callbackErrors.access_denied");
        case "invalid_state":
          return t("sync.callbackErrors.invalid_state");
        case "token_exchange_failed":
          return t("sync.callbackErrors.token_exchange_failed");
        case "missing_refresh_token":
          return t("sync.callbackErrors.missing_refresh_token");
        case "server_config":
          return t("sync.callbackErrors.server_config");
        default:
          return t("sync.callbackErrors.oauth_error");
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
        if (err.code === "no_session" || err.code === "invalid_cookie") {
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
        if (err.code === "forbidden_origin") {
          setStatus({
            kind: "disconnected",
            notice: t("sync.errors.forbidden_origin"),
          });
          return;
        }
        if (err.code === "network") {
          setStatus({
            kind: "disconnected",
            notice: t("sync.errors.network"),
          });
          return;
        }
      }
      setStatus({
        kind: "disconnected",
        notice: t("sync.errors.generic", {
          message: err instanceof Error ? err.message : String(err),
        }),
      });
    }
  }, [t]);

  useEffect(() => {
    const notice = consumeSyncCallbackNotice();
    if (notice) {
      if (notice.type === "connected") {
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
        text: t("sync.errors.generic", {
          message: err instanceof Error ? err.message : String(err),
        }),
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

  const handleRevealKey = async () => {
    if (showKey) {
      setShowKey(false);
      setExportedKey(null);
      return;
    }
    const code = await exportWorkspaceKeyCode(db);
    if (!code) {
      setKeyMessage({ tone: "error", text: t("sync.keyNotGeneratedYet") });
      return;
    }
    setExportedKey(code);
    setShowKey(true);
    setKeyMessage(null);
  };

  const handleCopyKey = async () => {
    if (!exportedKey) return;
    try {
      await navigator.clipboard.writeText(exportedKey);
      setCopiedKey(true);
      setTimeout(() => setCopiedKey(false), 2000);
    } catch {
      setKeyMessage({ tone: "error", text: t("sync.keyCopyFailed") });
    }
  };

  const handleImportKey = async () => {
    setKeyMessage(null);
    try {
      await importWorkspaceKeyFromCode(db, importInput);
      setImportInput("");
      setExportedKey(null);
      setShowKey(false);
      setKeyMessage({ tone: "success", text: t("sync.keyImported") });
      if (runtimeState.enabled) {
        void triggerSyncNow();
      }
    } catch (err) {
      setKeyMessage({
        tone: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    }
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
        kind: "nanoboardx-phase1-test",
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

      if (
        decrypted.kind !== payload.kind ||
        decrypted.nonce !== payload.nonce ||
        decrypted.createdAt !== payload.createdAt
      ) {
        throw new Error("Decrypted payload did not match original data.");
      }

      setTestResult({ kind: "passed", fileId: uploaded.id });
    } catch (err) {
      setTestResult({
        kind: "failed",
        message: err instanceof Error ? err.message : String(err),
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
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setDeletingFile(false);
    }
  };

  const formattedLastSynced = runtimeState.lastSyncedAt
    ? new Date(runtimeState.lastSyncedAt).toLocaleTimeString()
    : null;

  return (
    <div className="flex flex-col gap-6">
      <SettingsHeading
        title={t("sync.title")}
        description={t("sync.description")}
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
            {/* Automatic Multi-Device Sync Controls */}
            <section className="flex flex-col gap-3 rounded-md border border-border p-4">
              <div className="flex items-start justify-between gap-4">
                <div className="flex flex-col gap-1">
                  <h4 className="text-sm font-medium text-primary">
                    {t("sync.autoSyncTitle")}
                  </h4>
                  <p className="text-xs text-muted-foreground">
                    {t("sync.autoSyncDescription")}
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={runtimeState.enabled}
                  aria-label={t("sync.autoSyncTitle")}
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

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
                <div className="flex flex-col gap-0.5 text-xs text-muted-foreground">
                  <span>
                    {runtimeState.phase === "syncing"
                      ? t("sync.statusSyncing")
                      : formattedLastSynced
                        ? t("sync.lastSyncedAt", { time: formattedLastSynced })
                        : t("sync.neverSynced")}
                  </span>
                  <span>
                    {t("sync.pendingChanges", { count: pendingChangesCount })}
                  </span>
                </div>

                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void handleSyncNow()}
                  disabled={
                    !runtimeState.enabled || runtimeState.phase === "syncing"
                  }
                >
                  <RefreshCw
                    className={
                      runtimeState.phase === "syncing" ? "animate-spin" : ""
                    }
                    aria-hidden="true"
                  />
                  {runtimeState.phase === "syncing"
                    ? t("sync.syncingNow")
                    : t("sync.syncNowButton")}
                </Button>
              </div>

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

              {runtimeState.phase === "error" && runtimeState.lastError && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive"
                >
                  <AlertCircle
                    className="mt-0.5 size-4 shrink-0"
                    aria-hidden="true"
                  />
                  <span>
                    {t("sync.syncError", { message: runtimeState.lastError })}
                  </span>
                </div>
              )}

              <p className="text-[11px] text-muted-foreground">
                {t("sync.mobileBackgroundNote")}
              </p>
            </section>

            {/* Interim Phase 3 Sync Key Export / Import */}
            <section className="flex flex-col gap-3 rounded-md border border-border p-4">
              <div className="flex flex-col gap-1">
                <h4 className="flex items-center gap-1.5 text-sm font-medium text-primary">
                  <KeyRound className="size-4" aria-hidden="true" />
                  {t("sync.syncKeyTitle")}
                </h4>
                <p className="text-xs text-muted-foreground">
                  {t("sync.syncKeyDescription")}
                </p>
              </div>

              {hasStoredKey && (
                <div className="flex flex-col gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void handleRevealKey()}
                    >
                      {showKey ? (
                        <EyeOff aria-hidden="true" />
                      ) : (
                        <Eye aria-hidden="true" />
                      )}
                      {showKey
                        ? t("sync.hideKeyButton")
                        : t("sync.revealKeyButton")}
                    </Button>
                    {showKey && exportedKey && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => void handleCopyKey()}
                      >
                        {copiedKey ? (
                          <Check aria-hidden="true" />
                        ) : (
                          <Copy aria-hidden="true" />
                        )}
                        {copiedKey
                          ? t("sync.copiedKeyButton")
                          : t("sync.copyKeyButton")}
                      </Button>
                    )}
                  </div>
                  {showKey && exportedKey && (
                    <code className="break-all rounded border border-border bg-muted px-2.5 py-2 font-mono text-[11px] text-primary select-all">
                      {exportedKey}
                    </code>
                  )}
                </div>
              )}

              <div className="flex flex-col gap-2 border-t border-border/60 pt-3">
                <label
                  htmlFor="nbx-import-sync-key"
                  className="text-xs font-medium text-primary"
                >
                  {t("sync.importKeyLabel")}
                </label>
                <div className="flex flex-wrap gap-2">
                  <Input
                    id="nbx-import-sync-key"
                    type="password"
                    value={importInput}
                    onChange={(e) => setImportInput(e.target.value)}
                    placeholder="nbx1_..."
                    className="h-8 flex-1 font-mono text-xs"
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!importInput.trim()}
                    onClick={() => void handleImportKey()}
                  >
                    {t("sync.importKeyButton")}
                  </Button>
                </div>
              </div>

              {keyMessage && (
                <p
                  className={`text-xs ${
                    keyMessage.tone === "success"
                      ? "text-emerald-700 dark:text-emerald-300"
                      : "text-destructive"
                  }`}
                >
                  {keyMessage.text}
                </p>
              )}
            </section>

            {/* Open Sync Conflicts */}
            {openConflicts.length > 0 && (
              <section className="flex flex-col gap-3 rounded-md border border-amber-500/40 bg-amber-500/5 p-4">
                <div className="flex flex-col gap-1">
                  <h4 className="flex items-center gap-1.5 text-sm font-medium text-primary">
                    <AlertCircle
                      className="size-4 text-amber-600"
                      aria-hidden="true"
                    />
                    {t("sync.conflictsTitle", { count: openConflicts.length })}
                  </h4>
                  <p className="text-xs text-muted-foreground">
                    {t("sync.conflictsDescription")}
                  </p>
                </div>
                <ul className="flex flex-col gap-2">
                  {openConflicts.map((conflict) => (
                    <li
                      key={conflict.id}
                      className="flex items-center justify-between gap-3 rounded border border-border bg-background p-2.5 text-xs"
                    >
                      <div className="flex flex-col gap-0.5">
                        <span className="font-medium text-primary">
                          {conflict.table} · {conflict.kind}
                        </span>
                        <span className="text-muted-foreground">
                          {summarizeConflict(conflict)}
                        </span>
                      </div>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => void handleResolveConflict(conflict.id)}
                      >
                        {t("sync.dismissConflictButton")}
                      </Button>
                    </li>
                  ))}
                </ul>
              </section>
            )}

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
                    <Loader2 className="animate-spin" aria-hidden="true" />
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
                        onClick={() => handleDeleteTestFile(testResult.fileId)}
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
          </>
        )}

        <section className="rounded-md border border-border bg-muted/30 p-4">
          <div className="flex flex-col gap-1.5">
            <h4 className="text-sm font-medium text-primary">
              {t("sync.localTrackingTitle")}
            </h4>
            <p className="text-xs text-muted-foreground">
              {t("sync.pendingChanges", { count: pendingChangesCount })}
            </p>
            {deviceId && (
              <p className="font-mono text-[11px] text-muted-foreground">
                {t("sync.deviceIdLabel", { id: deviceId })}
              </p>
            )}
            <p className="pt-1 text-xs text-muted-foreground">
              {t("sync.localKeyNote")}
            </p>
          </div>
        </section>
      </div>
    </div>
  );
};
