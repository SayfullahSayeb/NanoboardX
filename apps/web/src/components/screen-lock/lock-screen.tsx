import { LockKeyhole } from "lucide-react";
import {
  type ChangeEvent,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { BackgroundLogo } from "@/components/common/logo";
import { PIN_LENGTH, sanitizePinInput } from "@/lib/screen-lock";
import { useScreenLockStore } from "@/store/screen-lock";

const EMPTY_DIGITS = Array.from({ length: PIN_LENGTH }, () => "");

/**
 * Full-viewport lock screen shown whenever a PIN is configured and the
 * current browser tab has not been unlocked yet. Submitting the fourth digit
 * verifies the PIN automatically (matching Kagaz's flow); a wrong PIN clears
 * the fields, shows an inline error and keeps focus for another attempt.
 */
export function LockScreen() {
  const unlock = useScreenLockStore((state) => state.unlock);
  const { t } = useTranslation("navigation");
  const [digits, setDigits] = useState<string[]>(EMPTY_DIGITS);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const inputRefs = useRef<Array<HTMLInputElement | null>>([]);
  const verifyingRef = useRef(false);

  useEffect(() => {
    if (!busy && error) inputRefs.current[0]?.focus();
  }, [busy, error]);

  async function attempt(value: string) {
    if (verifyingRef.current || value.length !== PIN_LENGTH) return;
    verifyingRef.current = true;
    setBusy(true);
    try {
      const ok = await unlock(value);
      if (ok) return; // Lock screen unmounts as the app becomes visible.
      setError(true);
      setDigits(EMPTY_DIGITS);
      setBusy(false);
    } catch {
      setError(true);
      setDigits(EMPTY_DIGITS);
      setBusy(false);
    } finally {
      verifyingRef.current = false;
    }
  }

  function fillFrom(index: number, raw: string) {
    const clean = sanitizePinInput(raw);
    if (!clean) return;
    setError(false);
    const next = [...digits];
    for (
      let offset = 0;
      offset < clean.length && index + offset < PIN_LENGTH;
      offset++
    ) {
      next[index + offset] = clean[offset]!;
    }
    setDigits(next);
    if (next.every((digit) => digit.length === 1)) {
      void attempt(next.join(""));
    } else {
      inputRefs.current[
        Math.min(index + clean.length, PIN_LENGTH - 1)
      ]?.focus();
    }
  }

  function handleChange(index: number, event: ChangeEvent<HTMLInputElement>) {
    const clean = sanitizePinInput(event.target.value);
    if (!clean) {
      setError(false);
      setDigits((current) => {
        const next = [...current];
        next[index] = "";
        return next;
      });
      return;
    }
    fillFrom(index, clean);
  }

  function handlePaste(index: number, event: ClipboardEvent<HTMLInputElement>) {
    const pasted = sanitizePinInput(event.clipboardData.getData("text"));
    if (!pasted) return;
    event.preventDefault();
    fillFrom(index, pasted);
  }

  function handleKeyDown(
    index: number,
    event: KeyboardEvent<HTMLInputElement>,
  ) {
    if (event.key === "Backspace" && !digits[index] && index > 0) {
      event.preventDefault();
      setError(false);
      const next = [...digits];
      next[index - 1] = "";
      setDigits(next);
      inputRefs.current[index - 1]?.focus();
      return;
    }
    if (event.key === "ArrowLeft" && index > 0) {
      event.preventDefault();
      inputRefs.current[index - 1]?.focus();
    }
    if (event.key === "ArrowRight" && index < PIN_LENGTH - 1) {
      event.preventDefault();
      inputRefs.current[index + 1]?.focus();
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const pin = digits.join("");
    if (pin.length === PIN_LENGTH) void attempt(pin);
  }

  return (
    <div
      aria-labelledby="lock-screen-title"
      aria-modal="true"
      className="fixed inset-0 z-[400] flex items-center justify-center bg-background px-4 text-foreground"
      data-slot="lock-screen"
      role="dialog"
    >
      <div className="flex w-full max-w-sm flex-col items-center rounded-2xl border border-border bg-card px-6 py-9 text-center shadow-lg sm:px-8 sm:py-10">
        <div className="flex size-12 items-center justify-center rounded-xl border border-border bg-background/60 text-foreground shadow-xs">
          <LockKeyhole aria-hidden="true" className="size-5" />
        </div>
        <div className="mt-4 flex items-center gap-2 font-heading text-lg font-semibold tracking-tight text-primary">
          <BackgroundLogo aria-hidden="true" />
          NanoboardX
        </div>
        <h1
          className="mt-2 text-2xl font-semibold tracking-tight text-foreground"
          id="lock-screen-title"
        >
          {t("lockScreen.title")}
        </h1>
        <p className="mt-2 text-sm text-muted-foreground">
          {t("lockScreen.description")}
        </p>
        <form
          className="mt-6 flex w-full flex-col items-center gap-3"
          onSubmit={handleSubmit}
        >
          <div
            aria-label={t("lockScreen.pinLabel")}
            className="flex gap-3"
            role="group"
          >
            {digits.map((digit, index) => (
              <input
                key={index}
                ref={(node) => {
                  inputRefs.current[index] = node;
                }}
                aria-describedby={error ? "lock-screen-pin-error" : undefined}
                aria-invalid={error || undefined}
                aria-label={`${t("lockScreen.pinLabel")} ${index + 1}`}
                autoCapitalize="none"
                autoComplete="off"
                autoCorrect="off"
                autoFocus={index === 0}
                className="size-12 rounded-xl border border-input bg-background/40 text-center text-xl font-medium text-foreground tabular-nums shadow-xs outline-none transition-[border-color,box-shadow] placeholder:text-muted-foreground/35 focus:border-ring focus:ring-3 focus:ring-ring/24 disabled:opacity-60 aria-invalid:border-destructive/60 [-webkit-text-security:disc]"
                disabled={busy}
                inputMode="numeric"
                maxLength={1}
                onChange={(event) => handleChange(index, event)}
                onFocus={(event) => event.currentTarget.select()}
                onKeyDown={(event) => handleKeyDown(index, event)}
                onPaste={(event) => handlePaste(index, event)}
                pattern="[0-9]*"
                placeholder="•"
                spellCheck={false}
                type="text"
                value={digit}
              />
            ))}
          </div>
          {error && (
            <p
              className="text-sm font-medium text-destructive"
              id="lock-screen-pin-error"
              role="alert"
            >
              {t("lockScreen.wrongPin")}
            </p>
          )}
        </form>
        <p className="mt-5 text-xs text-muted-foreground">
          {t("lockScreen.footnote")}
        </p>
      </div>
    </div>
  );
}
