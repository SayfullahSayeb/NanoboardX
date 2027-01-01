import { Eye, EyeOff, KeyRound, Loader2 } from "lucide-react";
import { useLiveQuery } from "dexie-react-hooks";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { db } from "@/lib/db/db";
import {
  evaluatePassphraseStrength,
  RECOVERY_MIN_LENGTH,
} from "@/lib/sync/recovery";
import { getSyncEngine, getSyncTransport } from "@/lib/sync/runtime";

type Editor = "none" | "turnOn" | "change" | "turnOff";

/**
 * "Encryption password (optional)" row in Settings -> Sync.
 * Off (simple mode): the key is kept in the user's Google Drive.
 * On (password mode): the key is only stored wrapped with the password.
 */
export function EncryptionPasswordPanel({
  accountPermissionId,
  onChanged,
}: {
  accountPermissionId: string | null;
  onChanged?: () => void;
}) {
  const { t } = useTranslation("settings");
  const [editor, setEditor] = useState<Editor>("none");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mode =
    useLiveQuery(
      async () => {
        const row = await db.syncMeta.get("encryptionMode");
        if (row?.value === "password" || row?.value === "simple") {
          return row.value as "password" | "simple";
        }
        // Before the first sync after updating, a saved recovery passphrase
        // means the workspace was protected.
        const rec = await db.syncMeta.get("recoveryKeyVersion");
        return typeof rec?.value === "number" ? "password" : "simple";
      },
      [],
      "simple" as "password" | "simple",
    ) ?? "simple";

  const reset = () => {
    setEditor("none");
    setPassword("");
    setConfirm("");
    setError(null);
  };

  const withFolders = async () => {
    const folders = await getSyncEngine().getFolders();
    return { transport: getSyncTransport(), rootId: folders.rootId };
  };

  const savePassword = async () => {
    setError(null);
    if (password.trim().length < RECOVERY_MIN_LENGTH) {
      setError(t("sync.encryption.tooShort", { min: RECOVERY_MIN_LENGTH }));
      return;
    }
    if (password !== confirm) {
      setError(t("sync.encryption.mismatch"));
      return;
    }
    setBusy(true);
    try {
      const { transport, rootId } = await withFolders();
      const mod = await import("@/lib/sync/account-key");
      if (editor === "change") {
        await mod.changeEncryptionPassword(db, transport, rootId, password, {
          accountPermissionId,
        });
      } else {
        await mod.enableEncryptionPassword(db, transport, rootId, password, {
          accountPermissionId,
        });
      }
      reset();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const turnOff = async () => {
    setBusy(true);
    setError(null);
    try {
      const { transport, rootId } = await withFolders();
      const mod = await import("@/lib/sync/account-key");
      await mod.disableEncryptionPassword(db, transport, rootId);
      reset();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const strength = evaluatePassphraseStrength(password);
  const on = mode === "password";

  return (
    <section
      className="flex flex-col gap-3 rounded-md border border-border p-4"
      data-testid="encryption-password"
    >
      <div className="flex items-center justify-between gap-4">
        <div className="flex flex-col gap-0.5">
          <h4 className="flex items-center gap-1.5 text-sm font-medium text-primary">
            <KeyRound className="size-4" aria-hidden="true" />
            {t("sync.encryption.title")}
          </h4>
          <p className="text-xs text-muted-foreground">
            {on ? (
              <span className="font-medium text-emerald-700 dark:text-emerald-300">
                {t("sync.encryption.onStatus")}
              </span>
            ) : (
              t("sync.encryption.offDescription")
            )}
          </p>
        </div>
        {editor === "none" &&
          (on ? (
            <div className="flex shrink-0 gap-2">
              <Button size="sm" variant="outline" onClick={() => setEditor("change")}>
                {t("sync.encryption.changeButton")}
              </Button>
              <Button size="sm" variant="outline" onClick={() => setEditor("turnOff")}>
                {t("sync.encryption.turnOffButton")}
              </Button>
            </div>
          ) : (
            <Button size="sm" variant="outline" onClick={() => setEditor("turnOn")}>
              {t("sync.encryption.turnOnButton")}
            </Button>
          ))}
      </div>

      {(editor === "turnOn" || editor === "change") && (
        <div className="flex flex-col gap-2">
          <p className="text-xs text-muted-foreground">
            {t("sync.encryption.setupHint")}
          </p>
          <div className="flex items-center gap-2">
            <Input
              type={show ? "text" : "password"}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={t("sync.encryption.passwordPlaceholder")}
              aria-label={t("sync.encryption.passwordLabel")}
              className="max-w-sm text-xs"
            />
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setShow((v) => !v)}
              aria-label={show ? t("sync.recovery.hide") : t("sync.recovery.show")}
            >
              {show ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
            </Button>
          </div>
          <Input
            type={show ? "text" : "password"}
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            placeholder={t("sync.encryption.confirmPlaceholder")}
            aria-label={t("sync.encryption.confirmLabel")}
            className="max-w-sm text-xs"
          />
          {password.length > 0 && (
            <p className="text-xs text-muted-foreground">
              {t(`sync.recovery.strength.${strength.strength}`)}
            </p>
          )}
          <p className="text-xs text-amber-700 dark:text-amber-300">
            {t("sync.encryption.lossWarning")}
          </p>
          <div className="flex gap-2">
            <Button size="sm" disabled={busy} onClick={() => void savePassword()}>
              {busy && <Loader2 className="size-4 animate-spin" />}
              {t("sync.encryption.saveButton")}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={reset}>
              {t("sync.pairing.cancel")}
            </Button>
          </div>
        </div>
      )}

      {editor === "turnOff" && (
        <div className="flex flex-col gap-2">
          <p className="text-xs text-muted-foreground">
            {t("sync.encryption.turnOffConfirm")}
          </p>
          <div className="flex gap-2">
            <Button size="sm" disabled={busy} onClick={() => void turnOff()}>
              {busy && <Loader2 className="size-4 animate-spin" />}
              {t("sync.encryption.turnOffConfirmButton")}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={reset}>
              {t("sync.pairing.cancel")}
            </Button>
          </div>
        </div>
      )}

      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}

/** Shown on a new device when the workspace is protected with a password. */
export function PasswordUnlockPrompt({
  onUnlocked,
  onUseCode,
}: {
  onUnlocked: () => Promise<void> | void;
  onUseCode: () => void;
}) {
  const { t } = useTranslation("settings");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [forgot, setForgot] = useState(false);

  const unlock = async () => {
    if (!password) return;
    setBusy(true);
    setError(null);
    try {
      const { takeSafetyBackup } = await import("@/lib/backup/auto-backup");
      await takeSafetyBackup("before-restore", db);
      const folders = await getSyncEngine().getFolders();
      const { unlockWithEncryptionPassword } = await import(
        "@/lib/sync/account-key"
      );
      await unlockWithEncryptionPassword(
        db,
        getSyncTransport(),
        folders.rootId,
        password,
      );
      setPassword("");
      await onUnlocked();
    } catch {
      setError(t("sync.encryption.wrongPassword"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="alert"
      className="flex flex-col gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-900 dark:text-amber-100"
      data-testid="password-unlock"
    >
      <span className="font-medium">{t("sync.encryption.unlockPrompt")}</span>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder={t("sync.encryption.passwordPlaceholder")}
          aria-label={t("sync.encryption.passwordLabel")}
          className="max-w-xs bg-background text-xs"
          onKeyDown={(e) => {
            if (e.key === "Enter") void unlock();
          }}
        />
        <Button size="sm" disabled={busy || !password} onClick={() => void unlock()}>
          {busy && <Loader2 className="size-4 animate-spin" />}
          {t("sync.encryption.unlockButton")}
        </Button>
      </div>
      {error && <span className="text-destructive">{error}</span>}
      <button
        type="button"
        className="w-fit cursor-pointer underline underline-offset-2"
        onClick={() => setForgot((v) => !v)}
      >
        {t("sync.encryption.forgotLink")}
      </button>
      {forgot && (
        <p className="text-muted-foreground">
          {t("sync.encryption.forgotExplanation")}{" "}
          <button
            type="button"
            className="cursor-pointer underline underline-offset-2"
            onClick={onUseCode}
          >
            {t("sync.pairWithCodeButton")}
          </button>
        </p>
      )}
    </div>
  );
}
