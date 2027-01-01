import { createId } from "@paralleldrive/cuid2";
import type { NanoboardXDB } from "@/lib/db/db";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  deriveAttachmentKey,
  exportEcdhPublicKey,
  generateEcdhKeyPair,
  generateWorkspaceKeyBytes,
  importAttachmentHmacKey,
  importWorkspaceKey,
} from "./crypto";

export const SYNC_KEY_PREFIX = "nbx1_";
const WORKSPACE_KEY_META = "workspaceKeyRaw";
const WORKSPACE_KEY_VERSION_META = "workspaceKeyVersion";
const WORKSPACE_KEY_HISTORY_META = "workspaceKeyHistory";
const WORKSPACE_ID_META = "workspaceId";
const ATTACHMENT_KEY_META = "attachmentKeyRaw";
const DEVICE_CRYPTO_PUB_META = "deviceCryptoPubKey";
const DEVICE_CRYPTO_PRIV_JWK_META = "deviceCryptoPrivJwk";

export interface StoredWorkspaceKey {
  workspaceId: string;
  keyVersion: number;
  key: CryptoKey;
  raw: Uint8Array<ArrayBuffer>;
  attachmentKey: CryptoKey;
  attachmentKeyRaw: Uint8Array<ArrayBuffer>;
  /** All known raw keys indexed by keyVersion (base64url) so active devices can decrypt historical files after rotation. */
  keyHistory: Record<number, string>;
}

export interface WorkspaceKeyBundle {
  workspaceId: string;
  keyVersion: number;
  workspaceKeyB64: string;
  attachmentKeyB64: string;
  keyHistory?: Record<number, string>;
}

export function formatSyncKeyForExport(raw: Uint8Array): string {
  if (raw.length !== 32) {
    throw new Error("Workspace key must be 32 bytes");
  }
  return `${SYNC_KEY_PREFIX}${bytesToBase64Url(raw)}`;
}

export function parseSyncKeyFromImport(input: string): Uint8Array<ArrayBuffer> {
  const trimmed = input.trim();
  if (!trimmed.startsWith(SYNC_KEY_PREFIX)) {
    throw new Error(
      `Invalid sync key format. Expected key starting with "${SYNC_KEY_PREFIX}".`,
    );
  }
  const encoded = trimmed.slice(SYNC_KEY_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) {
    throw new Error("Sync key contains invalid characters.");
  }
  const bytes = base64UrlToBytes(encoded);
  if (bytes.length !== 32) {
    throw new Error("Sync key must decode to exactly 32 bytes.");
  }
  return bytes;
}

function parseKeyHistory(value: unknown, currentVersion: number, currentRawB64: string): Record<number, string> {
  const out: Record<number, string> = {};
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const ver = Number(k);
      if (Number.isInteger(ver) && ver >= 1 && typeof v === "string" && v) {
        out[ver] = v;
      }
    }
  }
  out[currentVersion] = currentRawB64;
  return out;
}

export async function getStoredWorkspaceKey(
  db: NanoboardXDB,
): Promise<StoredWorkspaceKey | null> {
  const [rawRow, versionRow, wsIdRow, attRow, historyRow] =
    await db.syncMeta.bulkGet([
      WORKSPACE_KEY_META,
      WORKSPACE_KEY_VERSION_META,
      WORKSPACE_ID_META,
      ATTACHMENT_KEY_META,
      WORKSPACE_KEY_HISTORY_META,
    ]);
  if (typeof rawRow?.value !== "string" || !rawRow.value) {
    return null;
  }
  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = base64UrlToBytes(rawRow.value);
  } catch {
    return null;
  }
  if (raw.length !== 32) {
    return null;
  }

  const keyVersion =
    typeof versionRow?.value === "number" && versionRow.value >= 1
      ? versionRow.value
      : 1;
  const workspaceId =
    typeof wsIdRow?.value === "string" && wsIdRow.value ? wsIdRow.value : "";
  const keyHistory = parseKeyHistory(historyRow?.value, keyVersion, rawRow.value);

  const key = await importWorkspaceKey(raw);
  let attachmentKeyRaw: Uint8Array<ArrayBuffer>;
  let attachmentKey: CryptoKey;
  if (typeof attRow?.value === "string" && attRow.value) {
    attachmentKeyRaw = base64UrlToBytes(attRow.value);
    attachmentKey = await importAttachmentHmacKey(attachmentKeyRaw);
  } else {
    const derived = await deriveAttachmentKey(raw);
    attachmentKeyRaw = derived.raw;
    attachmentKey = derived.key;
    await db.syncMeta.put({
      key: ATTACHMENT_KEY_META,
      value: bytesToBase64Url(attachmentKeyRaw),
    });
  }

  return {
    workspaceId,
    keyVersion,
    key,
    raw,
    attachmentKey,
    attachmentKeyRaw,
    keyHistory,
  };
}

export async function getWorkspaceKeyForVersion(
  stored: StoredWorkspaceKey,
  keyVersion: number,
): Promise<CryptoKey | null> {
  if (keyVersion === stored.keyVersion) {
    return stored.key;
  }
  const encoded = stored.keyHistory[keyVersion];
  if (!encoded) return null;
  try {
    const raw = base64UrlToBytes(encoded);
    if (raw.length !== 32) return null;
    return await importWorkspaceKey(raw);
  } catch {
    return null;
  }
}

