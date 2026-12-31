import { useRouter } from "@tanstack/react-router";
import { Eye, EyeOff } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { usePrivacyStore } from "@/store/privacy";

/**
 * Eye / eye-off toggle for "Hide content". Lives in the sidebar header at
 * the upper-left of the app (mirroring Kagaz's placement next to the brand).
 */
export function PrivacyToggle({ className }: { className?: string }) {
  const hidden = usePrivacyStore((state) => state.hidden);
  const toggle = usePrivacyStore((state) => state.toggle);
  const router = useRouter();
  const { t } = useTranslation("navigation");
  const label = hidden ? t("privacy.show") : t("privacy.hide");
  const handleToggle = () => {
    toggle();
    // Re-run route heads so the browser-tab title is masked or restored too.
    void router.invalidate();
  };

  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            aria-label={label}
            aria-pressed={hidden}
            className={cn(
              "size-7 shrink-0 text-muted-foreground hover:text-foreground",
              className,
            )}
            data-slot="privacy-toggle"
            onClick={handleToggle}
            size="icon-sm"
            type="button"
            variant="ghost"
          >
            {hidden ? (
              <EyeOff aria-hidden="true" className="size-4" />
            ) : (
              <Eye aria-hidden="true" className="size-4" />
            )}
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          <p className="text-[10px]">{label}</p>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
