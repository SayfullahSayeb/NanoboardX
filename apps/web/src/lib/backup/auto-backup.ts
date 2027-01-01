import { createBackupDocument } from "@/lib/backup/create";
import { serializeBackupDocument } from "@/lib/backup/serialize";
import {
  extractStorageUsage,
  STORAGE_QUOTA_WARNING_RATIO,
} from "@/lib/backup/storage-status";
import type { BackupDocument } from "@/lib/backup/types";
import type { NanoboardXDB } from "@/lib/db/db";
import { db as defaultDb } from "@/lib/db/db";
export type { AutoBackupKind } from "./auto-backup-store";
import {
  getAutoBackupDb,
  getAutoMeta,
  setAutoMeta,
  type AutoBackupKind,
  type AutoBackupRecord,
} from "./auto-backup-store";

export const AUTO_BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const LOCAL_DAILY_BACKUPS_TO_KEEP = 3;
export const LOCAL_SAFETY_BACKUPS_TO_KEEP = 3;
export const DRIVE_DAILY_BACKUPS_TO_KEEP = 7;
export const DRIVE_BACKUPS_FOLDER_NAME = "backups";
const DRIVE_BACKUP_PREFIX = "backup-";
const CHECK_EVERY_MS = 60 * 60 * 1000;
const ENABLED_KEY = "autoBackupEnabled";
const LAST_CHECK_KEY = "lastAutoBackupAt";
const LAST_WARNING_KEY = "lastAutoBackupWarning";

export type AutoBackupSkipReason =
  | "disabled"
  | "not-due"
  | "unchanged"
  | "storage-low";

export interface AutoBackupResult {
  created: AutoBackupRecord | null;
  skipped?: AutoBackupSkipReason;
  uploadedToDrive: boolean;
}

export interface DriveBackupSummary {
  fileId: string;
  name: string;
  createdAt: number;
  size: number;
}

export async function isAutoBackupEnabled(): Promise<boolean> {
  return (await getAutoMeta<boolean>(ENABLED_KEY)) !== false;
}

export async function setAutoBackupEnabled(enabled: boolean): Promise<void> {
  await setAutoMeta(ENABLED_KEY, enabled);
}

export async function getLastAutoBackupWarning(): Promise<string | null> {
  const v = await getAutoMeta<string>(LAST_WARNING_KEY);
  return typeof v === "string" ? v : null;
}

/** Stable fingerprint of backup tables (ignores exportedAt/appVersion). */
export function fingerprintBackupDocument(document: BackupDocument): string {
  const text = JSON.stringify(document.tables);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
  }
  return `${h1.toString(16)}-${h2.toString(16)}-${text.length}`;
}

async function isStorageLow(estimatedBytes: number): Promise<boolean> {
  try {
    if (typeof navigator === "undefined" || !navigator.storage?.estimate) {
      return false;
    }
    const usage = extractStorageUsage(await navigator.storage.estimate());
    if (usage.quota === null || usage.bytes === null) return false;
    if (usage.bytes / usage.quota >= STORAGE_QUOTA_WARNING_RATIO) return true;
    return usage.quota - usage.bytes < estimatedBytes * 2;
  } catch {
    return false;
  }
}

async function pruneLocalBackups(): Promise<void> {
  const store = getAutoBackupDb();
  const all = await store.backups.orderBy("createdAt").reverse().toArray();
  const daily = all.filter((b) => b.kind === "daily");
  const safety = all.filter((b) => b.kind !== "daily");
  const remove = [
    ...daily.slice(LOCAL_DAILY_BACKUPS_TO_KEEP),
    ...safety.slice(LOCAL_SAFETY_BACKUPS_TO_KEEP),
  ];
  if (remove.length > 0) {
    await store.backups.bulkDelete(remove.map((b) => b.id));
  }
}

async function saveLocalBackup(
  document: BackupDocument,
  kind: AutoBackupKind,
  fingerprint: string,
  nowMs: number,
): Promise<AutoBackupRecord> {
  const record: AutoBackupRecord = {
    id: `ab_${crypto.randomUUID()}`,
    createdAt: nowMs,
    kind,
    size: new TextEncoder().encode(serializeBackupDocument(document)).length,
    fingerprint,
    document,
  };
  await getAutoBackupDb().backups.put(record);
  await pruneLocalBackups();
  return record;
}

/**
 * Takes a safety backup right before a destructive action (restore, replace
 * this device's data while joining, recovery-passphrase join). Never throws:
 * a failed safety backup must not block the action the user asked for, but
 * the caller gets null so it can warn.
 */
