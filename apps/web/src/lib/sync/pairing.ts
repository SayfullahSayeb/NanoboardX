import type { NanoboardXDB } from "@/lib/db/db";
import {
  base64ToBytes,
  bytesToBase64,
  deriveEcdhSharedBits,
  exportEcdhPublicKey,
  generateEcdhKeyPair,
  hkdfDeriveBytes,
  hmacSha256,
  importEcdhPublicKey,
  importWorkspaceKey,
  verifyHmacSha256,
} from "./crypto";
import type { DriveFileMeta, SyncTransport } from "./drive-transport";
import {
  exportWorkspaceKeyBundle,
  installWorkspaceKeyBundle,
  type StoredWorkspaceKey,
  type WorkspaceKeyBundle,
} from "./workspace-key";

export const PAIRING_TTL_MS = 5 * 60 * 1000; // 5 minutes per design Section 4
export const PAIRING_MAX_LOOKUP_FAILURES = 5;

const CROCKFORD = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const IV_BYTES = 12;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export type PairingErrorCode =
  | "EXPIRED"
  | "NOT_FOUND"
  | "REPLAYED"
  | "INVALID_PAYLOAD"
  | "SAS_MISMATCH"
  | "NOT_CONFIRMED"
  | "ACCOUNT_MISMATCH"
  | "RATE_LIMITED"
  | "ABORTED";

export class PairingError extends Error {
  readonly code: PairingErrorCode;

  constructor(code: PairingErrorCode, message: string) {
    super(message);
    this.name = "PairingError";
    this.code = code;
  }
}

/**
 * QR code payload shown by the new device.
 * Per design Section 4: NEVER contains WorkspaceKey or SAS, and never appears in a URL.
 */
export interface PairingQrPayload {
  v: 1;
  requestId: string;
  pubKeyN: string;
  expiresAt: number;
}

interface PairingReqFile {
  v: 1;
  requestId: string;
  pubKeyN: string;
  deviceId: string;
  deviceName: string;
  expiresAt: number;
}

interface PairingResFile {
  v: 1;
  requestId: string;
  pubKeyO: string;
  approverDeviceId: string;
  expiresAt: number;
}

interface PairingNackFile {
  v: 1;
  requestId: string;
  confirmedAt: number;
  mac: string;
}

interface PairingKeyFile {
  v: 1;
  requestId: string;
  iv: string;
  ciphertext: string;
}

interface WrappedPairingKeyPayload extends WorkspaceKeyBundle {
  accountPermissionId?: string | null;
}

// Track used/aborted request IDs in memory to prevent replay in the same session
const consumedRequestIds = new Set<string>();
let failedLookupCount = 0;

export function resetPairingRateLimitForTests(): void {
  failedLookupCount = 0;
  consumedRequestIds.clear();
}

export function generatePairingRequestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let chars = "";
  for (let i = 0; i < 8; i += 1) {
    chars += CROCKFORD[bytes[i] % CROCKFORD.length];
  }
  return `NBX-${chars.slice(0, 4)}-${chars.slice(4, 8)}`;
}

export function normalizePairingCode(input: string): string {
  const clean = input.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (clean.startsWith("NBX") && clean.length === 11) {
    return `NBX-${clean.slice(3, 7)}-${clean.slice(7, 11)}`;
  }
  if (clean.length === 8) {
    return `NBX-${clean.slice(0, 4)}-${clean.slice(4, 8)}`;
  }
  return input.trim().toUpperCase();
}

export function parsePairingQrOrCode(input: string): {
  requestId: string;
  expectedPubKeyN?: string;
  qrExpiresAt?: number;
} {
  const trimmed = input.trim();
  if (trimmed.startsWith("{")) {
    let parsed: Partial<PairingQrPayload>;
    try {
      parsed = JSON.parse(trimmed) as Partial<PairingQrPayload>;
    } catch {
      throw new PairingError("INVALID_PAYLOAD", "Invalid pairing QR code.");
    }
    if (
      parsed.v !== 1 ||
      typeof parsed.requestId !== "string" ||
      typeof parsed.pubKeyN !== "string" ||
      typeof parsed.expiresAt !== "number"
    ) {
      throw new PairingError("INVALID_PAYLOAD", "Incomplete pairing QR payload.");
    }
    return {
      requestId: normalizePairingCode(parsed.requestId),
      expectedPubKeyN: parsed.pubKeyN,
      qrExpiresAt: parsed.expiresAt,
    };
  }
  const requestId = normalizePairingCode(trimmed);
  if (!/^NBX-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(requestId)) {
    throw new PairingError(
      "INVALID_PAYLOAD",
      "Invalid pairing code. Expected format NBX-XXXX-XXXX.",
    );
  }
  return { requestId };
}

