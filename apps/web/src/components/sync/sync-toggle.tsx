import { RefreshCw, Cloud, CloudOff } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  getSyncRuntimeState,
  setSyncEnabled,
  startSyncRuntime,
  subscribeSyncRuntime,
} from "@/lib/sync/runtime";
import { getAccessToken } from "@/lib/sync/google-auth";
import { cn } from "@/lib/utils";
import AppSettingDialog from "@/components/setting/app-setting-dialog";

/**
 * Quick sync on/off button for the sidebar header. Shows the live sync state
 * and flips the same runtime flag as Settings > Sync. When no Google Drive
 * connection exists, it opens Settings on the Sync tab so the user can connect.
 */
export function SyncToggle({ className }: { className?: string }) {
  const [runtime, setRuntime] = useState(() => getSyncRuntimeState());
  const [busy, setBusy] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const { t } = useTranslation("navigation");

  useEffect(() => {
    void startSyncRuntime();
    return subscribeSyncRuntime(setRuntime);
  }, []);

  const enabled = runtime.enabled;
  const syncing = enabled && runtime.phase === "syncing";
  const errored = enabled && runtime.phase === "error";

  const label = syncing
    ? t("syncToggle.syncing")
    : enabled
      ? t("syncToggle.disable")
      : t("syncToggle.enable");

  const handleToggle = async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (enabled) {
        await setSyncEnabled(false);
        return;
      }
      try {
        await getAccessToken();
      } catch {
        setSettingsOpen(true);
        return;
      }
      await setSyncEnabled(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              aria-label={label}
              aria-pressed={enabled}
              className={cn(
                "size-7 shrink-0",
                enabled
                  ? "text-primary hover:text-primary"
                  : "text-muted-foreground hover:text-foreground",
                errored && "text-destructive hover:text-destructive",
                className,
              )}
              data-slot="sync-toggle"
              onClick={() => void handleToggle()}
              size="icon-sm"
              type="button"
              variant="ghost"
            >
              {syncing ? (
                <RefreshCw
                  aria-hidden="true"
                  className="size-4 animate-spin motion-reduce:animate-none"
                />
              ) : enabled ? (
                <Cloud aria-hidden="true" className="size-4" />
              ) : (
                <CloudOff aria-hidden="true" className="size-4" />
              )}
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            <p className="text-[10px]">{label}</p>
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
      <AppSettingDialog
        open={settingsOpen}
        initialTab="sync"
        onClose={() => setSettingsOpen(false)}
      />
    </>
  );
}
