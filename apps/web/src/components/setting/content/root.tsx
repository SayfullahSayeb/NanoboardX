import { Suspense } from "react";
import { useTranslation } from "react-i18next";
import { ScrollArea } from "@/components/ui/scroll-area";
import type { SettingTab } from "@/constants/setting";
import { cn } from "@/lib/utils";
import { SETTING_PAGES_MAP } from "./pages";

type Props = {
  activeTab: SettingTab;
  className?: string;
};

export function SettingsContentRoot(props: Props) {
  const { activeTab, className } = props;
  const PageComponent = SETTING_PAGES_MAP[activeTab];
  const { t } = useTranslation("settings");

  return (
    <div
      className={cn("flex min-w-0 shrink flex-col overflow-hidden", className)}
    >
      <ScrollArea>
        <div className="px-8 py-9">
          <Suspense>
            <PageComponent />
          </Suspense>
          <nav
            aria-label={t("legal.label")}
            className="mt-10 flex flex-wrap gap-x-4 gap-y-2 border-t border-border pt-5 text-sm text-muted-foreground"
          >
            <a
              href="/privacy"
              className="underline underline-offset-4 hover:text-foreground"
            >
              {t("legal.privacy")}
            </a>
            <a
              href="/terms"
              className="underline underline-offset-4 hover:text-foreground"
            >
              {t("legal.terms")}
            </a>
          </nav>
        </div>
      </ScrollArea>
    </div>
  );
}
