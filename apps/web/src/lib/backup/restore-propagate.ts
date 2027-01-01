import { dataUrlToBlob } from "@/lib/data-url";
import { assertValidBackupDocument } from "@/lib/backup/validate";
import type { BackupDocument } from "@/lib/backup/types";
import type { NanoboardXDB } from "@/lib/db/db";
import { stripSyncMetadata, SYNCED_TABLES, type PageAsset } from "@/lib/db/schema";
import { clearWhiteboardCache } from "@/lib/db/whiteboards";
import { clearAllProjectStorage } from "@/lib/storage/project-storage";
import { takeSafetyBackup } from "./auto-backup";

export const RESTORE_OP_PREFIX = "nbxrestore:";
export const RESTORE_AUTHORITATIVE_HLC_KEY = "restoreAuthoritativeHlc";
const AUTHORITATIVE_BASE_REV = Number.MAX_SAFE_INTEGER;

function primaryKeyOf(table: string, row: Record<string, unknown>): string {
  if (table === "taskLabels") return JSON.stringify([row.taskId, row.labelId]);
  if (table === "pageContents") return String(row.pageId);
  return String(row.id);
}

function stableStringify(value: unknown): string {
  if (value instanceof Blob) return `blob:${value.size}:${value.type}`;
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

function comparable(row: Record<string, unknown>): string {
  const clean = stripSyncMetadata({ ...row }) as Record<string, unknown>;
  delete clean._syncedContentJson;
  // Local-only whiteboard view state is not synced.
  delete clean.appState;
  return stableStringify(clean);
}

async function blobsEqual(a: Blob | undefined, b: Blob | undefined): Promise<boolean> {
  if (!a || !b) return a === b;
  if (a.size !== b.size) return false;
  const [x, y] = await Promise.all([a.arrayBuffer(), b.arrayBuffer()]);
  const xa = new Uint8Array(x);
  const ya = new Uint8Array(y);
  for (let i = 0; i < xa.length; i++) if (xa[i] !== ya[i]) return false;
  return true;
}

export interface PropagatingRestoreResult {
  written: number;
  deleted: number;
  unchanged: number;
}

/**
 * Restores a backup so that the restored state becomes the new truth on this
 * device AND on every synced device:
 * - Saves a safety backup of the current data first.
 * - Drops this device's unsent outbox ops (they describe the state being replaced).
 * - Writes rows from the backup as normal LOCAL changes (outbox puts/patches).
 * - Deletes rows that are not in the backup as normal LOCAL deletes (tombstones).
 * - Marks those outbox ops as authoritative restores so other devices apply
 *   them without conflict copies and ignore older ops that arrive later.
 */
export async function restoreBackupAsLocalChanges(
  db: NanoboardXDB,
  document: BackupDocument,
  options: { skipSafetyBackup?: boolean } = {},
): Promise<PropagatingRestoreResult> {
  assertValidBackupDocument(document);
  if (!options.skipSafetyBackup) {
    await takeSafetyBackup("before-restore", db);
  }

  const restoredAssets: PageAsset[] = document.tables.pageAssets.map((asset) => {
    const { dataUrl, ...rest } = asset;
    return { ...rest, blob: dataUrlToBlob(dataUrl, asset.mimeType) } as PageAsset;
  });

  const beforeIds = new Set(
    (await db.syncOutbox.toArray()).map((r) => r.id).filter((id) => id !== undefined),
  );
  // Unsent local ops describe the state we are replacing; drop them so they
  // can't be pushed after the restore and undo it.
  await db.syncOutbox
    .where("status")
    .anyOf(["pending", "uploading"])
    .delete();
  beforeIds.clear();
  for (const r of await db.syncOutbox.toArray()) {
    if (r.id !== undefined) beforeIds.add(r.id);
  }

  const result: PropagatingRestoreResult = { written: 0, deleted: 0, unchanged: 0 };

  for (const tableName of SYNCED_TABLES) {
    const table = db.table(tableName);
    const backupRows = (
      tableName === "pageAssets" ? restoredAssets : document.tables[tableName]
    ) as unknown as Record<string, unknown>[];
    const currentRows = (await table.toArray()) as Record<string, unknown>[];
    const currentByKey = new Map(
      currentRows.map((row) => [primaryKeyOf(tableName, row), row]),
    );
    const backupKeys = new Set<string>();

    for (const backupRow of backupRows) {
      const clean = stripSyncMetadata({ ...backupRow }) as Record<string, unknown>;
      delete clean._syncedContentJson;
      const key = primaryKeyOf(tableName, clean);
      backupKeys.add(key);
      const current = currentByKey.get(key);
      if (current) {
        let same = comparable(current) === comparable(clean);
        if (same && tableName === "pageAssets") {
          same = await blobsEqual(
            current.blob as Blob | undefined,
            clean.blob as Blob | undefined,
          );
        }
        if (same) {
          result.unchanged += 1;
          continue;
        }
        if (tableName === "whiteboards" && current.appState !== undefined) {
          clean.appState = current.appState;
        }
      }
      await table.put(clean);
      result.written += 1;
    }

    for (const [key, current] of currentByKey) {
      if (backupKeys.has(key)) continue;
      if (tableName === "taskLabels") {
        await db.taskLabels.delete([current.taskId as string, current.labelId as string]);
      } else if (tableName === "pageContents") {
        await table.delete(current.pageId as string);
      } else {
        await table.delete(current.id as string);
      }
      result.deleted += 1;
    }
  }

  // whiteboardPreviews are local-only thumbnails; replace them directly.
  await db.whiteboardPreviews.clear();
  if (document.tables.whiteboardPreviews.length > 0) {
    await db.whiteboardPreviews.bulkPut(document.tables.whiteboardPreviews);
  }

  // Mark restore ops authoritative and remember the restore HLC.
  let maxHlc: string | null = null;
  const newOps = (await db.syncOutbox.toArray()).filter(
    (r) => r.id !== undefined && !beforeIds.has(r.id),
  );
  for (const op of newOps) {
    const opId = op.opId.startsWith(RESTORE_OP_PREFIX)
      ? op.opId
      : `${RESTORE_OP_PREFIX}${op.opId}`;
    await db.syncOutbox.update(op.id!, {
      opId,
      baseRev: AUTHORITATIVE_BASE_REV,
    });
    if (!maxHlc || op.hlc > maxHlc) maxHlc = op.hlc;
  }
  if (maxHlc) {
    const prev = await db.syncMeta.get(RESTORE_AUTHORITATIVE_HLC_KEY);
    if (typeof prev?.value !== "string" || prev.value < maxHlc) {
      await db.syncMeta.put({ key: RESTORE_AUTHORITATIVE_HLC_KEY, value: maxHlc });
    }
  }
  await db.syncMeta.put({ key: "isDemoUntouched", value: false });

  clearWhiteboardCache(db);
  clearAllProjectStorage();
  return result;
}
