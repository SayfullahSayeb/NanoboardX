import {
  AlertCircle,
  CheckCircle2,
  Cloud,
  CloudOff,
  Loader2,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { useLiveQuery } from "dexie-react-hooks";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { db } from "@/lib/db/db";
import { getOrInitDeviceId } from "@/lib/sync/middleware";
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
  const pendingChangesCount =
    useLiveQuery(
      () => db.syncOutbox.where("status").equals("pending").count(),
      [],
      0,
    ) ?? 0;

  useEffect(() => {
    let active = true;
    void getOrInitDeviceId(db)
      .then((id) => {
        if (active) setDeviceId(id);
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
      const message = err instanceof Error ? err.message : String(err);
      setStatus({
        kind: "disconnected",
        notice: t("sync.errors.generic", { message }),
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
    try {
      await disconnectGoogleDrive();
      setTestResult({ kind: "idle" });
      setStatus({ kind: "disconnected" });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setBanner({
        tone: "error",
        text: t("sync.errors.generic", { message }),
      });
    } finally {
      setDisconnecting(false);
    }
  };

  const handleRunEncryptedTest = async () => {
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
      const encryptedBytes = await encryptJson(payload, key, fileId);
      const fileName = `test-${Date.now()}.nbx.json`;

      const uploaded = await uploadFile(accessToken, {
        id: fileId,
        name: fileName,
        parentId: testFolder.id,
        mimeType: "application/json",
        body: encryptedBytes,
      });

      const downloadedBytes = await downloadFile(accessToken, uploaded.id);
      const decrypted = await decryptJson<Phase1TestPayload>(
        downloadedBytes,
        key,
        uploaded.id,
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
      if (err instanceof SyncAuthError && err.code === "invalid_grant") {
        setStatus({
          kind: "disconnected",
          notice: t("sync.errors.invalid_grant"),
        });
      }
      const message = err instanceof Error ? err.message : String(err);
      setTestResult({ kind: "failed", message });
    }
  };

  const handleDeleteTestFile = async (fileId: string) => {
    setDeletingFile(true);
    try {
      const accessToken = await getAccessToken();
      await deleteFile(accessToken, fileId);
      setTestResult({ kind: "passed", fileId, deleted: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setTestResult({ kind: "failed", message });
    } finally {
      setDeletingFile(false);
    }
  };

  const statusDescription = (() => {
    switch (status.kind) {
      case "checking":
        return t("sync.statusChecking");
      case "not_configured":
        return t("sync.statusNotConfiguredDescription");
      case "disconnected":
        return status.notice ?? t("sync.statusDisconnected");
      case "connected": {
        const accountLabel =
          status.account.emailAddress ?? status.account.displayName;
        return accountLabel
          ? t("sync.statusConnected", { account: accountLabel })
          : t("sync.statusConnectedUnknown");
      }
    }
  })();

  return (
    <div className="size-full">
      <SettingsHeading
        title={t("sync.title")}
        description={t("sync.description")}
      />

      {banner && (
        <div
          role="status"
          className={
            banner.tone === "success"
              ? "mt-5 flex items-start gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2.5 text-xs text-emerald-700 dark:text-emerald-300"
              : "mt-5 flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-xs text-destructive"
          }
        >
          {banner.tone === "success" ? (
            <CheckCircle2 className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          ) : (
            <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          )}
          <span>{banner.text}</span>
        </div>
      )}

      <div className="mt-7 flex w-full flex-col gap-6">
        {status.kind === "not_configured" ? (
          <div className="rounded-md border border-border bg-muted/40 p-4">
            <div className="flex items-start gap-2.5">
              <CloudOff
                className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
              <div className="flex flex-col gap-1">
                <h4 className="text-sm font-medium text-primary">
                  {t("sync.statusNotConfiguredTitle")}
                </h4>
                <p className="text-xs text-muted-foreground">
                  {t("sync.statusNotConfiguredDescription")}
                </p>
              </div>
            </div>
          </div>
        ) : (
          <section>
            <SettingsControlItem
              title={t("sync.statusTitle")}
              description={statusDescription}
              control={
                status.kind === "checking" ? (
                  <Button size="sm" variant="outline" disabled>
                    <Loader2 className="animate-spin" aria-hidden="true" />
                    {t("sync.statusChecking")}
                  </Button>
                ) : status.kind === "connected" ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={isDisconnecting}
                    onClick={handleDisconnect}
                  >
                    <CloudOff aria-hidden="true" />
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
          </section>
        )}

        {status.kind === "connected" && (
          <section className="flex flex-col gap-3 border-t border-border pt-4">
            <SettingsControlItem
              title={t("sync.testTitle")}
              description={t("sync.testDescription")}
              control={
                <Button
                  size="sm"
                  disabled={testResult.kind === "running"}
                  onClick={handleRunEncryptedTest}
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
              }
            />

            {testResult.kind === "passed" && (
              <div
                role="status"
                className="flex flex-col gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-700 dark:text-emerald-300"
              >
                <div className="flex items-start gap-2">
                  <CheckCircle2
                    className="mt-0.5 size-4 shrink-0"
                    aria-hidden="true"
                  />
                  <div className="flex flex-col gap-0.5">
                    <span className="font-medium">{t("sync.testPassed")}</span>
                    <span className="font-mono text-[11px] opacity-85">
                      {t("sync.testFileId", { id: testResult.fileId })}
                    </span>
                    {testResult.deleted && (
                      <span>{t("sync.testFileDeleted")}</span>
                    )}
                  </div>
                </div>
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
