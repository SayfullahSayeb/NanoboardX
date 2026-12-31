import { LockKeyhole } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SettingsControlItem } from "@/components/setting/control-item";
import { useScreenLockStore } from "@/store/screen-lock";
import { ScreenLockDialog } from "./screen-lock-dialog";

/**
 * Preferences-page control for the screen lock: shows whether it is on and
 * opens the setup/manage dialog (with a quick "Lock now" while enabled).
 */
export function ScreenLockPreference() {
  const { t } = useTranslation("settings");
  const enabled = useScreenLockStore((state) => state.enabled);
  const lockNow = useScreenLockStore((state) => state.lockNow);
  const [open, setOpen] = useState(false);

  return (
    <>
      <SettingsControlItem
        title={t("screenLock.title")}
        description={
          enabled
            ? t("screenLock.descriptionOn")
            : t("screenLock.descriptionOff")
        }
        control={
          <div className="flex items-center gap-2">
            {enabled && (
              <Button
                onClick={lockNow}
                size="sm"
                type="button"
                variant="outline"
              >
                <LockKeyhole aria-hidden="true" className="size-3.5" />
                {t("screenLock.lockNow")}
              </Button>
            )}
            <Button
              onClick={() => setOpen(true)}
              size="sm"
              type="button"
              variant="outline"
            >
              {enabled ? t("screenLock.manage") : t("screenLock.setUp")}
            </Button>
          </div>
        }
      />
      <ScreenLockDialog open={open} onOpenChange={setOpen} />
    </>
  );
}
