import {
  AlertCircle,
  Check,
  Laptop,
  Loader2,
  Pencil,
  ShieldOff,
} from "lucide-react";
import { useLiveQuery } from "dexie-react-hooks";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { db } from "@/lib/db/db";
import { getSyncEngine, triggerSyncNow } from "@/lib/sync/runtime";

interface DevicesPanelProps {
  myDeviceId: string | null;
}

export function DevicesPanel({ myDeviceId }: DevicesPanelProps) {
  const { t } = useTranslation("settings");
  const devices = useLiveQuery(
    () => db.syncDevices.orderBy("lastSeenAt").reverse().toArray(),
    [],
  );

  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const passwordMode =
    useLiveQuery(
      async () => (await db.syncMeta.get("encryptionMode"))?.value === "password",
      [],
      false,
    ) ?? false;

  const handleSaveName = useCallback(async () => {
    if (!nameDraft.trim()) return;
    setBusyId("rename");
    setError(null);
    try {
      const engine = getSyncEngine();
      await engine.renameThisDevice(nameDraft.trim());
      setEditingName(false);
      await triggerSyncNow();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }, [nameDraft]);

  const handleRevoke = useCallback(
    async (targetDeviceId: string) => {
      setBusyId(targetDeviceId);
      setError(null);
      setNotice(null);
      try {
        const engine = getSyncEngine();
        const res = await engine.revokeDevice(targetDeviceId);
        setConfirmRevokeId(null);
        setNotice(
          t("sync.devices.revokedSuccess", {
            version: res.newKeyVersion,
          }),
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyId(null);
      }
    },
    [t],
  );

  return (
    <div className="space-y-3 rounded-lg border border-border bg-card/50 p-4">
      <div>
        <h3 className="flex items-center gap-2 text-sm font-medium text-foreground">
          <Laptop className="size-4" aria-hidden="true" />
          {t("sync.devices.title")}
        </h3>
        <p className="mt-1 text-xs text-muted-foreground">
          {t("sync.devices.description")}
        </p>
      </div>

      {notice && (
        <p className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">
          {notice}
        </p>
      )}
      {error && (
        <div className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <AlertCircle className="size-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {!devices || devices.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {t("sync.devices.empty")}
        </p>
      ) : (
        <div className="space-y-2">
          {devices.map((dev) => {
            const isThisDevice = dev.deviceId === myDeviceId;
            return (
              <div
                key={dev.deviceId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background px-3 py-2"
              >
                <div className="min-w-0 flex-1">
                  {isThisDevice && editingName ? (
                    <div className="flex items-center gap-2">
                      <Input
                        value={nameDraft}
                        onChange={(e) => setNameDraft(e.target.value)}
                        className="h-7 max-w-xs text-xs"
                        aria-label={t("sync.devices.renameLabel")}
                      />
                      <Button
                        size="sm"
                        disabled={busyId === "rename"}
                        onClick={() => void handleSaveName()}
                      >
                        <Check className="size-3.5" />
                      </Button>
                    </div>
                  ) : (
                    <div className="flex items-center gap-2">
                      <span className="truncate text-xs font-medium text-foreground">
                        {dev.name || dev.deviceId}
                      </span>
                      {isThisDevice && (
                        <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                          {t("sync.devices.thisDevice")}
                        </span>
                      )}
                      {dev.status === "revoked" && (
                        <span className="rounded bg-destructive/10 px-1.5 py-0.5 text-[10px] font-medium text-destructive">
                          {t("sync.devices.revokedBadge")}
                        </span>
                      )}
                    </div>
                  )}
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    {t("sync.devices.lastSeen", {
                      time: new Date(dev.lastSeenAt).toLocaleString(),
                    })}
                  </p>
                </div>

                <div className="flex items-center gap-1.5">
                  {isThisDevice && !editingName && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setNameDraft(dev.name || "");
                        setEditingName(true);
                      }}
                    >
                      <Pencil className="size-3.5" />
                      {t("sync.devices.renameButton")}
                    </Button>
                  )}

                  {!isThisDevice && dev.status === "active" && (
                    <>
                      {confirmRevokeId === dev.deviceId ? (
                        <div className="flex items-center gap-1.5">
                          <Button
                            size="sm"
                            variant="destructive"
                            disabled={busyId === dev.deviceId}
                            onClick={() => void handleRevoke(dev.deviceId)}
                          >
                            {busyId === dev.deviceId && (
                              <Loader2 className="size-3.5 animate-spin" />
                            )}
                            {t("sync.devices.confirmRevoke")}
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => setConfirmRevokeId(null)}
                          >
                            {t("sync.pairing.cancel")}
                          </Button>
                        </div>
                      ) : (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => setConfirmRevokeId(dev.deviceId)}
                        >
                          <ShieldOff className="size-3.5" />
                          {passwordMode
                              ? t("sync.devices.revokeButton")
                              : t("sync.devices.revokeButtonSimple")}
                        </Button>
                      )}
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <p className="text-[11px] text-muted-foreground">
        {passwordMode
          ? t("sync.devices.revokeHonestLimit")
          : t("sync.devices.removeSimpleNote")}
      </p>
    </div>
  );
}