function buildTranscript(
  requestId: string,
  pubKeyN: string,
  pubKeyO: string,
): string {
  return `v=1|${requestId}|${pubKeyN}|${pubKeyO}`;
}

async function derivePairingSecrets(
  sharedBits: Uint8Array,
  transcript: string,
): Promise<{
  sas: string;
  macKey: Uint8Array<ArrayBuffer>;
  wrapKey: CryptoKey;
}> {
  const sasBytes = await hkdfDeriveBytes(
    sharedBits,
    `nbx-pairing-sas|${transcript}`,
    4,
  );
  const view = new DataView(
    sasBytes.buffer,
    sasBytes.byteOffset,
    sasBytes.byteLength,
  );
  const sasNum = view.getUint32(0, false) % 1_000_000;
  const sas = String(sasNum).padStart(6, "0");

  const macKey = await hkdfDeriveBytes(
    sharedBits,
    `nbx-pairing-mac|${transcript}`,
    32,
  );
  const wrapKeyBytes = await hkdfDeriveBytes(
    sharedBits,
    `nbx-pairing-wrap|${transcript}`,
    32,
  );
  const wrapKey = await importWorkspaceKey(wrapKeyBytes);
  return { sas, macKey, wrapKey };
}

async function findPairingFile(
  transport: SyncTransport,
  pairingFolderId: string,
  fileName: string,
): Promise<DriveFileMeta | null> {
  const files = await transport.listFiles(pairingFolderId);
  return files.find((f) => f.name === fileName) ?? null;
}

export async function cleanupPairingFiles(
  transport: SyncTransport,
  pairingFolderId: string,
  requestId: string,
): Promise<void> {
  try {
    const files = await transport.listFiles(pairingFolderId);
    const prefix = `${requestId}.`;
    for (const f of files) {
      if (f.name.startsWith(prefix)) {
        await transport.deleteFile(f.id).catch(() => undefined);
      }
    }
  } catch {
    // Best-effort cleanup
  }
}

export interface NewDevicePairingSession {
  requestId: string;
  qrPayload: PairingQrPayload;
  qrText: string;
  expiresAt: number;
  pairingFolderId: string;
  /** Checks Drive for pairing/<requestId>.res and derives the 6-digit SAS when ready. */
  checkForApproverResponse(nowMs?: number): Promise<{ sas: string } | null>;
  /**
   * Call ONLY after the user explicitly confirms the 6-digit SAS matches on this device.
   * Uploads pairing/<requestId>.nack (authenticated confirmation, no key).
   */
  confirmSas(nowMs?: number): Promise<void>;
  /**
   * Checks Drive for pairing/<requestId>.key (only allowed after confirmSas()),
   * unwraps the WorkspaceKey, checks Google account match, installs it, and deletes pairing files.
   */
  checkAndInstallWrappedKey(
    db: NanoboardXDB,
    nowMs?: number,
  ): Promise<StoredWorkspaceKey | null>;
  /** Aborts pairing and deletes all Drive pairing files for this request. */
  abort(): Promise<void>;
}