export async function takeSafetyBackup(
  kind: Exclude<AutoBackupKind, "daily">,
  database: NanoboardXDB = defaultDb,
  nowMs = Date.now(),
): Promise<AutoBackupRecord | null> {
  try {
    const document = await createBackupDocument(database);
    const record = await saveLocalBackup(
      document,
      kind,
      fingerprintBackupDocument(document),
      nowMs,
    );
    notifyBackupsChanged();
    return record;
  } catch {
    return null;
  }
}

interface DriveBackupAccess {
  transport: import("@/lib/sync/drive-transport").SyncTransport;
  workspaceKey: import("@/lib/sync/workspace-key").StoredWorkspaceKey;
  folderId: string;
}

async function getDriveBackupAccess(): Promise<DriveBackupAccess | null> {
  try {
    if (
      typeof localStorage !== "undefined" &&
      localStorage.getItem("nbx.sync.enabled") !== "1"
    ) {
      return null;
    }
    const { getStoredWorkspaceKey } = await import("@/lib/sync/workspace-key");
    const workspaceKey = await getStoredWorkspaceKey(defaultDb);
    if (!workspaceKey) return null;
    const { getSyncTransport } = await import("@/lib/sync/runtime");
    const transport = getSyncTransport();
    const root = await transport.findOrCreateFolder("NanoboardX");
    const folder = await transport.findOrCreateFolder(
      DRIVE_BACKUPS_FOLDER_NAME,
      root.id,
    );
    return { transport, workspaceKey, folderId: folder.id };
  } catch {
    return null;
  }
}

interface DriveBackupPayload {
  kind: "nanoboard-x-auto-backup";
  createdAt: number;
  backupKind: AutoBackupKind;
  fingerprint: string;
  document: BackupDocument;
}

async function listDriveBackupFiles(access: DriveBackupAccess) {
  const files = await access.transport.listFiles(access.folderId);
  return files
    .filter(
      (f) =>
        f.name.startsWith(DRIVE_BACKUP_PREFIX) && f.name.endsWith(".nbx"),
    )
    .map((f) => {
      const createdAt = Number(f.name.slice(DRIVE_BACKUP_PREFIX.length).split("-")[0]);
      return { file: f, createdAt: Number.isFinite(createdAt) ? createdAt : 0 };
    })
    .sort((a, b) => b.createdAt - a.createdAt);
}

async function uploadBackupToDrive(
  record: AutoBackupRecord,
): Promise<boolean> {
  const access = await getDriveBackupAccess();
  if (!access) return false;
  try {
    const { encryptNbxJson } = await import("@/lib/sync/crypto");
    const payload: DriveBackupPayload = {
      kind: "nanoboard-x-auto-backup",
      createdAt: record.createdAt,
      backupKind: record.kind,
      fingerprint: record.fingerprint,
      document: record.document,
    };
    const body = await encryptNbxJson(
      "nanoboard-x-auto-backup",
      access.workspaceKey.keyVersion,
      payload,
      access.workspaceKey.key,
    );
    const id = await access.transport.generateFileId();
    await access.transport.uploadFile({
      id,
      name: `${DRIVE_BACKUP_PREFIX}${record.createdAt}-${record.id}.nbx`,
      parentId: access.folderId,
      mimeType: "application/octet-stream",
      body,
    });
    const listed = await listDriveBackupFiles(access);
    for (const old of listed.slice(DRIVE_DAILY_BACKUPS_TO_KEEP)) {
      await access.transport.deleteFile(old.file.id).catch(() => undefined);
    }
    return true;
  } catch {
    return false;
  }
}

export async function listDriveBackups(): Promise<DriveBackupSummary[]> {
  const access = await getDriveBackupAccess();
  if (!access) return [];
  try {
    const listed = await listDriveBackupFiles(access);
    return listed.map((b) => ({
      fileId: b.file.id,
      name: b.file.name,
      createdAt: b.createdAt,
      size: Number(b.file.size ?? 0) || 0,
    }));
  } catch {
    return [];
  }
}

export async function downloadDriveBackup(
  fileId: string,
): Promise<BackupDocument> {
  const access = await getDriveBackupAccess();
  if (!access) throw new Error("Google Drive backups are not available.");
  const { decryptNbxJson, peekNbxEnvelopeKeyVersion } = await import(
    "@/lib/sync/crypto"
  );
  const { getWorkspaceKeyForVersion } = await import("@/lib/sync/workspace-key");
  const bytes = await access.transport.downloadFile(fileId);
  const kv = peekNbxEnvelopeKeyVersion(bytes) ?? access.workspaceKey.keyVersion;
  const key = await getWorkspaceKeyForVersion(access.workspaceKey, kv);
  if (!key) throw new Error("This backup was encrypted with a key this device does not have.");
  const { payload } = await decryptNbxJson<DriveBackupPayload>(
    bytes,
    "nanoboard-x-auto-backup",
    key,
  );
  return payload.document;
}

