import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  ShieldAlert,
} from "lucide-react";
import { useLiveQuery } from "dexie-react-hooks";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { db } from "@/lib/db/db";
import {
  evaluatePassphraseStrength,
  RECOVERY_MIN_LENGTH,
  restoreWorkspaceKeyWithPassphrase,
  uploadRecoveryKeyToDrive,
} from "@/lib/sync/recovery";
import { getSyncEngine, getSyncTransport } from "@/lib/sync/runtime";
import { getStoredWorkspaceKey } from "@/lib/sync/workspace-key";

interface RecoveryPanelProps {
  hasWorkspaceKey: boolean;
  accountPermissionId: string | null;
  onRestored: () => Promise<void> | void;
}

export function RecoveryPanel({
  hasWorkspaceKey,
  accountPermissionId,
  onRestored,
}: RecoveryPanelProps) {
  const { t } = useTranslation("settings");
  const [passphrase, setPassphrase] = useState("");
  const [confirmPassphrase, setConfirmPassphrase] = useState("");
  const [showPassphrase, setShowPassphrase] = useState(false);
  const [acknowledgedLossRisk, setAcknowledgedLossRisk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const recoveryMeta = useLiveQuery(async () => {
    const [verRow, atRow, staleRow] = await db.syncMeta.bulkGet([
      "recoveryKeyVersion",
      "recoveryKeyConfiguredAt",
      "recoveryKeyStale",
    ]);
    return {
      configuredVersion: typeof verRow?.value === "number" ? verRow.value : null,
      configuredAt: typeof atRow?.value === "number" ? atRow.value : null,
      stale: staleRow?.value === true,
    };
  }, []);

  const strength = evaluatePassphraseStrength(passphrase);

  const handleSaveRecovery = useCallback(async () => {
    setError(null);
    setSuccess(null);
    if (passphrase.length < RECOVERY_MIN_LENGTH) {
      setError(
        t("sync.recovery.tooShort", { min: RECOVERY_MIN_LENGTH }),
      );
      return;
    }
    if (passphrase !== confirmPassphrase) {
      setError(t("sync.recovery.mismatch"));
      return;
    }
    if (!acknowledgedLossRisk) {
      setError(t("sync.recovery.mustAcknowledge"));
      return;
    }
    setBusy(true);
    try {
      const stored = await getStoredWorkspaceKey(db);
      if (!stored) {
        throw new Error(t("sync.recovery.noKeyYet"));
      }
      const engine = getSyncEngine();
      const folders = await engine.getFolders();
      const { envelope } = await uploadRecoveryKeyToDrive(
        getSyncTransport(),
        folders.rootId,
        stored,
        passphrase,
        { accountPermissionId },
      );
      await db.syncMeta.bulkPut([
        { key: "recoveryKeyVersion", value: stored.keyVersion },
        { key: "recoveryKeyConfiguredAt", value: envelope.createdAt },
        { key: "recoveryKeyStale", value: false },
      ]);
      setPassphrase("");
      setConfirmPassphrase("");
      setAcknowledgedLossRisk(false);
      setSuccess(t("sync.recovery.savedSuccess"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [accountPermissionId, acknowledgedLossRisk, confirmPassphrase, passphrase, t]);

  const handleRestore = useCallback(async () => {
    setError(null);
    setSuccess(null);
    if (!passphrase.trim()) return;
    setBusy(true);
    try {
      // Keep a safety copy of this device's data before loading the other data.
      const { takeSafetyBackup } = await import("@/lib/backup/auto-backup");
      await takeSafetyBackup("before-restore", db);
      const engine = getSyncEngine();
      const folders = await engine.getFolders();
      await restoreWorkspaceKeyWithPassphrase(
        db,
        getSyncTransport(),
        folders.rootId,
        passphrase,
      );
      setPassphrase("");
      setSuccess(t("sync.recovery.restoredSuccess"));
      await onRestored();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [onRestored, passphrase, t]);

  return (
    <div className="space-y-3 rounded-lg border border-border bg-card/50 p-4">
      <div>
        <h3 className="flex items-center gap-2 text-sm font-medium text-foreground">
          <KeyRound className="size-4" aria-hidden="true" />
          {hasWorkspaceKey
            ? t("sync.recovery.titleSet")
            : t("sync.recovery.titleRestore")}
        </h3>
        <p className="mt-1 text-xs text-muted-foreground">
          {hasWorkspaceKey
            ? t("sync.recovery.descriptionSet")
            : t("sync.recovery.descriptionRestore")}
        </p>
      </div>

      {hasWorkspaceKey && recoveryMeta?.stale && (
        <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <span>{t("sync.recovery.staleWarning")}</span>
        </div>
      )}

      {hasWorkspaceKey && recoveryMeta?.configuredAt && !recoveryMeta?.stale && (
        <p className="text-xs text-emerald-700 dark:text-emerald-300">
          {t("sync.recovery.configuredAt", {
            date: new Date(recoveryMeta.configuredAt).toLocaleDateString(),
          })}
        </p>
      )}

      <div className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-muted-foreground">
        <ShieldAlert className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
        <span>{t("sync.recovery.lossWarning")}</span>
      </div>

      {success && (
        <div className="flex items-center gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">
          <CheckCircle2 className="size-4 shrink-0" />
          <span>{success}</span>
        </div>
      )}

      {error && (
        <div className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <AlertCircle className="size-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <Input
            type={showPassphrase ? "text" : "password"}
            value={passphrase}
            onChange={(e) => setPassphrase(e.target.value)}
            placeholder={t("sync.recovery.passphrasePlaceholder")}
            aria-label={t("sync.recovery.passphraseLabel")}
            className="max-w-sm text-xs"
          />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setShowPassphrase((v) => !v)}
            aria-label={
              showPassphrase
                ? t("sync.recovery.hide")
                : t("sync.recovery.show")
            }
          >
            {showPassphrase ? (
              <EyeOff className="size-4" />
            ) : (
              <Eye className="size-4" />
            )}
          </Button>
        </div>

        {hasWorkspaceKey && passphrase.length > 0 && (
          <p className="text-xs text-muted-foreground">
            {t(`sync.recovery.strength.${strength.strength}`)}
          </p>
        )}

        {hasWorkspaceKey && (
          <>
            <Input
              type={showPassphrase ? "text" : "password"}
              value={confirmPassphrase}
              onChange={(e) => setConfirmPassphrase(e.target.value)}
              placeholder={t("sync.recovery.confirmPlaceholder")}
              aria-label={t("sync.recovery.confirmLabel")}
              className="max-w-sm text-xs"
            />
            <label className="flex items-start gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={acknowledgedLossRisk}
                onChange={(e) => setAcknowledgedLossRisk(e.target.checked)}
                className="mt-0.5"
              />
              <span>{t("sync.recovery.acknowledgeCheckbox")}</span>
            </label>
            <Button
              size="sm"
              disabled={busy || !passphrase || !confirmPassphrase}
              onClick={() => void handleSaveRecovery()}
            >
              {busy && <Loader2 className="size-4 animate-spin" />}
              {recoveryMeta?.configuredAt
                ? t("sync.recovery.updateButton")
                : t("sync.recovery.saveButton")}
            </Button>
          </>
        )}

        {!hasWorkspaceKey && (
          <Button
            size="sm"
            disabled={busy || !passphrase.trim()}
            onClick={() => void handleRestore()}
          >
            {busy && <Loader2 className="size-4 animate-spin" />}
            {t("sync.recovery.restoreButton")}
          </Button>
        )}
      </div>
    </div>
  );
}
