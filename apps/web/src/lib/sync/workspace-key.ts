import { createId } from "@paralleldrive/cuid2";
import type { NanoboardXDB } from "@/lib/db/db";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  deriveAttachmentKey,
  generateWorkspaceKeyBytes,
  importAttachmentHmacKey,
  importWorkspaceKey,
} from "./crypto";

export const SYNC_KEY_PREFIX = "nbx1_";
const WORKSPACE_KEY_META = "workspaceKeyRaw";
const WORKSPACE_KEY_VERSION_META = "workspaceKeyVersion";
const WORKSPACE_ID_META = "workspaceId";
const ATTACHMENT_KEY_META = "attachmentKeyRaw";

export interface StoredWorkspaceKey {
  workspaceId: string;
  keyVersion: number;
  key: CryptoKey;
  raw: Uint8Array<ArrayBuffer>;
  attachmentKey: CryptoKey;
  attachmentKeyRaw: Uint8Array<ArrayBuffer>;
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

export async function getStoredWorkspaceKey(
  db: NanoboardXDB,
): Promise<StoredWorkspaceKey | null> {
  const [rawRow, versionRow, wsIdRow, attRow] = await db.syncMeta.bulkGet([
    WORKSPACE_KEY_META,
    WORKSPACE_KEY_VERSION_META,
    WORKSPACE_ID_META,
    ATTACHMENT_KEY_META,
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
    typeof wsIdRow?.value === "string" && wsIdRow.value
      ? wsIdRow.value
      : "";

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
  };
}

export async function createWorkspaceKey(
  db: NanoboardXDB,
  workspaceId: string = `ws_${createId()}`,
): Promise<StoredWorkspaceKey> {
  const raw = generateWorkspaceKeyBytes();
  const key = await importWorkspaceKey(raw);
  const derived = await deriveAttachmentKey(raw);

  await db.syncMeta.bulkPut([
    { key: WORKSPACE_KEY_META, value: bytesToBase64Url(raw) },
    { key: WORKSPACE_KEY_VERSION_META, value: 1 },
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

  const updates: { key: string; value: unknown }[] = [
    { key: WORKSPACE_KEY_META, value: bytesToBase64Url(raw) },
    { key: WORKSPACE_KEY_VERSION_META, value: keyVersion },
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
    WORKSPACE_ID_META,
    ATTACHMENT_KEY_META,
  ]);
}
