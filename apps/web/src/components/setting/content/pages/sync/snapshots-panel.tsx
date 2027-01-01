import {
  AlertCircle,
  CheckCircle2,
  History,
  Loader2,
  RefreshCw,
  RotateCcw,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { getSyncEngine } from "@/lib/sync/runtime";
import type { DiscoveredSnapshot } from "@/lib/sync/snapshots";

export function SnapshotsPanel() {
  const { t } = useTranslation("settings");
  const [snapshots, setSnapshots] = useState<DiscoveredSnapshot[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmRestoreId, setConfirmRestoreId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadSnapshots = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await getSyncEngine().listSnapshots();
      setSnapshots(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSnapshots();
  }, [loadSnapshots]);

  const handleCreateSnapshot = useCallback(async () => {
    setBusyId("create");
    setError(null);
    setNotice(null);
    try {
      await getSyncEngine().createSnapshotNow();
      setNotice(t("sync.snapshots.createdSuccess"));
      await loadSnapshots();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }, [loadSnapshots, t]);

  const handleRestore = useCallback(
    async (snapshotId: string) => {
      setBusyId(snapshotId);
      setError(null);
      setNotice(null);
      try {
        await getSyncEngine().restoreSnapshot(snapshotId);
        setConfirmRestoreId(null);
        setNotice(t("sync.snapshots.restoredSuccess"));
        await loadSnapshots();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyId(null);
      }
    },
    [loadSnapshots, t],
  );

  return (
    <div className="space-y-3 rounded-lg border border-border bg-card/50 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-medium text-foreground">
            <History className="size-4" aria-hidden="true" />
            {t("sync.snapshots.title")}
          </h3>
          <p className="mt-1 text-xs text-muted-foreground">
            {t("sync.snapshots.description")}
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            size="sm"
            variant="outline"
            disabled={loading}
            onClick={() => void loadSnapshots()}
          >
            <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={busyId === "create"}
            onClick={() => void handleCreateSnapshot()}
          >
            {busyId === "create" && (
              <Loader2 className="size-3.5 animate-spin" />
            )}
            {t("sync.snapshots.createNow")}
          </Button>
        </div>
      </div>

      {notice && (
        <div className="flex items-center gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">
          <CheckCircle2 className="size-4 shrink-0" />
          <span>{notice}</span>
        </div>
      )}
      {error && (
        <div className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <AlertCircle className="size-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {snapshots.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {loading
            ? t("sync.snapshots.loading")
            : t("sync.snapshots.empty")}
        </p>
      ) : (
        <div className="space-y-2">
          {snapshots.slice(0, 8).map((snap) => (
            <div
              key={snap.payload.snapshotId}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background px-3 py-2"
            >
              <div>
                <p className="text-xs font-medium text-foreground">
                  {new Date(snap.payload.createdAt).toLocaleString()}
                </p>
                <p className="text-[11px] text-muted-foreground">
                  {t("sync.snapshots.summary", {
                    projects: snap.payload.tables.projects?.length ?? 0,
                    tasks: snap.payload.tables.tasks?.length ?? 0,
                    pages: snap.payload.tables.pages?.length ?? 0,
                  })}
                </p>
              </div>
              {confirmRestoreId === snap.payload.snapshotId ? (
                <div className="flex items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="destructive"
                    disabled={busyId === snap.payload.snapshotId}
                    onClick={() => void handleRestore(snap.payload.snapshotId)}
                  >
                    {busyId === snap.payload.snapshotId && (
                      <Loader2 className="size-3.5 animate-spin" />
                    )}
                    {t("sync.snapshots.confirmRestore")}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setConfirmRestoreId(null)}
                  >
                    {t("sync.pairing.cancel")}
                  </Button>
                </div>
              ) : (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setConfirmRestoreId(snap.payload.snapshotId)}
                >
                  <RotateCcw className="size-3.5" />
                  {t("sync.snapshots.restoreButton")}
                </Button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
