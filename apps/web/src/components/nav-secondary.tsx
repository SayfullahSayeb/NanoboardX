import { Lock, LockKeyhole, Settings, Settings2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar";
import { useScreenLockStore } from "@/store/screen-lock";
import { ScreenLockDialog } from "./screen-lock/screen-lock-dialog";
import AppSettingDialog from "./setting/app-setting-dialog";

export function NavSecondary() {
  const [isSettingOpen, setSettingOpen] = useState(false);
  const [isScreenLockOpen, setScreenLockOpen] = useState(false);
  const enabled = useScreenLockStore((state) => state.enabled);
  const lockNow = useScreenLockStore((state) => state.lockNow);
  const { t } = useTranslation("navigation");

  return (
    <>
      <SidebarMenu className="gap-0.5">
        <SidebarMenuItem>
          {enabled ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <SidebarMenuButton
                    className="h-8 text-sm"
                    size="default"
                    type="button"
                  >
                    <LockKeyhole aria-hidden="true" />
                    <span>{t("screenLock.label")}</span>
                  </SidebarMenuButton>
                }
              />
              <DropdownMenuContent
                align="start"
                className="w-52 rounded-sm"
                side="top"
              >
                <DropdownMenuItem onClick={lockNow}>
                  <Lock aria-hidden="true" />
                  {t("screenLock.lockNow")}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setScreenLockOpen(true)}>
                  <Settings2 aria-hidden="true" />
                  {t("screenLock.settings")}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <SidebarMenuButton
              className="h-8 text-sm"
              onClick={() => setScreenLockOpen(true)}
              size="default"
              type="button"
            >
              <LockKeyhole aria-hidden="true" />
              <span>{t("screenLock.label")}</span>
            </SidebarMenuButton>
          )}
        </SidebarMenuItem>
        <SidebarMenuItem>
          <SidebarMenuButton
            size="default"
            className="h-8 text-sm"
            onClick={() => setSettingOpen(true)}
          >
            <Settings aria-hidden="true" />
            <span>{t("settings")}</span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>

      <ScreenLockDialog
        open={isScreenLockOpen}
        onOpenChange={setScreenLockOpen}
      />

      <AppSettingDialog
        open={isSettingOpen}
        onClose={() => setSettingOpen(false)}
      />
    </>
  );
}
