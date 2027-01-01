import type { NanoboardXDB } from "@/lib/db/db";
import {
  base64ToBytes,
  bytesToBase64,
} from "./crypto";
import type { DriveFileMeta, SyncTransport } from "./drive-transport";
import {
  findLatestRecoveryKeyOnDrive,
  restoreWorkspaceKeyWithPassphrase,
  uploadRecoveryKeyToDrive,
} from "./recovery";
import {
  exportWorkspaceKeyBundle,
  getStoredWorkspaceKey,
  installWorkspaceKeyBundle,
  type StoredWorkspaceKey,
  type WorkspaceKeyBundle,
} from "./workspace-key";

/**
 * WhatsApp-style account restore.
 *
 * "simple" mode (default): the workspace key bundle is stored in plain JSON in
 * the app's own Drive folder (NanoboardX/keys/workspace-key.json). Any device
 * signed in to the same Google account can read it and restore everything.
 *
 * "password" mode (optional): the key is only stored wrapped with the user's
 * encryption password (the existing recovery-passphrase envelope), and the
 * plain key file is deleted.
 *
 * The mode is recorded explicitly in NanoboardX/keys/encryption-mode.json.
 */
export type EncryptionMode = "simple" | "password";

export const PLAIN_KEY_FILE_NAME = "workspace-key.json";
export const MODE_FILE_NAME = "encryption-mode.json";
export const ENCRYPTION_MODE_META = "encryptionMode";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface PlainKeyFile {
  format: "nanoboard-x-plain-workspace-key";
  version: 1;
  workspaceId: string;
  keyVersion: number;
  rawKey: string;
  attachmentKey: string;
  keyHistory: Record<number, string>;
  updatedAt: number;
}

interface ModeFile {
  format: "nanoboard-x-encryption-mode";
  version: 1;
  mode: EncryptionMode;
  updatedAt: number;
}

export interface DriveKeyState {
  keysFolderId: string;
  /** Explicit mode flag, or null when the workspace predates the flag. */
  flag: EncryptionMode | null;
  modeFiles: DriveFileMeta[];
  plainKeyFiles: DriveFileMeta[];
  recoveryFiles: DriveFileMeta[];
  /** Effective mode after applying the migration rule for missing flags. */
  mode: EncryptionMode;
}

async function keysFolder(transport: SyncTransport, rootFolderId?: string) {
  const rootId =
    rootFolderId ?? (await transport.findOrCreateFolder("NanoboardX")).id;
  return transport.findOrCreateFolder("keys", rootId);
}

function isRecoveryFile(f: DriveFileMeta): boolean {
  return f.name.startsWith("recovery-") && f.name.endsWith(".nbxkey");
}

export async function readDriveKeyState(
  transport: SyncTransport,
  rootFolderId?: string,
): Promise<DriveKeyState> {
  const folder = await keysFolder(transport, rootFolderId);
  const files = (await transport.listFiles(folder.id)).filter((f) => !f.trashed);
  const modeFiles = files.filter((f) => f.name === MODE_FILE_NAME);
  const plainKeyFiles = files.filter((f) => f.name === PLAIN_KEY_FILE_NAME);
  const recoveryFiles = files.filter(isRecoveryFile);

  let flag: EncryptionMode | null = null;
  let newest = -1;
  for (const file of modeFiles) {
    try {
      const parsed = JSON.parse(
        decoder.decode(await transport.downloadFile(file.id)),
      ) as Partial<ModeFile>;
      if (parsed.mode !== "simple" && parsed.mode !== "password") continue;
      const at = typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0;
      if (at >= newest) {
        newest = at;
        flag = parsed.mode;
      }
    } catch {
      // Ignore unreadable flag files
    }
  }

  // Existing workspaces without the flag: a saved recovery passphrase means the
  // user deliberately protected the key, so keep password mode. Otherwise simple.
  const mode: EncryptionMode =
    flag ?? (recoveryFiles.length > 0 ? "password" : "simple");

  return {
    keysFolderId: folder.id,
    flag,
    modeFiles,
    plainKeyFiles,
    recoveryFiles,
    mode,
  };
}

