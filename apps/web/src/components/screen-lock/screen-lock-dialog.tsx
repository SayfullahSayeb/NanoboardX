import { Loader2 } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { PIN_LENGTH, sanitizePinInput } from "@/lib/screen-lock";
import { toast } from "@/lib/toast";
import { useScreenLockStore } from "@/store/screen-lock";

type Mode = "idle" | "setup" | "change" | "disable";

type ErrorCode = "incomplete" | "mismatch" | "wrongPin" | "unavailable" | "generic";

function PinField({
  id,
  label,
  value,
  onChange,
  disabled,
  autoFocus,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  autoFocus?: boolean;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <label className="text-sm font-medium text-foreground" htmlFor={id}>
        {label}
      </label>
      <Input
        autoComplete="off"
        autoFocus={autoFocus}
        className="h-10 p-0 sm:h-10 **:data-[slot=input]:h-[calc(2.5rem-2px)] **:data-[slot=input]:px-0 **:data-[slot=input]:pl-[0.5em] **:data-[slot=input]:text-center **:data-[slot=input]:text-lg **:data-[slot=input]:leading-[calc(2.5rem-2px)] **:data-[slot=input]:tracking-[0.5em] **:data-[slot=input]:tabular-nums **:data-[slot=input]:[-webkit-text-security:disc]"
        disabled={disabled}
        id={id}
        inputMode="numeric"
        maxLength={PIN_LENGTH}
        name={id}
        onChange={(event) => onChange(sanitizePinInput(event.target.value))}
        placeholder="••••"
        type="text"
        value={value}
      />
    </div>
  );
}

/**
 * Settings dialog for the local screen lock: set up a PIN when the lock is
 * off, or lock now / change PIN / turn the lock off when it is on. The PIN is
 * only ever kept as a salted PBKDF2 digest in this browser.
 */
