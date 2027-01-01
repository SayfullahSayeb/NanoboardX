import { createId } from "@paralleldrive/cuid2";
import { runWithSyncOrigin, type NanoboardXDB } from "@/lib/db/db";
import {
  SYNCED_TABLES,
  type PageAsset,
  type SyncTombstoneRecord,
  type SyncedTableName,
} from "@/lib/db/schema";
import {
  decryptNbxJson,
  encryptNbxJson,
  peekNbxEnvelopeKeyVersion,
} from "./crypto";
import type { DriveFileMeta, SyncTransport } from "./drive-transport";
import {
  getWorkspaceKeyForVersion,
  type StoredWorkspaceKey,
} from "./workspace-key";

export const TOMBSTONE_RETENTION_MS = 180 * 24 * 60 * 60 * 1000; // 180 days per design Section 6
export const DEFAULT_COMPACTION_FILE_THRESHOLD = 50;
export const DEFAULT_COMPACTION_BYTE_THRESHOLD = 2 * 1024 * 1024; // 2 MB

export interface SnapshotAttachmentEntry {
  attachmentId: string;
  size: number;
  mimeType: string;
}

export interface SnapshotPayload {
  snapshotId: string;
  workspaceId: string;
  createdAt: number;
  createdByDeviceId: string;
  recoveryEpoch: number;
  /** Highest applied batch seq per device included in this snapshot. */
  coverageVector: Record<string, number>;
  tables: Record<SyncedTableName, Record<string, unknown>[]>;
  tombstones: SyncTombstoneRecord[];
  attachmentIndex: SnapshotAttachmentEntry[];
}

export interface DiscoveredSnapshot {
  file: DriveFileMeta;
  payload: SnapshotPayload;
}

function sanitizeRowForSnapshot(
  table: SyncedTableName,
  row: Record<string, unknown>,
  attachmentIndex: Map<string, SnapshotAttachmentEntry>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (table === "pageAssets" && k === "blob") {
      out.blobOmitted = true;
      continue;
    }
    if (table === "whiteboards") {
      if (k === "appState") continue;
      if (k === "files" && v && typeof v === "object") {
        const meta: Record<string, unknown> = {};
        for (const [fileId, file] of Object.entries(
          v as Record<string, Record<string, unknown>>,
        )) {
          const attId =
            typeof file?.attachmentId === "string" ? file.attachmentId : undefined;
          if (attId) {
            attachmentIndex.set(attId, {
              attachmentId: attId,
              size: 0,
              mimeType:
                typeof file.mimeType === "string"
                  ? file.mimeType
                  : "application/octet-stream",
            });
          }
          meta[fileId] = {
            id: file?.id ?? fileId,
            mimeType: file?.mimeType,
            created: file?.created,
            lastRetrieved: file?.lastRetrieved,
            attachmentId: attId,
            dataOmitted: true,
          };
        }
        out.files = meta;
        continue;
      }
    }
    out[k] = v;
  }
  if (table === "pageAssets" && typeof out.attachmentId === "string") {
    attachmentIndex.set(out.attachmentId, {
      attachmentId: out.attachmentId,
      size: typeof out.size === "number" ? out.size : 0,
      mimeType:
        typeof out.mimeType === "string"
          ? out.mimeType
          : "application/octet-stream",
    });
  }
  return out;
}

export async function createAndUploadSnapshot(
  db: NanoboardXDB,
  transport: SyncTransport,
  snapshotsFolderId: string,
  storedKey: StoredWorkspaceKey,
  options: {
    deviceId: string;
    nowMs?: number;
    recoveryEpoch?: number;
    retentionMs?: number;
  },
): Promise<DiscoveredSnapshot> {
  const now = options.nowMs ?? Date.now();
  const retentionMs = options.retentionMs ?? TOMBSTONE_RETENTION_MS;
  const snapshotId = `snap_${createId()}`;

  const cursors = await db.syncRemoteCursors.toArray();
  const coverageVector: Record<string, number> = {};
  for (const c of cursors) {
    if (c.lastSeq > 0) {
      coverageVector[c.deviceId] = c.lastSeq;
    }
  }

  const epochRow = await db.syncMeta.get("recoveryEpoch");
  const currentEpoch =
    typeof epochRow?.value === "number" ? epochRow.value : 0;
  const recoveryEpoch = options.recoveryEpoch ?? currentEpoch;

  const attachmentMap = new Map<string, SnapshotAttachmentEntry>();
  const tables = {} as Record<SyncedTableName, Record<string, unknown>[]>;
  for (const tableName of SYNCED_TABLES) {
    const rows = (await db.table(tableName).toArray()) as Record<
      string,
      unknown
    >[];
    tables[tableName] = rows.map((row) =>
      sanitizeRowForSnapshot(tableName, row, attachmentMap),
    );
  }

  // Keep tombstones for at least 180 days after deletion
  const allTombstones = await db.syncTombstones.toArray();
  const retainedTombstones = allTombstones.filter(
    (t) => now - t.deletedAt < retentionMs,
  );

  const payload: SnapshotPayload = {
    snapshotId,
    workspaceId: storedKey.workspaceId,
    createdAt: now,
    createdByDeviceId: options.deviceId,
    recoveryEpoch,
    coverageVector,
    tables,
    tombstones: retainedTombstones,
    attachmentIndex: Array.from(attachmentMap.values()),
  };

  const encrypted = await encryptNbxJson(
    "nanoboard-x-snapshot",
    storedKey.keyVersion,
    payload,
    storedKey.key,
  );
  const driveId = await transport.generateFileId();
  const file = await transport.uploadFile({
    id: driveId,
    name: `${snapshotId}.nbx`,
    parentId: snapshotsFolderId,
    mimeType: "application/octet-stream",
    body: encrypted,
  });

  await db.syncMeta.bulkPut([
    { key: "lastAckedSnapshotId", value: snapshotId },
    { key: "lastAckedSnapshotAt", value: now },
    { key: "recoveryEpoch", value: recoveryEpoch },
  ]);

  return { file, payload };
}

