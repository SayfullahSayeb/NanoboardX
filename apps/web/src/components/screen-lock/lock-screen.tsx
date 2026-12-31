import { LockKeyhole } from "lucide-react";
import { type ChangeEvent, type FormEvent, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { BackgroundLogo } from "@/components/common/logo";
import { Input } from "@/components/ui/input";
import { PIN_LENGTH, sanitizePinInput } from "@/lib/screen-lock";
import { useScreenLockStore } from "@/store/screen-lock";

/**
 * Full-viewport lock screen shown whenever a PIN is configured and the
 * current browser tab has not been unlocked yet. Submitting the fourth digit
 * verifies the PIN automatically (matching Kagaz's flow); a wrong PIN clears
 * the field, shows an inline error and keeps focus for another attempt.
 */
export function LockScreen() {
  const unlock = useScreenLockStore((state) => state.unlock);
  const { t } = useTranslation("navigation");
  const [pin, setPin] = useState("");
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const verifyingRef = useRef(false);

  async function attempt(value: string) {
    if (verifyingRef.current || value.length !== PIN_LENGTH) return;
    verifyingRef.current = true;
    setBusy(true);
    try {
      const ok = await unlock(value);
      if (ok) return; // Lock screen unmounts as the app becomes visible.
      setError(true);
      setPin("");
      setBusy(false);
      inputRef.current?.focus();
    } catch {
      setError(true);
      setPin("");
      setBusy(false);
      inputRef.current?.focus();
    } finally {
      verifyingRef.current = false;
    }
  }

  function handleChange(event: ChangeEvent<HTMLInputElement>) {
    const next = sanitizePinInput(event.target.value);
    setError(false);
    setPin(next);
    if (next.length === PIN_LENGTH) void attempt(next);
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void attempt(pin);
  }

  return (
    <div
      aria-labelledby="lock-screen-title"
      aria-modal="true"
      className="fixed inset-0 z-[400] flex flex-col bg-background text-foreground"
      data-slot="lock-screen"
      role="dialog"
    >
      <div className="flex h-14 shrink-0 items-center px-3">
        <span className="flex h-8 items-center gap-2 px-2 font-heading text-lg font-semibold tracking-tight text-primary">
          <BackgroundLogo aria-hidden="true" /> NanoboardX
        </span>
      </div>
      <div className="flex flex-1 items-center justify-center px-6 pb-16">
        <div className="flex w-full max-w-sm flex-col items-center gap-5 text-center">
          <div className="flex size-14 items-center justify-center rounded-2xl border border-border bg-card text-foreground shadow-xs">
            <LockKeyhole aria-hidden="true" className="size-6" />
          </div>
          <div className="flex flex-col gap-1.5">
            <h1
              className="text-2xl font-semibold tracking-tight text-foreground"
              id="lock-screen-title"
            >
              {t("lockScreen.title")}
            </h1>
            <p className="text-sm text-muted-foreground">
              {t("lockScreen.description")}
            </p>
          </div>
          <form
            className="flex w-full flex-col items-center gap-3"
            onSubmit={handleSubmit}
          >
            <label className="sr-only" htmlFor="lock-screen-pin">
              {t("lockScreen.pinLabel")}
            </label>
            <Input
              ref={inputRef}
              aria-describedby={
                error ? "lock-screen-pin-error" : "lock-screen-pin-hint"
              }
              aria-invalid={error || undefined}
              autoComplete="off"
              autoFocus
              className="h-12 rounded-xl p-0 sm:h-12 **:data-[slot=input]:h-[calc(3rem-2px)] **:data-[slot=input]:px-0 **:data-[slot=input]:pl-[0.5em] **:data-[slot=input]:text-center **:data-[slot=input]:text-2xl **:data-[slot=input]:leading-[calc(3rem-2px)] **:data-[slot=input]:tracking-[0.5em] **:data-[slot=input]:tabular-nums **:data-[slot=input]:[-webkit-text-security:disc]"
              disabled={busy}
              id="lock-screen-pin"
              inputMode="numeric"
              maxLength={PIN_LENGTH}
              name="pin"
              onChange={handleChange}
              pattern="[0-9]*"
              placeholder="••••"
              type="text"
              value={pin}
            />
            {error && (
              <p
                className="text-sm font-medium text-destructive"
                id="lock-screen-pin-error"
                role="alert"
              >
                {t("lockScreen.wrongPin")}
              </p>
            )}
            <p
              className="text-xs text-muted-foreground"
              id="lock-screen-pin-hint"
            >
              {t("lockScreen.footnote")}
            </p>
          </form>
        </div>
      </div>
    </div>
  );
}
