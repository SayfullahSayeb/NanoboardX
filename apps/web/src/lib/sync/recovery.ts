import { createId } from "@paralleldrive/cuid2";
import type { NanoboardXDB } from "@/lib/db/db";
import {
  base64ToBytes,
  bytesToBase64,
} from "./crypto";
import type { DriveFileMeta, SyncTransport } from "./drive-transport";
import {
  exportWorkspaceKeyBundle,
  installWorkspaceKeyBundle,
  type StoredWorkspaceKey,
  type WorkspaceKeyBundle,
} from "./workspace-key";

export const RECOVERY_KDF_DEFAULT_ITERATIONS = 600_000;
export const RECOVERY_MIN_LENGTH = 12;
export const RECOVERY_RECOMMENDED_LENGTH = 16;

const SALT_BYTES = 16;
const IV_BYTES = 12;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface RecoveryKeyEnvelope {
  format: "nanoboard-x-recovery";
  version: 1;
  keyVersion: number;
  kdf: {
    name: "PBKDF2-SHA256";
    iterations: number;
    salt: string;
  };
  encryption: {
    algorithm: "AES-256-GCM";
    iv: string;
  };
  ciphertext: string;
  createdAt: number;
}

export interface RecoveryKeyPayload extends WorkspaceKeyBundle {
  accountPermissionId?: string | null;
  createdAt: number;
}

export type PassphraseStrength = "weak" | "fair" | "strong";

export function evaluatePassphraseStrength(passphrase: string): {
  strength: PassphraseStrength;
  wordCount: number;
  length: number;
  acceptable: boolean;
} {
  const trimmed = passphrase.trim();
  const length = trimmed.length;
  const words = trimmed.split(/\s+/).filter(Boolean);
  const wordCount = words.length;
  const hasMixedClasses =
    /[a-z]/.test(trimmed) &&
    /[A-Z]/.test(trimmed) &&
    /[0-9]/.test(trimmed);

  if (length >= RECOVERY_RECOMMENDED_LENGTH || (wordCount >= 4 && length >= 14)) {
    return { strength: "strong", wordCount, length, acceptable: true };
  }
  if (length >= RECOVERY_MIN_LENGTH && (hasMixedClasses || wordCount >= 3)) {
    return { strength: "fair", wordCount, length, acceptable: true };
  }
  return {
    strength: "weak",
    wordCount,
    length,
    acceptable: length >= RECOVERY_MIN_LENGTH,
  };
}

function canonicalRecoveryAad(envelope: {
  format: "nanoboard-x-recovery";
  version: 1;
  keyVersion: number;
  kdf: RecoveryKeyEnvelope["kdf"];
  createdAt: number;
}): Uint8Array<ArrayBuffer> {
  return new Uint8Array(
    encoder.encode(
      JSON.stringify({
        format: envelope.format,
        version: envelope.version,
        keyVersion: envelope.keyVersion,
        kdf: envelope.kdf,
        createdAt: envelope.createdAt,
      }),
    ),
  );
}

async function derivePassphraseKey(
  passphrase: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(encoder.encode(passphrase)),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt,
      iterations,
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function wrapWorkspaceKeyWithPassphrase(
  stored: StoredWorkspaceKey,
  passphrase: string,
  options?: {
    accountPermissionId?: string | null;
    iterations?: number;
    nowMs?: number;
  },
): Promise<RecoveryKeyEnvelope> {
  if (!passphrase || passphrase.length < RECOVERY_MIN_LENGTH) {
    throw new Error(
      `Recovery passphrase must be at least ${RECOVERY_MIN_LENGTH} characters.`,
    );
  }
  const iterations = options?.iterations ?? RECOVERY_KDF_DEFAULT_ITERATIONS;
  const createdAt = options?.nowMs ?? Date.now();
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const wrappingKey = await derivePassphraseKey(passphrase, salt, iterations);

  const kdf: RecoveryKeyEnvelope["kdf"] = {
    name: "PBKDF2-SHA256",
    iterations,
    salt: bytesToBase64(salt),
  };
  const aad = canonicalRecoveryAad({
    format: "nanoboard-x-recovery",
    version: 1,
    keyVersion: stored.keyVersion,
    kdf,
    createdAt,
  });

  const payload: RecoveryKeyPayload = {
    ...exportWorkspaceKeyBundle(stored),
    accountPermissionId: options?.accountPermissionId ?? null,
    createdAt,
  };

  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: aad },
      wrappingKey,
      new Uint8Array(encoder.encode(JSON.stringify(payload))),
    ),
  );

  return {
    format: "nanoboard-x-recovery",
    version: 1,
    keyVersion: stored.keyVersion,
    kdf,
    encryption: {
      algorithm: "AES-256-GCM",
      iv: bytesToBase64(iv),
    },
    ciphertext: bytesToBase64(ct),
    createdAt,
  };
}

export class RecoveryPassphraseError extends Error {
  readonly code:
    | "INVALID_ENVELOPE"
    | "WRONG_PASSPHRASE"
    | "NOT_FOUND"
    | "ACCOUNT_MISMATCH";

  constructor(
    code:
      | "INVALID_ENVELOPE"
      | "WRONG_PASSPHRASE"
      | "NOT_FOUND"
      | "ACCOUNT_MISMATCH",
    message: string,
  ) {
    super(message);
    this.name = "RecoveryPassphraseError";
    this.code = code;
  }
}