export async function listDriveSnapshots(
  transport: SyncTransport,
  snapshotsFolderId: string,
  storedKey: StoredWorkspaceKey,
): Promise<DiscoveredSnapshot[]> {
  const files = await transport.listFiles(snapshotsFolderId);
  const snapshots: DiscoveredSnapshot[] = [];
  for (const file of files) {
    if (!file.name.endsWith(".nbx")) continue;
    try {
      const bytes = await transport.downloadFile(file.id);
      const kv = peekNbxEnvelopeKeyVersion(bytes) ?? storedKey.keyVersion;
      const key = await getWorkspaceKeyForVersion(storedKey, kv);
      if (!key) continue;
      const { payload } = await decryptNbxJson<SnapshotPayload>(
        bytes,
        "nanoboard-x-snapshot",
        key,
      );
      if (payload && typeof payload.snapshotId === "string") {
        snapshots.push({ file, payload });
      }
    } catch {
      // Ignore unreadable or corrupted snapshot files
    }
  }
  snapshots.sort(
    (a, b) =>
      b.payload.recoveryEpoch - a.payload.recoveryEpoch ||
      b.payload.createdAt - a.payload.createdAt,
  );
  return snapshots;
}

/**
 * Loads a snapshot into IndexedDB as the synced baseline while keeping
 * this device's unsent syncOutbox completely intact (critical for long-offline
 * returning devices so no local pending edit is ever discarded).
 */
export async function applySnapshotPreservingOutbox(
  db: NanoboardXDB,
  snapshot: SnapshotPayload,
  nowMs = Date.now(),
): Promise<void> {
  // Preserve any local pageAsset blobs so we don't have to re-download unchanged assets
  // and so pending outbox pageAssets don't lose their local binary bytes.
  const existingAssets = await db.pageAssets.toArray();
  const existingBlobById = new Map<string, Blob>();
  for (const asset of existingAssets) {
    if (asset.blob && asset.blob.size > 0) {
      existingBlobById.set(asset.id, asset.blob);
    }
  }
  // Preserve existing whiteboard dataURLs by (boardId, fileId)
  const existingBoards = await db.whiteboards.toArray();
  const existingWbDataUrl = new Map<string, string>();
  for (const b of existingBoards) {
    const files = b.files as Record<string, { dataURL?: string }> | undefined;
    if (!files) continue;
    for (const [fid, f] of Object.entries(files)) {
      if (f?.dataURL) existingWbDataUrl.set(`${b.id}:${fid}`, f.dataURL);
    }
  }

  const syncedTables = SYNCED_TABLES.map((name) => db.table(name));
  await runWithSyncOrigin(db, "remote", () =>
    db.transaction(
      "rw",
      [...syncedTables, db.syncTombstones, db.syncRemoteCursors, db.syncMeta],
      async () => {

      for (const tableName of SYNCED_TABLES) {
        const table = db.table(tableName);
        await table.clear();
        const rows = snapshot.tables[tableName] ?? [];
        if (rows.length === 0) continue;

        const restoredRows = rows.map((rawRow) => {
          const row = { ...rawRow };
          if (tableName === "pageAssets") {
            delete row.blobOmitted;
            const existingBlob = existingBlobById.get(String(row.id));
            row.blob =
              existingBlob ??
              new Blob([], {
                type:
                  typeof row.mimeType === "string"
                    ? row.mimeType
                    : "application/octet-stream",
              });
          } else if (tableName === "whiteboards" && row.files && typeof row.files === "object") {
            const boardId = String(row.id);
            const nextFiles: Record<string, unknown> = {};
            for (const [fid, f] of Object.entries(
              row.files as Record<string, Record<string, unknown>>,
            )) {
              const cachedUrl = existingWbDataUrl.get(`${boardId}:${fid}`);
              if (cachedUrl) {
                const merged: Record<string, unknown> = { ...f, dataURL: cachedUrl };
                delete merged.dataOmitted;
                nextFiles[fid] = merged;
              } else {
                nextFiles[fid] = f;
              }
            }
            row.files = nextFiles;
          }
          return row as unknown as PageAsset;
        });

        await table.bulkPut(restoredRows);
      }

      await db.syncTombstones.clear();
      if (snapshot.tombstones.length > 0) {
        await db.syncTombstones.bulkPut(snapshot.tombstones);
      }

      // Advance remote cursors to at least the snapshot's coverageVector
      for (const [devId, seq] of Object.entries(snapshot.coverageVector)) {
        const prev = await db.syncRemoteCursors.get(devId);
        const nextSeq = Math.max(prev?.lastSeq ?? 0, seq);
        await db.syncRemoteCursors.put({
          deviceId: devId,
          lastSeq: nextSeq,
          seenSeqs: (prev?.seenSeqs ?? []).filter((s) => s > nextSeq),
          updatedAt: nowMs,
        });
      }

      await db.syncMeta.bulkPut([
        { key: "lastAckedSnapshotId", value: snapshot.snapshotId },
        { key: "lastAckedSnapshotAt", value: snapshot.createdAt },
        { key: "recoveryEpoch", value: snapshot.recoveryEpoch },
        { key: "isDemoUntouched", value: false },
      ]);
      },
    ),
  );
}

