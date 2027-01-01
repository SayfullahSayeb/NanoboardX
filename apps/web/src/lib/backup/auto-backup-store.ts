import Dexie, { type Table } from "dexie";
import type { BackupDocument } from "@/lib/backup/types";

/**
 * Automatic backups live in their own small IndexedDB database so the main
 * Dexie schema (v10) on existing devices is never touched.
 */
export type AutoBackupKind = "daily" | "before-restore" | "before-replace";

export interface AutoBackupRecord {
  id: string;
  createdAt: number;
  kind: AutoBackupKind;
  /** UTF-8 byte size of the serialized backup document. */
  size: number;
  /** Content fingerprint used to skip unchanged daily backups. */
  fingerprint: string;
  document: BackupDocument;
}

export interface AutoBackupMetaRecord {
  key: string;
  value: unknown;
}

class AutoBackupDB extends Dexie {
  backups!: Table<AutoBackupRecord, string>;
  meta!: Table<AutoBackupMetaRecord, string>;

  constructor(name = "nanoboard-x-auto-backups") {
    super(name);
    this.version(1).stores({
      backups: "&id, createdAt, kind",
      meta: "&key",
    });
  }
}

let instance: AutoBackupDB | null = null;

export function getAutoBackupDb(): AutoBackupDB {
  if (!instance) instance = new AutoBackupDB();
  return instance;
}

export async function getAutoMeta<T>(key: string): Promise<T | undefined> {
  const row = await getAutoBackupDb().meta.get(key);
  return row?.value as T | undefined;
}

export async function setAutoMeta(key: string, value: unknown): Promise<void> {
  await getAutoBackupDb().meta.put({ key, value });
}