export async function unwrapWorkspaceKeyWithPassphrase(
  envelope: RecoveryKeyEnvelope,
  passphrase: string,
): Promise<RecoveryKeyPayload> {
  if (
    !envelope ||
    envelope.format !== "nanoboard-x-recovery" ||
    envelope.version !== 1 ||
    envelope.kdf?.name !== "PBKDF2-SHA256" ||
    typeof envelope.kdf.iterations !== "number" ||
    envelope.kdf.iterations < 10_000 ||
    typeof envelope.kdf.salt !== "string" ||
    envelope.encryption?.algorithm !== "AES-256-GCM" ||
    typeof envelope.encryption.iv !== "string" ||
    typeof envelope.ciphertext !== "string"
  ) {
    throw new RecoveryPassphraseError(
      "INVALID_ENVELOPE",
      "Invalid recovery key file.",
    );
  }

  const salt = base64ToBytes(envelope.kdf.salt);
  const iv = base64ToBytes(envelope.encryption.iv);
  const ct = base64ToBytes(envelope.ciphertext);
  if (salt.length !== SALT_BYTES || iv.length !== IV_BYTES) {
    throw new RecoveryPassphraseError(
      "INVALID_ENVELOPE",
      "Invalid recovery key parameters.",
    );
  }

  const wrappingKey = await derivePassphraseKey(
    passphrase,
    salt,
    envelope.kdf.iterations,
  );
  const aad = canonicalRecoveryAad({
    format: envelope.format,
    version: envelope.version,
    keyVersion: envelope.keyVersion,
    kdf: envelope.kdf,
    createdAt: envelope.createdAt,
  });

  try {
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: aad },
      wrappingKey,
      ct,
    );
    return JSON.parse(decoder.decode(pt)) as RecoveryKeyPayload;
  } catch {
    throw new RecoveryPassphraseError(
      "WRONG_PASSPHRASE",
      "Incorrect recovery passphrase or corrupted recovery file.",
    );
  }
}

export async function uploadRecoveryKeyToDrive(
  transport: SyncTransport,
  rootFolderId: string,
  stored: StoredWorkspaceKey,
  passphrase: string,
  options?: {
    accountPermissionId?: string | null;
    iterations?: number;
    nowMs?: number;
  },
): Promise<{ file: DriveFileMeta; envelope: RecoveryKeyEnvelope }> {
  const keysFolder = await transport.findOrCreateFolder("keys", rootFolderId);
  const envelope = await wrapWorkspaceKeyWithPassphrase(
    stored,
    passphrase,
    options,
  );
  const fileName = `recovery-v${stored.keyVersion}-${createId()}.nbxkey`;
  const id = await transport.generateFileId();
  const body = encoder.encode(JSON.stringify(envelope));
  const file = await transport.uploadFile({
    id,
    name: fileName,
    parentId: keysFolder.id,
    mimeType: "application/json",
    body,
  });

  // Remove older recovery files after the new one is safely uploaded
  try {
    const existing = await transport.listFiles(keysFolder.id);
    for (const f of existing) {
      if (f.id !== file.id && f.name.startsWith("recovery-") && f.name.endsWith(".nbxkey")) {
        await transport.deleteFile(f.id).catch(() => undefined);
      }
    }
  } catch {
    // Best-effort cleanup
  }

  return { file, envelope };
}

export async function findLatestRecoveryKeyOnDrive(
  transport: SyncTransport,
  rootFolderId: string,
): Promise<{ file: DriveFileMeta; envelope: RecoveryKeyEnvelope } | null> {
  const keysFolder = await transport.findOrCreateFolder("keys", rootFolderId);
  const files = await transport.listFiles(keysFolder.id);
  const candidates = files.filter(
    (f) => f.name.startsWith("recovery-") && f.name.endsWith(".nbxkey"),
  );
  if (candidates.length === 0) return null;

  let newest: { file: DriveFileMeta; envelope: RecoveryKeyEnvelope } | null = null;
  for (const file of candidates) {
    try {
      const bytes = await transport.downloadFile(file.id);
      const envelope = JSON.parse(decoder.decode(bytes)) as RecoveryKeyEnvelope;
      if (envelope.format !== "nanoboard-x-recovery" || envelope.version !== 1) {
        continue;
      }
      if (
        !newest ||
        envelope.keyVersion > newest.envelope.keyVersion ||
        (envelope.keyVersion === newest.envelope.keyVersion &&
          envelope.createdAt > newest.envelope.createdAt)
      ) {
        newest = { file, envelope };
      }
    } catch {
      // Skip malformed files
    }
  }
  return newest;
}

export async function restoreWorkspaceKeyWithPassphrase(
  db: NanoboardXDB,
  transport: SyncTransport,
  rootFolderId: string,
  passphrase: string,
): Promise<StoredWorkspaceKey> {
  const found = await findLatestRecoveryKeyOnDrive(transport, rootFolderId);
  if (!found) {
    throw new RecoveryPassphraseError(
      "NOT_FOUND",
      "No recovery key was found in your Google Drive.",
    );
  }
  const payload = await unwrapWorkspaceKeyWithPassphrase(
    found.envelope,
    passphrase,
  );
  const account = await transport.getAccountInfo();
  if (
    payload.accountPermissionId &&
    account.permissionId &&
    payload.accountPermissionId !== account.permissionId
  ) {
    throw new RecoveryPassphraseError(
      "ACCOUNT_MISMATCH",
      "This device is connected to a different Google account than the recovery key.",
    );
  }
  const installed = await installWorkspaceKeyBundle(db, payload);
  await db.syncMeta.bulkPut([
    { key: "recoveryKeyVersion", value: installed.keyVersion },
    { key: "recoveryKeyConfiguredAt", value: found.envelope.createdAt },
  ]);
  return installed;
}