export function exportWorkspaceKeyBundle(
  stored: StoredWorkspaceKey,
): WorkspaceKeyBundle {
  return {
    workspaceId: stored.workspaceId,
    keyVersion: stored.keyVersion,
    workspaceKeyB64: bytesToBase64Url(stored.raw),
    attachmentKeyB64: bytesToBase64Url(stored.attachmentKeyRaw),
    keyHistory: { ...stored.keyHistory },
  };
}

export async function createWorkspaceKey(
  db: NanoboardXDB,
  workspaceId: string = `ws_${createId()}`,
): Promise<StoredWorkspaceKey> {
  const raw = generateWorkspaceKeyBytes();
  const key = await importWorkspaceKey(raw);
  const derived = await deriveAttachmentKey(raw);
  const rawB64 = bytesToBase64Url(raw);
  const keyHistory: Record<number, string> = { 1: rawB64 };

  await db.syncMeta.bulkPut([
    { key: WORKSPACE_KEY_META, value: rawB64 },
    { key: WORKSPACE_KEY_VERSION_META, value: 1 },
    { key: WORKSPACE_KEY_HISTORY_META, value: keyHistory },
    { key: WORKSPACE_ID_META, value: workspaceId },
    { key: ATTACHMENT_KEY_META, value: bytesToBase64Url(derived.raw) },
  ]);

  return {
    workspaceId,
    keyVersion: 1,
    key,
    raw,
    attachmentKey: derived.key,
    attachmentKeyRaw: derived.raw,
    keyHistory,
  };
}

export async function installWorkspaceKeyBundle(
  db: NanoboardXDB,
  bundle: WorkspaceKeyBundle,
): Promise<StoredWorkspaceKey> {
  const raw = base64UrlToBytes(bundle.workspaceKeyB64);
  if (raw.length !== 32) {
    throw new Error("Invalid workspace key length in bundle");
  }
  const attachmentKeyRaw = base64UrlToBytes(bundle.attachmentKeyB64);
  if (attachmentKeyRaw.length !== 32) {
    throw new Error("Invalid attachment key length in bundle");
  }
  const key = await importWorkspaceKey(raw);
  const attachmentKey = await importAttachmentHmacKey(attachmentKeyRaw);
  const keyVersion = Math.max(1, Math.floor(bundle.keyVersion || 1));
  const keyHistory = parseKeyHistory(
    bundle.keyHistory,
    keyVersion,
    bundle.workspaceKeyB64,
  );

  const updates: { key: string; value: unknown }[] = [
    { key: WORKSPACE_KEY_META, value: bundle.workspaceKeyB64 },
    { key: WORKSPACE_KEY_VERSION_META, value: keyVersion },
    { key: WORKSPACE_KEY_HISTORY_META, value: keyHistory },
    { key: ATTACHMENT_KEY_META, value: bundle.attachmentKeyB64 },
  ];
  if (bundle.workspaceId) {
    updates.push({ key: WORKSPACE_ID_META, value: bundle.workspaceId });
  }
  await db.syncMeta.bulkPut(updates);

  return {
    workspaceId: bundle.workspaceId,
    keyVersion,
    key,
    raw,
    attachmentKey,
    attachmentKeyRaw,
    keyHistory,
  };
}

/**
 * Rotates the WorkspaceKey to keyVersion + 1 for future writes (e.g. on device
 * revocation). Keeps attachmentKeyRaw (K_att) unchanged so existing HMAC
 * attachment filenames remain valid, and retains previous keys in keyHistory
 * so active devices can still decrypt older uncompacted files.
 */
export async function rotateWorkspaceKey(
  db: NanoboardXDB,
): Promise<{ previous: StoredWorkspaceKey; next: StoredWorkspaceKey }> {
  const previous = await getStoredWorkspaceKey(db);
  if (!previous) {
    throw new Error("Cannot rotate workspace key: no workspace key exists");
  }
  const nextVersion = previous.keyVersion + 1;
  const newRaw = generateWorkspaceKeyBytes();
  const newRawB64 = bytesToBase64Url(newRaw);
  const newKey = await importWorkspaceKey(newRaw);
  const keyHistory: Record<number, string> = {
    ...previous.keyHistory,
    [previous.keyVersion]: bytesToBase64Url(previous.raw),
    [nextVersion]: newRawB64,
  };

  await db.syncMeta.bulkPut([
    { key: WORKSPACE_KEY_META, value: newRawB64 },
    { key: WORKSPACE_KEY_VERSION_META, value: nextVersion },
    { key: WORKSPACE_KEY_HISTORY_META, value: keyHistory },
  ]);

  const next: StoredWorkspaceKey = {
    workspaceId: previous.workspaceId,
    keyVersion: nextVersion,
    key: newKey,
    raw: newRaw,
    attachmentKey: previous.attachmentKey,
    attachmentKeyRaw: previous.attachmentKeyRaw,
    keyHistory,
  };
  return { previous, next };
}

