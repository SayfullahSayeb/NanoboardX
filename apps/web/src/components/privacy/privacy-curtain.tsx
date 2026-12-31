import { Eye, EyeOff } from "lucide-react";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { BackgroundLogo } from "@/components/common/logo";
import { Button } from "@/components/ui/button";
import { usePrivacyStore } from "@/store/privacy";

/**
 * Full-viewport privacy curtain shown while "Hide content" is on. It renders
 * as a sibling of the app (which is made inert) and above every overlay, so
 * no workspace content, thumbnail, dialog or toast can leak through. The eye
 * toggle stays in the same upper-left spot to bring the content back.
 */
export function PrivacyCurtain() {
  const setHidden = usePrivacyStore((state) => state.setHidden);
  const { t } = useTranslation("navigation");
  const eyeButtonRef = useRef<HTMLButtonElement>(null);
  const showButtonRef = useRef<HTMLButtonElement>(null);

  const show = () => setHidden(false);

  useEffect(() => {
    eyeButtonRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setHidden(false);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      // Returning from the curtain: put focus back on the sidebar eye so
      // keyboard users continue where they left off (when it is mounted).
      document
        .querySelector<HTMLElement>(
          '[data-slot="sidebar"] [data-slot="privacy-toggle"]',
        )
        ?.focus();
    };
  }, [setHidden]);

  return (
    <div
      aria-labelledby="privacy-curtain-title"
      aria-modal="true"
      className="fixed inset-0 z-[300] flex flex-col bg-background text-foreground"
      data-slot="privacy-curtain"
      role="dialog"
    >
      <div className="flex h-14 shrink-0 items-center gap-1 px-3">
        <span className="flex h-8 items-center gap-2 px-2 font-heading text-lg font-semibold tracking-tight text-primary">
          <BackgroundLogo aria-hidden="true" /> NanoboardX
        </span>
        <Button
          ref={eyeButtonRef}
          aria-label={t("privacy.show")}
          aria-pressed={true}
          className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
          onClick={show}
          size="icon-sm"
          type="button"
          variant="ghost"
        >
          <EyeOff aria-hidden="true" className="size-4" />
        </Button>
      </div>
      <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 pb-24 text-center">
        <div className="flex size-14 items-center justify-center rounded-2xl border border-border bg-card text-muted-foreground shadow-xs">
          <EyeOff aria-hidden="true" className="size-6" />
        </div>
        <div className="flex max-w-sm flex-col gap-1.5">
          <h1
            className="text-xl font-semibold text-foreground"
            id="privacy-curtain-title"
          >
            {t("privacy.hiddenTitle")}
          </h1>
          <p className="text-sm text-muted-foreground">
            {t("privacy.hiddenDescription")}
          </p>
        </div>
        <Button
          ref={showButtonRef}
          className="mt-1"
          onClick={show}
          type="button"
        >
          <Eye aria-hidden="true" className="size-4" />
          {t("privacy.show")}
        </Button>
      </div>
    </div>
  );
}