async function writeJsonFile(
  transport: SyncTransport,
  parentId: string,
  existing: DriveFileMeta[],
  name: string,
  value: unknown,
): Promise<void> {
  const body = encoder.encode(JSON.stringify(value));
  if (existing.length > 0) {
    await transport.updateFile({
      fileId: existing[0].id,
      mimeType: "application/json",
      body,
    });
    for (const dup of existing.slice(1)) {
      await transport.deleteFile(dup.id).catch(() => undefined);
    }
    return;
  }
  const id = await transport.generateFileId();
  await transport.uploadFile({
    id,
    name,
    parentId,
    mimeType: "application/json",
    body,
  });
}

async function writeModeFlag(
  transport: SyncTransport,
  state: DriveKeyState,
  mode: EncryptionMode,
  nowMs: number,
): Promise<void> {
  const file: ModeFile = {
    format: "nanoboard-x-encryption-mode",
    version: 1,
    mode,
    updatedAt: nowMs,
  };
  await writeJsonFile(
    transport,
    state.keysFolderId,
    state.modeFiles,
    MODE_FILE_NAME,
    file,
  );
}

async function uploadPlainKey(
  transport: SyncTransport,
  state: DriveKeyState,
  stored: StoredWorkspaceKey,
  nowMs: number,
): Promise<void> {
  const bundle = exportWorkspaceKeyBundle(stored);
  const file: PlainKeyFile = {
    format: "nanoboard-x-plain-workspace-key",
    version: 1,
    workspaceId: bundle.workspaceId,
    keyVersion: bundle.keyVersion,
    rawKey: bytesToBase64(base64UrlDecode(bundle.workspaceKeyB64)),
    attachmentKey: bytesToBase64(base64UrlDecode(bundle.attachmentKeyB64)),
    keyHistory: Object.fromEntries(
      Object.entries(bundle.keyHistory ?? {}).map(([v, k]) => [
        Number(v),
        bytesToBase64(base64UrlDecode(k)),
      ]),
    ),
    updatedAt: nowMs,
  };
  // keyHistory values are already base64url strings from the bundle; store as-is
  // if decoding fails (defensive).
  await writeJsonFile(
    transport,
    state.keysFolderId,
    state.plainKeyFiles,
    PLAIN_KEY_FILE_NAME,
    file,
  );
}

function base64UrlDecode(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  return base64ToBytes(padded + "=".repeat((4 - (padded.length % 4)) % 4));
}