export function ScreenLockDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation("settings");
  const enabled = useScreenLockStore((state) => state.enabled);
  const [mode, setMode] = useState<Mode>("idle");
  const [currentPin, setCurrentPin] = useState("");
  const [newPin, setNewPin] = useState("");
  const [confirmPin, setConfirmPin] = useState("");
  const [error, setError] = useState<ErrorCode | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) {
      setMode("idle");
      setCurrentPin("");
      setNewPin("");
      setConfirmPin("");
      setError(null);
      setBusy(false);
    }
  }, [open]);

  // If the lock is turned off elsewhere (another tab), leave any enabled-only
  // flow so the dialog never shows stale manage/change/disable controls.
  useEffect(() => {
    if (open && !enabled && mode !== "setup" && mode !== "idle") {
      setMode("idle");
      setError(null);
    }
  }, [enabled, mode, open]);

  function close() {
    onOpenChange(false);
  }

  // When the lock is off, go straight to the PIN setup form instead of an
  // extra intro step.
  const activeMode: Mode = mode === "idle" && !enabled ? "setup" : mode;

  function goTo(next: Mode) {
    setMode(next);
    setCurrentPin("");
    setNewPin("");
    setConfirmPin("");
    setError(null);
  }

  const errorMessage = (() => {
    if (!error) return null;
    if (error === "incomplete") return t("screenLock.error.incomplete");
    if (error === "mismatch") return t("screenLock.error.mismatch");
    if (error === "wrongPin") return t("screenLock.error.wrongPin");
    if (error === "unavailable") return t("screenLock.error.unavailable");
    return t("screenLock.error.generic");
  })();

  async function handleSetup(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (busy) return;
    if (
      newPin.length !== PIN_LENGTH ||
      confirmPin.length !== PIN_LENGTH
    ) {
      setError("incomplete");
      return;
    }
    if (newPin !== confirmPin) {
      setError("mismatch");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await useScreenLockStore.getState().enable(newPin);
      toast.success(t("screenLock.toast.enabled"));
      close();
    } catch (cause) {
      const unavailable =
        cause instanceof Error && cause.name === "ScreenLockUnavailableError";
      setError(unavailable ? "unavailable" : "generic");
      setBusy(false);
    }
  }

  async function handleChange(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (busy) return;
    if (
      currentPin.length !== PIN_LENGTH ||
      newPin.length !== PIN_LENGTH ||
      confirmPin.length !== PIN_LENGTH
    ) {
      setError("incomplete");
      return;
    }
    if (newPin !== confirmPin) {
      setError("mismatch");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const ok = await useScreenLockStore
        .getState()
        .changePin(currentPin, newPin);
      if (!ok) {
        setError("wrongPin");
        setBusy(false);
        return;
      }
      toast.success(t("screenLock.toast.pinChanged"));
      close();
    } catch {
      setError("generic");
      setBusy(false);
    }
  }

  async function handleDisable(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (busy) return;
    if (currentPin.length !== PIN_LENGTH) {
      setError("incomplete");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const ok = await useScreenLockStore.getState().disable(currentPin);
      if (!ok) {
        setError("wrongPin");
        setBusy(false);
        return;
      }
      toast.success(t("screenLock.toast.disabled"));
      close();
    } catch {
      setError("generic");
      setBusy(false);
    }
  }

  function handleLockNow() {
    useScreenLockStore.getState().lockNow();
    close();
  }

  const formId = `screen-lock-${activeMode}-form`;
  const title =
    activeMode === "setup"
      ? t("screenLock.createPin")
      : activeMode === "change"
        ? t("screenLock.changePin")
        : activeMode === "disable"
          ? t("screenLock.turnOffTitle")
          : t("screenLock.title");
  const description =
    activeMode === "setup"
      ? t("screenLock.dialogDescriptionSetup")
      : activeMode === "change"
        ? t("screenLock.dialogDescriptionChange")
        : activeMode === "disable"
          ? t("screenLock.dialogDescriptionDisable")
          : t("screenLock.dialogDescriptionManage");

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) close();
      }}
    >
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-4">
          {activeMode === "setup" && (
            <form className="flex flex-col gap-4" id={formId} onSubmit={handleSetup}>
              <PinField
                autoFocus
                disabled={busy}
                id="screen-lock-new-pin"
                label={t("screenLock.newPin")}
                onChange={(value) => {
                  setError(null);
                  setNewPin(value);
                }}
                value={newPin}
              />
              <PinField
                disabled={busy}
                id="screen-lock-confirm-pin"
                label={t("screenLock.confirmPin")}
                onChange={(value) => {
                  setError(null);
                  setConfirmPin(value);
                }}
                value={confirmPin}
              />
            </form>
          )}

          {activeMode === "change" && (
            <form className="flex flex-col gap-4" id={formId} onSubmit={handleChange}>
              <PinField
                autoFocus
                disabled={busy}
                id="screen-lock-current-pin"
                label={t("screenLock.currentPin")}
                onChange={(value) => {
                  setError(null);
                  setCurrentPin(value);
                }}
                value={currentPin}
              />
              <PinField
                disabled={busy}
                id="screen-lock-new-pin"
                label={t("screenLock.newPin")}
                onChange={(value) => {
                  setError(null);
                  setNewPin(value);
                }}
                value={newPin}
              />
              <PinField
                disabled={busy}
                id="screen-lock-confirm-pin"
                label={t("screenLock.confirmPin")}
                onChange={(value) => {
                  setError(null);
                  setConfirmPin(value);
                }}
                value={confirmPin}
              />
            </form>
          )}

          {activeMode === "disable" && (
            <form
              className="flex flex-col gap-4"
              id={formId}
              onSubmit={handleDisable}
            >
              <PinField
                autoFocus
                disabled={busy}
                id="screen-lock-current-pin"
                label={t("screenLock.currentPin")}
                onChange={(value) => {
                  setError(null);
                  setCurrentPin(value);
                }}
                value={currentPin}
              />
            </form>
          )}

          {errorMessage && (
            <p
              className="text-sm font-medium text-destructive"
              role="alert"
            >
              {errorMessage}
            </p>
          )}

        </DialogPanel>
        <DialogFooter>
          {activeMode === "idle" && enabled && (
            <>
              <Button
                onClick={() => goTo("disable")}
                type="button"
                variant="destructive"
              >
                {t("screenLock.turnOff")}
              </Button>
              <Button
                onClick={() => goTo("change")}
                type="button"
                variant="outline"
              >
                {t("screenLock.changePin")}
              </Button>
              <Button onClick={handleLockNow} type="button">
                {t("screenLock.lockNow")}
              </Button>
            </>
          )}
          {activeMode === "setup" && (
            <>
              <Button
                disabled={busy}
                onClick={close}
                type="button"
                variant="outline"
              >
                {t("screenLock.cancel")}
              </Button>
              <Button disabled={busy} form={formId} type="submit">
                {busy && <Loader2 className="size-4 animate-spin" />}
                {t("screenLock.enableLock")}
              </Button>
            </>
          )}
          {activeMode === "change" && (
            <>
              <Button
                disabled={busy}
                onClick={() => goTo("idle")}
                type="button"
                variant="outline"
              >
                {t("screenLock.back")}
              </Button>
              <Button disabled={busy} form={formId} type="submit">
                {busy && <Loader2 className="size-4 animate-spin" />}
                {t("screenLock.changePin")}
              </Button>
            </>
          )}
          {activeMode === "disable" && (
            <>
              <Button
                disabled={busy}
                onClick={() => goTo("idle")}
                type="button"
                variant="outline"
              >
                {t("screenLock.back")}
              </Button>
              <Button disabled={busy} form={formId} type="submit" variant="destructive">
                {busy && <Loader2 className="size-4 animate-spin" />}
                {t("screenLock.turnOff")}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
