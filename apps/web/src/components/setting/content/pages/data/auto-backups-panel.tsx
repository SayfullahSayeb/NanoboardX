import { History, Loader2, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  AUTO_BACKUPS_CHANGED_EVENT,
  downloadDriveBackup,
  getLastAutoBackupWarning,
  isAutoBackupEnabled,
  listDriveBackups,
  listLocalBackups,
  readLocalBackup,
  runDailyBackupIfDue,
  setAutoBackupEnabled,
  type AutoBackupKind,
} from "@/lib/backup/auto-backup";
import { formatBytes } from "@/lib/backup/storage-status";
import type { BackupDocument } from "@/lib/backup/types";
import { restoreBackupAsLocalChanges } from "@/lib/backup/restore-propagate";
import { db } from "@/lib/db/db";
import { toast } from "@/lib/toast";

interface BackupListItem {
  key: string;
  source: "local" | "drive";
  id: string;
  createdAt: number;
  size: number;
  kind: AutoBackupKind | "drive";
}

function formatWhen(ms: number): string {
  return new Date(ms).toLocaleString();
}

export function AutoBackupsPanel() {
  const { t } = useTranslation("settings");
  const [enabled, setEnabled] = useState(true);
  const [items, setItems] = useState<BackupListItem[]>([]);
  const [warning, setWarning] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<BackupListItem | null>(null);
  const [restoring, setRestoring] = useState(false);

  const refresh = useCallback(async () => {
    setEnabled(await isAutoBackupEnabled());
    setWarning(await getLastAutoBackupWarning());
    const local = await listLocalBackups();
    const drive = await listDriveBackups();
    const list: BackupListItem[] = [
      ...local.map((b) => ({
        key: `local:${b.id}`,
        source: "local" as const,
        id: b.id,
        createdAt: b.createdAt,
        size: b.size,
        kind: b.kind,
      })),
      ...drive.map((b) => ({
        key: `drive:${b.fileId}`,
        source: "drive" as const,
        id: b.fileId,
        createdAt: b.createdAt,
        size: b.size,
        kind: "drive" as const,
      })),
    ].sort((a, b) => b.createdAt - a.createdAt);
    setItems(list);
  }, []);

  useEffect(() => {
    void refresh();
    const onChange = () => void refresh();
    window.addEventListener(AUTO_BACKUPS_CHANGED_EVENT, onChange);
    return () => window.removeEventListener(AUTO_BACKUPS_CHANGED_EVENT, onChange);
  }, [refresh]);

  const lastBackupAt = items.length > 0 ? items[0]!.createdAt : null;

  const handleToggle = async () => {
    const next = !enabled;
    setEnabled(next);
    await setAutoBackupEnabled(next);
    if (next) await runDailyBackupIfDue();
    await refresh();
  };

  const handleBackupNow = async () => {
    setBusy(true);
    try {
      await runDailyBackupIfDue({ force: true });
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmRestore = async () => {
    if (!pending) return;
    setRestoring(true);
    try {
      const document: BackupDocument =
        pending.source === "local"
          ? await readLocalBackup(pending.id)
          : await downloadDriveBackup(pending.id);
      await restoreBackupAsLocalChanges(db, document);
      try {
        const runtime = await import("@/lib/sync/runtime");
        if (runtime.getSyncRuntimeState().enabled) {
          await runtime.triggerSyncNow();
        }
      } catch {
        // Sync will push the restore on its next cycle.
      }
      toast.success(t("data.autoBackups.restored"));
      window.location.reload();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : t("data.autoBackups.restoreFailed"),
      );
      setRestoring(false);
    }
  };

  return (
    <section className="flex flex-col gap-3 rounded-md border border-border p-4">
      <div className="flex items-start justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h4 className="flex items-center gap-1.5 text-sm font-medium text-primary">
            <History className="size-4" aria-hidden="true" />
            {t("data.autoBackups.title")}
          </h4>
          <p className="text-xs text-muted-foreground">
            {t("data.autoBackups.description")}
          </p>
          <p className="text-xs text-muted-foreground">
            {lastBackupAt
              ? t("data.autoBackups.lastBackup", { time: formatWhen(lastBackupAt) })
              : t("data.autoBackups.neverBackedUp")}
          </p>
          {warning === "storage-low" && (
            <p className="text-xs text-amber-700 dark:text-amber-300">
              {t("data.autoBackups.storageLow")}
            </p>
          )}
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label={t("data.autoBackups.title")}
          onClick={() => void handleToggle()}
          className={`inline-flex h-[18px] w-8 shrink-0 cursor-pointer items-center rounded-full border border-transparent p-0.5 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring ${
            enabled ? "bg-brand-800 dark:bg-brand-700" : "bg-input dark:bg-white/20"
          }`}
        >
          <span
            className={`pointer-events-none block size-3.5 rounded-full bg-white shadow-xs transition-transform duration-150 ease-out ${
              enabled ? "translate-x-3.5" : "translate-x-0"
            }`}
          />
        </button>
      </div>

      <div className="flex flex-col gap-2 border-t border-border/60 pt-3">
        <div className="flex items-center justify-between gap-2">
          <h5 className="text-xs font-medium text-primary">
            {t("data.autoBackups.restoreFromBackup")}
          </h5>
          <Button size="sm" variant="outline" onClick={() => void handleBackupNow()} disabled={busy}>
            {busy && <Loader2 className="animate-spin" aria-hidden="true" />}
            {t("data.autoBackups.backUpNow")}
          </Button>
        </div>
        {items.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("data.autoBackups.noBackups")}</p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {items.map((item) => (
              <li
                key={item.key}
                className="flex items-center justify-between gap-3 rounded border border-border bg-background px-2.5 py-2 text-xs"
              >
                <div className="flex flex-col">
                  <span className="font-medium text-primary">{formatWhen(item.createdAt)}</span>
                  <span className="text-muted-foreground">
                    {item.source === "local"
                      ? t("data.autoBackups.sourceThisDevice")
                      : t("data.autoBackups.sourceGoogleDrive")}
                    {" · "}
                    {formatBytes(item.size)}
                    {item.kind === "before-restore" || item.kind === "before-replace"
                      ? ` · ${t("data.autoBackups.safetyCopy")}`
                      : ""}
                  </span>
                </div>
                <Button size="sm" variant="outline" onClick={() => setPending(item)}>
                  <RotateCcw aria-hidden="true" />
                  {t("data.autoBackups.restoreButton")}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <Dialog open={pending !== null} onOpenChange={(open) => !open && !restoring && setPending(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t("data.autoBackups.confirmTitle")}</DialogTitle>
            <DialogDescription>
              {t("data.autoBackups.confirmDescription", {
                date: pending ? formatWhen(pending.createdAt) : "",
              })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPending(null)} disabled={restoring}>
              {t("data.autoBackups.cancel")}
            </Button>
            <Button onClick={() => void handleConfirmRestore()} disabled={restoring}>
              {restoring && <Loader2 className="animate-spin" aria-hidden="true" />}
              {t("data.autoBackups.restoreButton")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