export async function listLocalBackups(): Promise<
  Omit<AutoBackupRecord, "document">[]
> {
  const all = await getAutoBackupDb().backups
    .orderBy("createdAt")
    .reverse()
    .toArray();
  return all.map((row) => ({
    id: row.id,
    createdAt: row.createdAt,
    kind: row.kind,
    size: row.size,
    fingerprint: row.fingerprint,
  }));
}

export async function readLocalBackup(id: string): Promise<BackupDocument> {
  const row = await getAutoBackupDb().backups.get(id);
  if (!row) throw new Error("Backup not found.");
  return row.document;
}

/**
 * Daily automatic backup. Skips when disabled, when the last daily backup is
 * less than 24h old (unless forced), when nothing changed, or when storage is
 * low.
 */
export async function runDailyBackupIfDue(
  options: { force?: boolean; nowMs?: number; database?: NanoboardXDB } = {},
): Promise<AutoBackupResult> {
  const nowMs = options.nowMs ?? Date.now();
  const database = options.database ?? defaultDb;
  if (!(await isAutoBackupEnabled())) {
    return { created: null, skipped: "disabled", uploadedToDrive: false };
  }
  const last = await getAutoMeta<number>(LAST_CHECK_KEY);
  if (
    !options.force &&
    typeof last === "number" &&
    nowMs - last < AUTO_BACKUP_INTERVAL_MS
  ) {
    return { created: null, skipped: "not-due", uploadedToDrive: false };
  }

  const document = await createBackupDocument(database);
  const fingerprint = fingerprintBackupDocument(document);
  const latestDaily = (
    await getAutoBackupDb()
      .backups.orderBy("createdAt")
      .reverse()
      .filter((b) => b.kind === "daily")
      .toArray()
  )[0];

  await setAutoMeta(LAST_CHECK_KEY, nowMs);

  if (latestDaily && latestDaily.fingerprint === fingerprint) {
    // Nothing changed: keep the existing backups, just remember the check.
    const uploaded = await ensureLatestDailyOnDrive(latestDaily);
    notifyBackupsChanged();
    return { created: null, skipped: "unchanged", uploadedToDrive: uploaded };
  }

  const estimated = serializeBackupDocument(document).length;
  if (await isStorageLow(estimated)) {
    await setAutoMeta(LAST_WARNING_KEY, "storage-low");
    notifyBackupsChanged();
    return { created: null, skipped: "storage-low", uploadedToDrive: false };
  }
  await setAutoMeta(LAST_WARNING_KEY, null);

  const record = await saveLocalBackup(document, "daily", fingerprint, nowMs);
  const uploadedToDrive = await uploadBackupToDrive(record);
  notifyBackupsChanged();
  return { created: record, uploadedToDrive };
}

async function ensureLatestDailyOnDrive(
  latestDaily: AutoBackupRecord,
): Promise<boolean> {
  const uploadedId = await getAutoMeta<string>("lastDriveUploadBackupId");
  if (uploadedId === latestDaily.id) return false;
  const ok = await uploadBackupToDrive(latestDaily);
  if (ok) await setAutoMeta("lastDriveUploadBackupId", latestDaily.id);
  return ok;
}

export async function getLastBackupAt(): Promise<number | null> {
  const latest = await getAutoBackupDb()
    .backups.orderBy("createdAt")
    .reverse()
    .first();
  return latest?.createdAt ?? null;
}

export const AUTO_BACKUPS_CHANGED_EVENT = "nbx:auto-backups-changed";

function notifyBackupsChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(AUTO_BACKUPS_CHANGED_EVENT));
  }
}

let started = false;

/** Starts the background daily-backup scheduler (idle + visibility). */
export function startAutoBackupScheduler(): void {
  if (started || typeof window === "undefined") return;
  started = true;
  const run = () => {
    void runDailyBackupIfDue()
      .then(async (res) => {
        if (res.created) {
          const uploadedId = await getAutoMeta<string>("lastDriveUploadBackupId");
          if (res.uploadedToDrive && uploadedId !== res.created.id) {
            await setAutoMeta("lastDriveUploadBackupId", res.created.id);
          }
        }
      })
      .catch(() => undefined);
  };
  const idle = (
    window as unknown as {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void;
    }
  ).requestIdleCallback;
  if (idle) idle(run, { timeout: 10_000 });
  else window.setTimeout(run, 3_000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") run();
  });
  window.setInterval(run, CHECK_EVERY_MS);
}