export interface DeviceSnapshotAckInfo {
  deviceId: string;
  status: "active" | "revoked";
  lastSeenAt: number;
  lastAckedSnapshotId?: string;
  lastAckedSnapshotAt?: number;
}

/**
 * Evaluates which change files are safe to prune per design Section 6:
 * A change file (deviceId, seq) may be deleted ONLY when:
 * (a) a valid snapshot covering (deviceId, seq) has existed for >= retentionMs (180 days), AND
 * (b) every non-revoked device seen within the last retentionMs (180 days) has acknowledged
 *     that snapshot (or a newer one covering it) in its own devices/<id>.nbx.
 */
export function selectSafePrunableChangeFiles(input: {
  changeFiles: Array<{ fileId: string; deviceId: string; seq: number }>;
  snapshots: SnapshotPayload[];
  devices: DeviceSnapshotAckInfo[];
  nowMs: number;
  retentionMs?: number;
}): {
  prunableFileIds: string[];
  allActiveDevicesAckedLatestSnapshot: boolean;
} {
  const retentionMs = input.retentionMs ?? TOMBSTONE_RETENTION_MS;
  if (input.snapshots.length === 0) {
    return { prunableFileIds: [], allActiveDevicesAckedLatestSnapshot: false };
  }

  const activeRecentDevices = input.devices.filter(
    (d) => d.status === "active" && input.nowMs - d.lastSeenAt <= retentionMs,
  );

  const sortedSnapshots = [...input.snapshots].sort(
    (a, b) => b.createdAt - a.createdAt,
  );
  const newestSnapshot = sortedSnapshots[0];
  const allActiveDevicesAckedLatestSnapshot =
    activeRecentDevices.length > 0 &&
    activeRecentDevices.every(
      (d) =>
        d.lastAckedSnapshotId === newestSnapshot.snapshotId ||
        (typeof d.lastAckedSnapshotAt === "number" &&
          d.lastAckedSnapshotAt >= newestSnapshot.createdAt),
    );

  // Eligible snapshots: aged >= retentionMs AND acknowledged by every active recent device
  const eligibleSnapshots = sortedSnapshots.filter((snap) => {
    if (input.nowMs - snap.createdAt < retentionMs) return false;
    if (activeRecentDevices.length === 0) return false;
    return activeRecentDevices.every(
      (d) =>
        d.lastAckedSnapshotId === snap.snapshotId ||
        (typeof d.lastAckedSnapshotAt === "number" &&
          d.lastAckedSnapshotAt >= snap.createdAt),
    );
  });

  if (eligibleSnapshots.length === 0) {
    return { prunableFileIds: [], allActiveDevicesAckedLatestSnapshot };
  }

  const prunableFileIds: string[] = [];
  for (const cf of input.changeFiles) {
    const covered = eligibleSnapshots.some(
      (snap) => (snap.coverageVector[cf.deviceId] ?? 0) >= cf.seq,
    );
    if (covered) {
      prunableFileIds.push(cf.fileId);
    }
  }

  return { prunableFileIds, allActiveDevicesAckedLatestSnapshot };
}
