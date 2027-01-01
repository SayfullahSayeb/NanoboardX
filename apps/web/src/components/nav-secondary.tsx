import { Lock, LockKeyhole, Settings, Settings2 } from "lucide-react";
import { useEffect, useState } from "react";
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
import type { SettingTab } from "@/constants/setting";
import { useScreenLockStore } from "@/store/screen-lock";
import { ScreenLockDialog } from "./screen-lock/screen-lock-dialog";
import AppSettingDialog from "./setting/app-setting-dialog";

const SYNC_CALLBACK_NOTICE_KEY = "nbx.sync.callbackNotice";

export function NavSecondary() {
  const [isSettingOpen, setSettingOpen] = useState(false);
  const [settingTab, setSettingTab] = useState<SettingTab>("preferences");
  const [isScreenLockOpen, setScreenLockOpen] = useState(false);
  const enabled = useScreenLockStore((state) => state.enabled);
  const lockNow = useScreenLockStore((state) => state.lockNow);
  const { t } = useTranslation("navigation");

  // Reopen Settings on the Sync tab when returning from Google OAuth callback.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const syncParam = params.get("sync");
    if (syncParam !== "connected" && syncParam !== "error") return;

    const reason = params.get("reason") ?? undefined;
    try {
      window.sessionStorage.setItem(
        SYNC_CALLBACK_NOTICE_KEY,
        JSON.stringify({ type: syncParam, reason }),
      );
    } catch {
      // Ignore storage errors
    }

    params.delete("sync");
    params.delete("reason");
    const nextSearch = params.toString();
    const nextUrl =
      window.location.pathname +
      (nextSearch ? `?${nextSearch}` : "") +
      window.location.hash;
    window.history.replaceState(null, "", nextUrl);

    setSettingTab("sync");
    setSettingOpen(true);
  }, []);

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
            onClick={() => {
              setSettingTab("preferences");
              setSettingOpen(true);
            }}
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
        initialTab={settingTab}
        onClose={() => setSettingOpen(false)}
      />
    </>
  );
}