function toBase64Url(b64: string): string {
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/** Deletes every plain key file and checks that none remain. */
async function deletePlainKeyFiles(
  transport: SyncTransport,
  state: DriveKeyState,
): Promise<void> {
  for (const f of state.plainKeyFiles) {
    await transport.deleteFile(f.id);
  }
  const after = await transport.listFiles(state.keysFolderId);
  if (after.some((f) => f.name === PLAIN_KEY_FILE_NAME && !f.trashed)) {
    throw new Error("The unprotected key file could not be removed from Google Drive.");
  }
}

async function readPlainKeyBundle(
  transport: SyncTransport,
  state: DriveKeyState,
): Promise<WorkspaceKeyBundle | null> {
  let best: PlainKeyFile | null = null;
  for (const f of state.plainKeyFiles) {
    try {
      const parsed = JSON.parse(
        decoder.decode(await transport.downloadFile(f.id)),
      ) as PlainKeyFile;
      if (
        parsed.format !== "nanoboard-x-plain-workspace-key" ||
        typeof parsed.rawKey !== "string" ||
        typeof parsed.attachmentKey !== "string"
      ) {
        continue;
      }
      if (!best || parsed.keyVersion > best.keyVersion) best = parsed;
    } catch {
      // Ignore malformed files
    }
  }
  if (!best) return null;
  const keyHistory: Record<number, string> = {};
  for (const [v, k] of Object.entries(best.keyHistory ?? {})) {
    if (typeof k === "string") keyHistory[Number(v)] = toBase64Url(k);
  }
  return {
    workspaceId: best.workspaceId,
    keyVersion: best.keyVersion,
    workspaceKeyB64: toBase64Url(best.rawKey),
    attachmentKeyB64: toBase64Url(best.attachmentKey),
    keyHistory,
  };
}

async function rememberMode(
  db: NanoboardXDB,
  mode: EncryptionMode,
): Promise<void> {
  await db.syncMeta.put({ key: ENCRYPTION_MODE_META, value: mode });
}

export async function getLocalEncryptionMode(
  db: NanoboardXDB,
): Promise<EncryptionMode> {
  const row = await db.syncMeta.get(ENCRYPTION_MODE_META);
  return row?.value === "password" ? "password" : "simple";
}

/**
 * Runs on a device that holds the workspace key, once per sync cycle.
 * Keeps the Drive key files consistent with the mode, and migrates existing
 * workspaces that have no explicit mode flag yet.
 */
export async function reconcileAccountKeyFiles(
  db: NanoboardXDB,
  transport: SyncTransport,
  rootFolderId: string,
  stored: StoredWorkspaceKey,
  nowMs = Date.now(),
): Promise<EncryptionMode> {
  const state = await readDriveKeyState(transport, rootFolderId);
  if (state.mode === "password") {
    if (state.plainKeyFiles.length > 0) {
      await deletePlainKeyFiles(transport, state);
    }
    if (state.flag !== "password") {
      await writeModeFlag(transport, state, "password", nowMs);
    }
  } else {
    const current = await readPlainKeyBundle(transport, state);
    const bundle = exportWorkspaceKeyBundle(stored);
    const stale =
      !current ||
      current.keyVersion !== bundle.keyVersion ||
      current.workspaceKeyB64 !== bundle.workspaceKeyB64 ||
      state.plainKeyFiles.length > 1;
    if (stale) {
      await uploadPlainKey(transport, state, stored, nowMs);
    }
    if (state.flag !== "simple") {
      await writeModeFlag(transport, state, "simple", nowMs);
    }
  }
  await rememberMode(db, state.mode);
  return state.mode;
}

export type AccountKeyLookup =
  | { kind: "no_workspace" }
  | { kind: "simple"; installed: StoredWorkspaceKey }
  | { kind: "password" }
  | { kind: "unavailable" };

/**
 * For a device with no workspace key: look for the plain key file in Drive.
 * Returns "password" when the workspace is protected with a password.
 */
export async function tryImportAccountKey(
  db: NanoboardXDB,
  transport: SyncTransport,
  rootFolderId: string,
): Promise<AccountKeyLookup> {
  const rootFiles = await transport.listFiles(rootFolderId);
  if (!rootFiles.some((f) => f.name === "workspace.nbx")) {
    return { kind: "no_workspace" };
  }
  const state = await readDriveKeyState(transport, rootFolderId);
  if (state.mode === "password") {
    await rememberMode(db, "password");
    return { kind: "password" };
  }
  const bundle = await readPlainKeyBundle(transport, state);
  if (!bundle) return { kind: "unavailable" };
  const installed = await installWorkspaceKeyBundle(db, bundle);
  await rememberMode(db, "simple");
  return { kind: "simple", installed };
}

/**
 * A device that was removed in simple mode can come back by reading the plain
 * key again (it is still signed in to the same Google account).
 */
export async function tryRejoinAfterRemoval(
  db: NanoboardXDB,
  transport: SyncTransport,
  rootFolderId: string,
): Promise<boolean> {
  const state = await readDriveKeyState(transport, rootFolderId);
  if (state.mode !== "simple") return false;
  const bundle = await readPlainKeyBundle(transport, state);
  if (!bundle) return false;
  await installWorkspaceKeyBundle(db, bundle);
  const myDeviceId = (await db.syncMeta.get("deviceId"))?.value;
  if (typeof myDeviceId === "string") {
    const row = await db.syncDevices.get(myDeviceId);
    if (row) await db.syncDevices.put({ ...row, status: "active" });
  }
  await rememberMode(db, "simple");
  return true;
}

/** Turns on password protection: wraps the key, flags password mode, deletes the plain key. */
export async function enableEncryptionPassword(
  db: NanoboardXDB,
  transport: SyncTransport,
  rootFolderId: string,
  password: string,
  options?: { accountPermissionId?: string | null; nowMs?: number },
): Promise<void> {
  const stored = await getStoredWorkspaceKey(db);
  if (!stored) throw new Error("No workspace key on this device yet.");
  const nowMs = options?.nowMs ?? Date.now();
  const { envelope } = await uploadRecoveryKeyToDrive(
    transport,
    rootFolderId,
    stored,
    password,
    { accountPermissionId: options?.accountPermissionId, nowMs },
  );
  let state = await readDriveKeyState(transport, rootFolderId);
  await writeModeFlag(transport, state, "password", nowMs);
  state = await readDriveKeyState(transport, rootFolderId);
  await deletePlainKeyFiles(transport, state);
  await db.syncMeta.bulkPut([
    { key: "recoveryKeyVersion", value: stored.keyVersion },
    { key: "recoveryKeyConfiguredAt", value: envelope.createdAt },
    { key: "recoveryKeyStale", value: false },
    { key: ENCRYPTION_MODE_META, value: "password" },
  ]);
}

/** Changes the password: re-wraps the same key with the new password. */
export async function changeEncryptionPassword(
  db: NanoboardXDB,
  transport: SyncTransport,
  rootFolderId: string,
  password: string,
  options?: { accountPermissionId?: string | null; nowMs?: number },
): Promise<void> {
  await enableEncryptionPassword(db, transport, rootFolderId, password, options);
}

/** Turns password protection off: uploads the plain key again and removes the wrapped key. */
export async function disableEncryptionPassword(
  db: NanoboardXDB,
  transport: SyncTransport,
  rootFolderId: string,
  nowMs = Date.now(),
): Promise<void> {
  const stored = await getStoredWorkspaceKey(db);
  if (!stored) throw new Error("No workspace key on this device.");
  let state = await readDriveKeyState(transport, rootFolderId);
  await uploadPlainKey(transport, state, stored, nowMs);
  state = await readDriveKeyState(transport, rootFolderId);
  await writeModeFlag(transport, state, "simple", nowMs + 1);
  state = await readDriveKeyState(transport, rootFolderId);
  for (const f of state.recoveryFiles) {
    await transport.deleteFile(f.id);
  }
  await db.syncMeta.bulkPut([
    { key: ENCRYPTION_MODE_META, value: "simple" },
  ]);
  await db.syncMeta.bulkDelete([
    "recoveryKeyVersion",
    "recoveryKeyConfiguredAt",
    "recoveryKeyStale",
  ]);
}

/** New device, password mode: unlock with the encryption password. */
export async function unlockWithEncryptionPassword(
  db: NanoboardXDB,
  transport: SyncTransport,
  rootFolderId: string,
  password: string,
): Promise<StoredWorkspaceKey> {
  const installed = await restoreWorkspaceKeyWithPassphrase(
    db,
    transport,
    rootFolderId,
    password,
  );
  await rememberMode(db, "password");
  return installed;
}

/** Whether a password-protected key exists in Drive (for UI hints). */
export async function hasPasswordProtectedKey(
  transport: SyncTransport,
  rootFolderId: string,
): Promise<boolean> {
  return (await findLatestRecoveryKeyOnDrive(transport, rootFolderId)) !== null;
}