/**
 * Installs a rotated key received from another active device via a revocation
 * record, preserving our existing keyHistory and attachmentKeyRaw.
 */
export async function installRotatedWorkspaceKey(
  db: NanoboardXDB,
  newRawB64: string,
  newKeyVersion: number,
): Promise<StoredWorkspaceKey> {
  const existing = await getStoredWorkspaceKey(db);
  if (!existing) {
    throw new Error("Cannot apply key rotation without an existing workspace key");
  }
  if (newKeyVersion <= existing.keyVersion) {
    return existing;
  }
  const newRaw = base64UrlToBytes(newRawB64);
  if (newRaw.length !== 32) {
    throw new Error("Invalid rotated workspace key length");
  }
  const newKey = await importWorkspaceKey(newRaw);
  const keyHistory: Record<number, string> = {
    ...existing.keyHistory,
    [existing.keyVersion]: bytesToBase64Url(existing.raw),
    [newKeyVersion]: newRawB64,
  };

  await db.syncMeta.bulkPut([
    { key: WORKSPACE_KEY_META, value: newRawB64 },
    { key: WORKSPACE_KEY_VERSION_META, value: newKeyVersion },
    { key: WORKSPACE_KEY_HISTORY_META, value: keyHistory },
  ]);

  return {
    ...existing,
    keyVersion: newKeyVersion,
    key: newKey,
    raw: newRaw,
    keyHistory,
  };
}

export async function importWorkspaceKeyFromCode(
  db: NanoboardXDB,
  code: string,
  options?: { workspaceId?: string; keyVersion?: number },
): Promise<StoredWorkspaceKey> {
  const raw = parseSyncKeyFromImport(code);
  const key = await importWorkspaceKey(raw);
  const derived = await deriveAttachmentKey(raw);
  const keyVersion = options?.keyVersion ?? 1;
  const workspaceId = options?.workspaceId ?? "";
  const rawB64 = bytesToBase64Url(raw);
  const keyHistory: Record<number, string> = { [keyVersion]: rawB64 };

  const updates: { key: string; value: unknown }[] = [
    { key: WORKSPACE_KEY_META, value: rawB64 },
    { key: WORKSPACE_KEY_VERSION_META, value: keyVersion },
    { key: WORKSPACE_KEY_HISTORY_META, value: keyHistory },
    { key: ATTACHMENT_KEY_META, value: bytesToBase64Url(derived.raw) },
  ];
  if (workspaceId) {
    updates.push({ key: WORKSPACE_ID_META, value: workspaceId });
  }
  await db.syncMeta.bulkPut(updates);

  return {
    workspaceId,
    keyVersion,
    key,
    raw,
    attachmentKey: derived.key,
    attachmentKeyRaw: derived.raw,
    keyHistory,
  };
}

export async function setStoredWorkspaceId(
  db: NanoboardXDB,
  workspaceId: string,
): Promise<void> {
  await db.syncMeta.put({ key: WORKSPACE_ID_META, value: workspaceId });
}

export async function exportWorkspaceKeyCode(
  db: NanoboardXDB,
): Promise<string | null> {
  const stored = await getStoredWorkspaceKey(db);
  if (!stored) return null;
  return formatSyncKeyForExport(stored.raw);
}

export async function clearWorkspaceKey(db: NanoboardXDB): Promise<void> {
  await db.syncMeta.bulkDelete([
    WORKSPACE_KEY_META,
    WORKSPACE_KEY_VERSION_META,
    WORKSPACE_KEY_HISTORY_META,
    WORKSPACE_ID_META,
    ATTACHMENT_KEY_META,
  ]);
}

/**
 * Persistent per-device ECDH P-256 keypair used to receive rotated
 * WorkspaceKeys when another device is revoked.
 */
export async function getOrCreateDeviceCryptoKeyPair(db: NanoboardXDB): Promise<{
  publicKeyB64: string;
  privateKey: CryptoKey;
}> {
  const [pubRow, privRow] = await db.syncMeta.bulkGet([
    DEVICE_CRYPTO_PUB_META,
    DEVICE_CRYPTO_PRIV_JWK_META,
  ]);
  if (
    typeof pubRow?.value === "string" &&
    pubRow.value &&
    privRow?.value &&
    typeof privRow.value === "object"
  ) {
    try {
      const privateKey = await crypto.subtle.importKey(
        "jwk",
        privRow.value as JsonWebKey,
        { name: "ECDH", namedCurve: "P-256" },
        false,
        ["deriveBits"],
      );
      return { publicKeyB64: pubRow.value, privateKey };
    } catch {
      // Regenerate below if corrupted
    }
  }

  const pair = await generateEcdhKeyPair(true);
  const publicKeyB64 = await exportEcdhPublicKey(pair.publicKey);
  const privJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    privJwk,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  );
  await db.syncMeta.bulkPut([
    { key: DEVICE_CRYPTO_PUB_META, value: publicKeyB64 },
    { key: DEVICE_CRYPTO_PRIV_JWK_META, value: privJwk },
  ]);
  return { publicKeyB64, privateKey };
}