export async function startPairingAsNewDevice(
  transport: SyncTransport,
  rootFolderId: string,
  input: {
    deviceId: string;
    deviceName: string;
    nowMs?: number;
  },
): Promise<NewDevicePairingSession> {
  const now = input.nowMs ?? Date.now();
  const expiresAt = now + PAIRING_TTL_MS;
  const requestId = generatePairingRequestId();
  const keyPair = await generateEcdhKeyPair(false);
  const pubKeyN = await exportEcdhPublicKey(keyPair.publicKey);
  const pairingFolder = await transport.findOrCreateFolder(
    "pairing",
    rootFolderId,
  );

  const reqFile: PairingReqFile = {
    v: 1,
    requestId,
    pubKeyN,
    deviceId: input.deviceId,
    deviceName: input.deviceName,
    expiresAt,
  };
  await transport.uploadFile({
    id: await transport.generateFileId(),
    name: `${requestId}.req`,
    parentId: pairingFolder.id,
    mimeType: "application/json",
    body: encoder.encode(JSON.stringify(reqFile)),
  });

  const qrPayload: PairingQrPayload = {
    v: 1,
    requestId,
    pubKeyN,
    expiresAt,
  };
  const qrText = JSON.stringify(qrPayload);

  let derived: {
    sas: string;
    macKey: Uint8Array<ArrayBuffer>;
    wrapKey: CryptoKey;
    transcript: string;
  } | null = null;
  let userConfirmed = false;
  let aborted = false;

  const ensureActive = (nowMs: number) => {
    if (aborted) {
      throw new PairingError("ABORTED", "Pairing was cancelled.");
    }
    if (nowMs > expiresAt) {
      throw new PairingError(
        "EXPIRED",
        "Pairing request expired after 5 minutes. Start a new pairing request.",
      );
    }
  };

  return {
    requestId,
    qrPayload,
    qrText,
    expiresAt,
    pairingFolderId: pairingFolder.id,

    async checkForApproverResponse(nowMs = Date.now()) {
      ensureActive(nowMs);
      if (derived) return { sas: derived.sas };

      const resMeta = await findPairingFile(
        transport,
        pairingFolder.id,
        `${requestId}.res`,
      );
      if (!resMeta) return null;

      const bytes = await transport.downloadFile(resMeta.id);
      const res = JSON.parse(decoder.decode(bytes)) as PairingResFile;
      if (
        res.v !== 1 ||
        res.requestId !== requestId ||
        typeof res.pubKeyO !== "string"
      ) {
        throw new PairingError("INVALID_PAYLOAD", "Invalid pairing response.");
      }
      const peerPub = await importEcdhPublicKey(res.pubKeyO);
      const shared = await deriveEcdhSharedBits(keyPair.privateKey, peerPub);
      const transcript = buildTranscript(requestId, pubKeyN, res.pubKeyO);
      const secrets = await derivePairingSecrets(shared, transcript);
      derived = { ...secrets, transcript };
      return { sas: secrets.sas };
    },

    async confirmSas(nowMs = Date.now()) {
      ensureActive(nowMs);
      if (!derived) {
        throw new PairingError(
          "NOT_CONFIRMED",
          "Wait for the existing device before confirming the code.",
        );
      }
      if (userConfirmed) return;

      const mac = await hmacSha256(
        derived.macKey,
        `confirm|${derived.transcript}`,
      );
      const nack: PairingNackFile = {
        v: 1,
        requestId,
        confirmedAt: nowMs,
        mac,
      };
      await transport.uploadFile({
        id: await transport.generateFileId(),
        name: `${requestId}.nack`,
        parentId: pairingFolder.id,
        mimeType: "application/json",
        body: encoder.encode(JSON.stringify(nack)),
      });
      userConfirmed = true;
    },

    async checkAndInstallWrappedKey(db: NanoboardXDB, nowMs = Date.now()) {
      ensureActive(nowMs);
      if (!userConfirmed || !derived) {
        throw new PairingError(
          "NOT_CONFIRMED",
          "You must confirm the 6-digit verification code first.",
        );
      }
      const keyMeta = await findPairingFile(
        transport,
        pairingFolder.id,
        `${requestId}.key`,
      );
      if (!keyMeta) return null;

      const bytes = await transport.downloadFile(keyMeta.id);
      const keyFile = JSON.parse(decoder.decode(bytes)) as PairingKeyFile;
      if (
        keyFile.v !== 1 ||
        keyFile.requestId !== requestId ||
        typeof keyFile.iv !== "string" ||
        typeof keyFile.ciphertext !== "string"
      ) {
        throw new PairingError("INVALID_PAYLOAD", "Invalid wrapped key file.");
      }

      const iv = base64ToBytes(keyFile.iv);
      const ct = base64ToBytes(keyFile.ciphertext);
      let payload: WrappedPairingKeyPayload;
      try {
        const pt = await crypto.subtle.decrypt(
          {
            name: "AES-GCM",
            iv,
            additionalData: new Uint8Array(encoder.encode(derived.transcript)),
          },
          derived.wrapKey,
          ct,
        );
        payload = JSON.parse(decoder.decode(pt)) as WrappedPairingKeyPayload;
      } catch {
        throw new PairingError(
          "SAS_MISMATCH",
          "Key verification failed. The pairing codes may not match.",
        );
      }

      const account = await transport.getAccountInfo();
      if (
        payload.accountPermissionId &&
        account.permissionId &&
        payload.accountPermissionId !== account.permissionId
      ) {
        await cleanupPairingFiles(transport, pairingFolder.id, requestId);
        throw new PairingError(
          "ACCOUNT_MISMATCH",
          "This device is connected to a different Google account than the existing device.",
        );
      }

      const installed = await installWorkspaceKeyBundle(db, payload);
      consumedRequestIds.add(requestId);
      await cleanupPairingFiles(transport, pairingFolder.id, requestId);
      return installed;
    },

    async abort() {
      aborted = true;
      consumedRequestIds.add(requestId);
      await cleanupPairingFiles(transport, pairingFolder.id, requestId);
    },
  };
}

