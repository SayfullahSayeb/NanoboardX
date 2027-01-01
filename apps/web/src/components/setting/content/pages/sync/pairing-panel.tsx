import {
  AlertCircle,
  Camera,
  CheckCircle2,
  Copy,
  KeyRound,
  Loader2,
  QrCode,
  ShieldCheck,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { db, generateDeviceId } from "@/lib/db/db";
import {
  joinPairingAsExistingDevice,
  PairingError,
  startPairingAsNewDevice,
  type ApproverPairingSession,
  type NewDevicePairingSession,
} from "@/lib/sync/pairing";
import { getSyncEngine, getSyncTransport } from "@/lib/sync/runtime";
import { getStoredWorkspaceKey } from "@/lib/sync/workspace-key";

interface PairingPanelProps {
  hasWorkspaceKey: boolean;
  accountPermissionId: string | null;
  onPaired: () => Promise<void> | void;
}

interface BarcodeDetectorLike {
  detect(source: HTMLVideoElement): Promise<Array<{ rawValue?: string }>>;
}

function hasNativeBarcodeDetector(): boolean {
  return (
    typeof window !== "undefined" &&
    "BarcodeDetector" in window &&
    typeof navigator !== "undefined" &&
    Boolean(navigator.mediaDevices?.getUserMedia)
  );
}

export function PairingPanel({
  hasWorkspaceKey,
  accountPermissionId,
  onPaired,
}: PairingPanelProps) {
  const { t } = useTranslation("settings");
  const [mode, setMode] = useState<"idle" | "new_device" | "approver">("idle");
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // New device state
  const [newSession, setNewSession] = useState<NewDevicePairingSession | null>(null);
  const [qrSvg, setQrSvg] = useState<string | null>(null);
  const [newSas, setNewSas] = useState<string | null>(null);
  const [newConfirmed, setNewConfirmed] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState<number>(0);

  // Approver state
  const [codeInput, setCodeInput] = useState("");
  const [approverSession, setApproverSession] =
    useState<ApproverPairingSession | null>(null);
  const [approverConfirmed, setApproverConfirmed] = useState(false);
  const [scanningCamera, setScanningCamera] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scanTimerRef = useRef<number | null>(null);
  const onPairedRef = useRef(onPaired);
  onPairedRef.current = onPaired;

  const stopCamera = useCallback(() => {
    if (scanTimerRef.current !== null) {
      window.clearInterval(scanTimerRef.current);
      scanTimerRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
    setScanningCamera(false);
  }, []);

  useEffect(() => {
    return () => {
      stopCamera();
    };
  }, [stopCamera]);

  // Countdown timer for active pairing session
  const activeExpiresAt = newSession?.expiresAt ?? approverSession?.expiresAt ?? 0;
  useEffect(() => {
    if (!activeExpiresAt) {
      setSecondsLeft(0);
      return;
    }
    const update = () => {
      const rem = Math.max(0, Math.ceil((activeExpiresAt - Date.now()) / 1000));
      setSecondsLeft(rem);
    };
    update();
    const id = window.setInterval(update, 1000);
    return () => window.clearInterval(id);
  }, [activeExpiresAt]);

  const resetAll = useCallback(async () => {
    stopCamera();
    if (newSession) {
      await newSession.abort().catch(() => undefined);
    }
    if (approverSession) {
      await approverSession.abort().catch(() => undefined);
    }
    setNewSession(null);
    setQrSvg(null);
    setNewSas(null);
    setNewConfirmed(false);
    setApproverSession(null);
    setApproverConfirmed(false);
    setCodeInput("");
    setError(null);
    setStatusMessage(null);
    setMode("idle");
  }, [approverSession, newSession, stopCamera]);

  // Poll on New Device: for .res (to derive SAS), then for .key (after user confirms)
  useEffect(() => {
    if (mode !== "new_device" || !newSession) return;
    let cancelled = false;

    const tick = async () => {
      if (cancelled) return;
      try {
        if (!newSas) {
          const res = await newSession.checkForApproverResponse();
          if (res && !cancelled) {
            setNewSas(res.sas);
          }
        } else if (newConfirmed) {
          const installed = await newSession.checkAndInstallWrappedKey(db);
          if (installed) {
            setNewSession(null);
            setQrSvg(null);
            setNewSas(null);
            setNewConfirmed(false);
            setMode("idle");
            setStatusMessage(t("sync.pairing.pairedSuccess"));
            await onPairedRef.current();
          }
        }
      } catch (err) {
        if (cancelled) return;
        const msg =
          err instanceof PairingError || err instanceof Error
            ? err.message
            : String(err);
        setError(msg);
        setNewSession(null);
        setMode("idle");
      }
    };

    const id = window.setInterval(() => {
      void tick();
    }, 2000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [mode, newConfirmed, newSas, newSession, t]);

  // Poll on Approver after local user confirms SAS until new device uploads .nack
  useEffect(() => {
    if (mode !== "approver" || !approverSession || !approverConfirmed) return;
    let cancelled = false;

    const tick = async () => {
      if (cancelled) return;
      try {
        const stored = await getStoredWorkspaceKey(db);
        if (!stored) {
          throw new Error(t("sync.pairing.missingLocalKey"));
        }
        const transferred = await approverSession.confirmSasAndTransferKey(
          stored,
          accountPermissionId,
        );
        if (transferred && !cancelled) {
          setApproverSession(null);
          setApproverConfirmed(false);
          setCodeInput("");
          setMode("idle");
          setStatusMessage(t("sync.pairing.approvedSuccess"));
        }
      } catch (err) {
        if (cancelled) return;
        const msg =
          err instanceof PairingError || err instanceof Error
            ? err.message
            : String(err);
        setError(msg);
        setApproverSession(null);
        setApproverConfirmed(false);
        setMode("idle");
      }
    };

    void tick();
    const id = window.setInterval(() => {
      void tick();
    }, 2000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [accountPermissionId, approverConfirmed, approverSession, mode, t]);

  const handleStartNewDevice = useCallback(async () => {
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    try {
      const engine = getSyncEngine();
      const folders = await engine.getFolders();
      const devIdRow = await db.syncMeta.get("deviceId");
      let deviceId =
        typeof devIdRow?.value === "string" && devIdRow.value
          ? devIdRow.value
          : "";
      if (!deviceId) {
        deviceId = generateDeviceId();
        await db.syncMeta.put({ key: "deviceId", value: deviceId });
      }
      const nameRow = await db.syncMeta.get("deviceName");
      const deviceName =
        typeof nameRow?.value === "string" && nameRow.value
          ? nameRow.value
          : navigator.platform || "New device";

      const session = await startPairingAsNewDevice(
        getSyncTransport(),
        folders.rootId,
        { deviceId, deviceName },
      );
      // Lazy-load QR SVG encoder only when displaying a pairing QR code
      const { renderQrSvg } = await import("@/lib/sync/qr");
      setQrSvg(renderQrSvg(session.qrText));
      setNewSession(session);
      setNewSas(null);
      setNewConfirmed(false);
      setMode("new_device");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, []);

  const handleJoinWithCode = useCallback(
    async (rawInput: string) => {
      if (!rawInput.trim()) return;
      stopCamera();
      setBusy(true);
      setError(null);
      setStatusMessage(null);
      try {
        const engine = getSyncEngine();
        const folders = await engine.getFolders();
        const devIdRow = await db.syncMeta.get("deviceId");
        const approverDeviceId =
          typeof devIdRow?.value === "string" && devIdRow.value
            ? devIdRow.value
            : generateDeviceId();

        const session = await joinPairingAsExistingDevice(
          getSyncTransport(),
          folders.rootId,
          { qrOrCode: rawInput, approverDeviceId },
        );
        setApproverSession(session);
        setApproverConfirmed(false);
        setMode("approver");
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [stopCamera],
  );

  const handleStartCameraScan = useCallback(async () => {
    setError(null);
    if (!hasNativeBarcodeDetector()) {
      setError(t("sync.pairing.cameraUnsupported"));
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment" },
      });
      streamRef.current = stream;
      setScanningCamera(true);
      const DetectorCtor = (
        window as unknown as {
          BarcodeDetector: new (opts: {
            formats: string[];
          }) => BarcodeDetectorLike;
        }
      ).BarcodeDetector;
      const detector = new DetectorCtor({ formats: ["qr_code"] });

      window.setTimeout(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          void videoRef.current.play().catch(() => undefined);
        }
      }, 50);

      scanTimerRef.current = window.setInterval(async () => {
        if (!videoRef.current || videoRef.current.readyState < 2) return;
        try {
          const codes = await detector.detect(videoRef.current);
          const raw = codes[0]?.rawValue;
          if (raw) {
            stopCamera();
            setCodeInput(raw);
            void handleJoinWithCode(raw);
          }
        } catch {
          // Keep scanning
        }
      }, 400);
    } catch {
      stopCamera();
      setError(t("sync.pairing.cameraDenied"));
    }
  }, [handleJoinWithCode, stopCamera, t]);

  const handleConfirmNewDeviceSas = useCallback(async () => {
    if (!newSession) return;
    setBusy(true);
    setError(null);
    try {
      await newSession.confirmSas();
      setNewConfirmed(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [newSession]);

  const handleCopyCode = useCallback(async () => {
    if (!newSession) return;
    try {
      await navigator.clipboard.writeText(newSession.requestId);
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 2000);
    } catch {
      // Ignore clipboard error
    }
  }, [newSession]);

  const formattedCountdown = `${Math.floor(secondsLeft / 60)}:${String(
    secondsLeft % 60,
  ).padStart(2, "0")}`;

  return (
    <div className="space-y-3 rounded-lg border border-border bg-card/50 p-4">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-medium text-foreground">
            <QrCode className="size-4" aria-hidden="true" />
            {t("sync.pairing.title")}
          </h3>
          <p className="mt-1 text-xs text-muted-foreground">
            {t("sync.pairing.description")}
          </p>
        </div>
        {mode !== "idle" && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void resetAll()}
            aria-label={t("sync.pairing.cancel")}
          >
            <X className="size-4" />
          </Button>
        )}
      </div>

      {statusMessage && (
        <div className="flex items-center gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">
          <CheckCircle2 className="size-4 shrink-0" />
          <span>{statusMessage}</span>
        </div>
      )}

      {error && (
        <div className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <AlertCircle className="size-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {mode === "idle" && (
        <div className="flex flex-wrap gap-2">
          {!hasWorkspaceKey ? (
            <Button
              size="sm"
              disabled={busy}
              onClick={() => void handleStartNewDevice()}
            >
              {busy ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <QrCode className="size-4" />
              )}
              {t("sync.pairing.showQrButton")}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setError(null);
                setStatusMessage(null);
                setMode("approver");
              }}
            >
              <KeyRound className="size-4" />
              {t("sync.pairing.pairAnotherButton")}
            </Button>
          )}
        </div>
      )}

      {mode === "new_device" && newSession && (
        <div className="space-y-3">
          {!newSas ? (
            <>
              <p className="text-xs text-muted-foreground">
                {t("sync.pairing.newDeviceInstructions", {
                  time: formattedCountdown,
                })}
              </p>
              {qrSvg && (
                <div
                  className="mx-auto w-48 overflow-hidden rounded-lg border bg-white p-2"
                  dangerouslySetInnerHTML={{ __html: qrSvg }}
                />
              )}
              <div className="flex items-center justify-center gap-2">
                <code className="rounded bg-muted px-3 py-1.5 font-mono text-sm font-semibold tracking-wider">
                  {newSession.requestId}
                </code>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void handleCopyCode()}
                >
                  <Copy className="size-3.5" />
                  {copiedCode
                    ? t("sync.pairing.copied")
                    : t("sync.pairing.copyCode")}
                </Button>
              </div>
              <p className="text-center text-xs text-muted-foreground">
                {t("sync.pairing.waitingForExisting")}
              </p>
            </>
          ) : (
            <div className="space-y-3 rounded-md border border-border bg-background p-3 text-center">
              <div className="flex items-center justify-center gap-1.5 text-xs font-medium text-foreground">
                <ShieldCheck className="size-4 text-primary" />
                {t("sync.pairing.verifyCodeTitle")}
              </div>
              <div
                data-testid="pairing-sas-code"
                className="font-mono text-2xl font-bold tracking-[0.3em] text-foreground"
              >
                {newSas.slice(0, 3)} {newSas.slice(3)}
              </div>
              <p className="text-xs text-muted-foreground">
                {t("sync.pairing.verifyCodeDescription")}
              </p>
              {!newConfirmed ? (
                <div className="flex justify-center gap-2">
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => void handleConfirmNewDeviceSas()}
                  >
                    {t("sync.pairing.codesMatch")}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void resetAll()}
                  >
                    {t("sync.pairing.cancel")}
                  </Button>
                </div>
              ) : (
                <div className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
                  <Loader2 className="size-3.5 animate-spin" />
                  {t("sync.pairing.waitingForKeyTransfer")}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {mode === "approver" && !approverSession && (
        <div className="space-y-3">
          <p className="text-xs text-muted-foreground">
            {t("sync.pairing.approverInstructions")}
          </p>
          {scanningCamera && (
            <div className="space-y-2">
              <video
                ref={videoRef}
                className="mx-auto max-h-56 w-full rounded-md border bg-black object-cover"
                playsInline
                muted
              />
              <Button size="sm" variant="outline" onClick={stopCamera}>
                {t("sync.pairing.stopCamera")}
              </Button>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {hasNativeBarcodeDetector() && !scanningCamera && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => void handleStartCameraScan()}
              >
                <Camera className="size-4" />
                {t("sync.pairing.scanQrButton")}
              </Button>
            )}
            <Input
              value={codeInput}
              onChange={(e) => setCodeInput(e.target.value)}
              placeholder="NBX-XXXX-XXXX"
              aria-label={t("sync.pairing.codeInputLabel")}
              className="max-w-xs font-mono text-xs"
            />
            <Button
              size="sm"
              disabled={busy || !codeInput.trim()}
              onClick={() => void handleJoinWithCode(codeInput)}
            >
              {busy && <Loader2 className="size-4 animate-spin" />}
              {t("sync.pairing.continueButton")}
            </Button>
          </div>
        </div>
      )}

      {mode === "approver" && approverSession && (
        <div className="space-y-3 rounded-md border border-border bg-background p-3 text-center">
          <div className="flex items-center justify-center gap-1.5 text-xs font-medium text-foreground">
            <ShieldCheck className="size-4 text-primary" />
            {t("sync.pairing.verifyDeviceTitle", {
              device: approverSession.newDeviceName,
            })}
          </div>
          <div
            data-testid="pairing-sas-code"
            className="font-mono text-2xl font-bold tracking-[0.3em] text-foreground"
          >
            {approverSession.sas.slice(0, 3)} {approverSession.sas.slice(3)}
          </div>
          <p className="text-xs text-muted-foreground">
            {t("sync.pairing.verifyCodeDescription")} (
            {formattedCountdown})
          </p>
          {!approverConfirmed ? (
            <div className="flex justify-center gap-2">
              <Button
                size="sm"
                onClick={() => setApproverConfirmed(true)}
              >
                {t("sync.pairing.codesMatch")}
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => void resetAll()}
              >
                {t("sync.pairing.cancel")}
              </Button>
            </div>
          ) : (
            <div className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" />
              {t("sync.pairing.waitingForNewDeviceConfirm")}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