export interface ApproverPairingSession {
  requestId: string;
  sas: string;
  newDeviceName: string;
  expiresAt: number;
  pairingFolderId: string;
  /**
   * Call ONLY after the user explicitly confirms the 6-digit SAS matches on this device.
   * Checks that the new device ALSO uploaded a valid MAC'd .nack confirmation, verifies
   * Google account match, and only then uploads pairing/<requestId>.key.
   * Returns true if the key was uploaded, or false if still waiting for the new device to confirm.
   */
  confirmSasAndTransferKey(
    storedKey: StoredWorkspaceKey,
    workspaceAccountPermissionId: string | null,
    nowMs?: number,
  ): Promise<boolean>;
  /** Aborts pairing and deletes all Drive pairing files for this request. */
  abort(): Promise<void>;
}

export async function joinPairingAsExistingDevice(
  transport: SyncTransport,
  rootFolderId: string,
  input: {
    qrOrCode: string;
    approverDeviceId: string;
    nowMs?: number;
  },
): Promise<ApproverPairingSession> {
  if (failedLookupCount >= PAIRING_MAX_LOOKUP_FAILURES) {
    throw new PairingError(
      "RATE_LIMITED",
      "Too many failed pairing attempts. Please try again later.",
    );
  }

  const now = input.nowMs ?? Date.now();
  const parsed = parsePairingQrOrCode(input.qrOrCode);
  const { requestId, expectedPubKeyN } = parsed;

  if (consumedRequestIds.has(requestId)) {
    throw new PairingError(
      "REPLAYED",
      "This pairing request has already been used.",
    );
  }

  const pairingFolder = await transport.findOrCreateFolder(
    "pairing",
    rootFolderId,
  );
  const files = await transport.listFiles(pairingFolder.id);
  const reqMeta = files.find((f) => f.name === `${requestId}.req`);
  if (!reqMeta) {
    failedLookupCount += 1;
    throw new PairingError(
      "NOT_FOUND",
      "Pairing request not found. Check the code and make sure both devices use the same Google account.",
    );
  }

  // Enforce single-use: reject if a response or key already exists
  if (
    files.some(
      (f) => f.name === `${requestId}.res` || f.name === `${requestId}.key`,
    )
  ) {
    throw new PairingError(
      "REPLAYED",
      "This pairing request has already been claimed. Start a fresh request on the new device.",
    );
  }

  const reqBytes = await transport.downloadFile(reqMeta.id);
  const req = JSON.parse(decoder.decode(reqBytes)) as PairingReqFile;
  if (
    req.v !== 1 ||
    req.requestId !== requestId ||
    typeof req.pubKeyN !== "string" ||
    typeof req.expiresAt !== "number"
  ) {
    throw new PairingError("INVALID_PAYLOAD", "Invalid pairing request file.");
  }
  if (now > req.expiresAt) {
    await cleanupPairingFiles(transport, pairingFolder.id, requestId);
    throw new PairingError(
      "EXPIRED",
      "Pairing request has expired. Start a new pairing request on the new device.",
    );
  }
  if (expectedPubKeyN && req.pubKeyN !== expectedPubKeyN) {
    await cleanupPairingFiles(transport, pairingFolder.id, requestId);
    throw new PairingError(
      "SAS_MISMATCH",
      "Pairing public key mismatch. Pairing aborted for security.",
    );
  }

  // Successful lookup resets failure counter
  failedLookupCount = 0;

  const keyPairO = await generateEcdhKeyPair(false);
  const pubKeyO = await exportEcdhPublicKey(keyPairO.publicKey);
  const peerPubN = await importEcdhPublicKey(req.pubKeyN);
  const shared = await deriveEcdhSharedBits(keyPairO.privateKey, peerPubN);
  const transcript = buildTranscript(requestId, req.pubKeyN, pubKeyO);
  const { sas, macKey, wrapKey } = await derivePairingSecrets(
    shared,
    transcript,
  );

  const resFile: PairingResFile = {
    v: 1,
    requestId,
    pubKeyO,
    approverDeviceId: input.approverDeviceId,
    expiresAt: req.expiresAt,
  };
  await transport.uploadFile({
    id: await transport.generateFileId(),
    name: `${requestId}.res`,
    parentId: pairingFolder.id,
    mimeType: "application/json",
    body: encoder.encode(JSON.stringify(resFile)),
  });

  let aborted = false;
  let transferred = false;

  return {
    requestId,
    sas,
    newDeviceName: req.deviceName || "New device",
    expiresAt: req.expiresAt,
    pairingFolderId: pairingFolder.id,

    async confirmSasAndTransferKey(
      storedKey: StoredWorkspaceKey,
      workspaceAccountPermissionId: string | null,
      nowMs = Date.now(),
    ): Promise<boolean> {
      if (aborted) {
        throw new PairingError("ABORTED", "Pairing was cancelled.");
      }
      if (transferred) return true;
      if (nowMs > req.expiresAt) {
        await cleanupPairingFiles(transport, pairingFolder.id, requestId);
        throw new PairingError(
          "EXPIRED",
          "Pairing request expired before confirmation completed.",
        );
      }

      // Verify Google account match before sending key
      const account = await transport.getAccountInfo();
      if (
        workspaceAccountPermissionId &&
        account.permissionId &&
        workspaceAccountPermissionId !== account.permissionId
      ) {
        await cleanupPairingFiles(transport, pairingFolder.id, requestId);
        throw new PairingError(
          "ACCOUNT_MISMATCH",
          "This device is connected to a different Google account.",
        );
      }

      // Require the new device's MAC'd confirmation (.nack) before uploading the key
      const nackMeta = await findPairingFile(
        transport,
        pairingFolder.id,
        `${requestId}.nack`,
      );
      if (!nackMeta) {
        return false;
      }

      const nackBytes = await transport.downloadFile(nackMeta.id);
      const nack = JSON.parse(decoder.decode(nackBytes)) as PairingNackFile;
      const validMac =
        nack.v === 1 &&
        nack.requestId === requestId &&
        typeof nack.mac === "string" &&
        (await verifyHmacSha256(macKey, `confirm|${transcript}`, nack.mac));
      if (!validMac) {
        await cleanupPairingFiles(transport, pairingFolder.id, requestId);
        throw new PairingError(
          "SAS_MISMATCH",
          "New device confirmation could not be verified. Pairing aborted.",
        );
      }

      const payload: WrappedPairingKeyPayload = {
        ...exportWorkspaceKeyBundle(storedKey),
        accountPermissionId:
          workspaceAccountPermissionId ?? account.permissionId ?? null,
      };
      const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
      const ct = new Uint8Array(
        await crypto.subtle.encrypt(
          {
            name: "AES-GCM",
            iv,
            additionalData: new Uint8Array(encoder.encode(transcript)),
          },
          wrapKey,
          new Uint8Array(encoder.encode(JSON.stringify(payload))),
        ),
      );
      const keyFile: PairingKeyFile = {
        v: 1,
        requestId,
        iv: bytesToBase64(iv),
        ciphertext: bytesToBase64(ct),
      };
      await transport.uploadFile({
        id: await transport.generateFileId(),
        name: `${requestId}.key`,
        parentId: pairingFolder.id,
        mimeType: "application/json",
        body: encoder.encode(JSON.stringify(keyFile)),
      });
      transferred = true;
      consumedRequestIds.add(requestId);
      return true;
    },

    async abort() {
      aborted = true;
      consumedRequestIds.add(requestId);
      await cleanupPairingFiles(transport, pairingFolder.id, requestId);
    },
  };
}
