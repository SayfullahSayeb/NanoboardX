import { createId } from "@paralleldrive/cuid2";
import { generateDeviceId, runWithSyncOrigin, type NanoboardXDB } from "@/lib/db/db";
import {
  SYNCED_TABLES,
  type SyncedTableName,
  type SyncOutboxEntry,
  type SyncRemoteCursorRecord,
} from "@/lib/db/schema";
import {
  blobToUint8Array,
  dataUrlToBytes,
  garbageCollectAttachments,
  hydrateMissingAttachments,
  uploadAttachmentBytes,
} from "./attachments";
import {
  decryptNbxJson,
  encryptNbxJson,
  peekNbxEnvelopeKeyVersion,
} from "./crypto";
import {
  processRemoteRevocations,
  revokeDeviceAndRotateKey,
  type ActiveDeviceKeyTarget,
} from "./revocations";
import {
  applySnapshotPreservingOutbox,
  createAndUploadSnapshot,
  DEFAULT_COMPACTION_BYTE_THRESHOLD,
  DEFAULT_COMPACTION_FILE_THRESHOLD,
  listDriveSnapshots,
  selectSafePrunableChangeFiles,
  TOMBSTONE_RETENTION_MS,
  type DeviceSnapshotAckInfo,
  type DiscoveredSnapshot,
} from "./snapshots";
import {
  DriveApiError,
  FOLDER_MIME_TYPE,
  WORKSPACE_FOLDER_NAME,
  type DriveAccountInfo,
  type DriveFileMeta,
  type SyncTransport,
} from "./drive-transport";
import {
  formatHlc,
  HlcClockDriftError,
  receiveHlc,
  tickHlc,
  type HlcState,
} from "./hlc";
import { applyRemoteOp, type SyncBatchOp } from "./merge";

function withRemoteOrigin<T>(
  db: NanoboardXDB,
  tables: string[],
  fn: () => Promise<T>,
): Promise<T> {
  return runWithSyncOrigin(db, "remote", () =>
    db.transaction("rw", tables as unknown as Parameters<NanoboardXDB["transaction"]>[1], fn),
  );
}

function encodeEntityId(table: SyncedTableName, key: unknown): string {
  if (table === "taskLabels" || Array.isArray(key)) {
    return JSON.stringify(key);
  }
  return String(key);
}

function extractPrimaryKey(
  table: SyncedTableName,
  row: Record<string, unknown>,
): unknown {
  if (table === "taskLabels") return [row.taskId, row.labelId];
  if (table === "pageContents") return row.pageId;
  return row.id;
}

async function getOrInitDeviceId(db: NanoboardXDB): Promise<string> {
  return db.transaction("rw", db.syncMeta, async () => {
    const existing = await db.syncMeta.get("deviceId");
    if (typeof existing?.value === "string") return existing.value;
    const deviceId = generateDeviceId();
    await db.syncMeta.put({ key: "deviceId", value: deviceId });
    return deviceId;
  });
}

async function getIsDemoUntouched(db: NanoboardXDB): Promise<boolean> {
  const row = await db.syncMeta.get("isDemoUntouched");
  return row?.value === true;
}
import {
  createWorkspaceKey,
  getOrCreateDeviceCryptoKeyPair,
  getStoredWorkspaceKey,
  getWorkspaceKeyForVersion,
  setStoredWorkspaceId,
  type StoredWorkspaceKey,
} from "./workspace-key";

const MAX_BATCH_OPS = 100;
const MAX_BATCH_BYTES = 512 * 1024;
const FULL_RECONCILE_EVERY_N_SYNCS = 20;

export type SyncEngineErrorCode =
  | "needs_key"
  | "needs_password"
  | "wrong_key"
  | "account_mismatch"
  | "needs_join_choice"
  | "workspace_mismatch"
  | "device_revoked";

export class SyncEngineError extends Error {
  readonly code: SyncEngineErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: SyncEngineErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "SyncEngineError";
    this.code = code;
    this.details = details;
  }
}

export interface WorkspaceMetadataPayload {
  workspaceId: string;
  createdByDeviceId: string;
  accountPermissionId: string | null;
  keyVersion: number;
  createdAt: string;
}

export interface DeviceRecordPayload {
  deviceId: string;
  name: string;
  browser: string;
  status: "active" | "revoked";
  lastSeenAt: string;
  ackVector: Record<string, number>;
  lastSnapshotId: string | null;
  lastSnapshotAt?: number | null;
  devicePubKey?: string;
  keyVersion?: number;
}

export interface ChangeBatchPayload {
  workspaceId: string;
  deviceId: string;
  seq: number;
  createdAt: string;
  ops: SyncBatchOp[];
}

export interface SyncCycleOptions {
  joinMode?: "merge" | "replace";
  forceFullList?: boolean;
  nowMs?: number;
  skipCompaction?: boolean;
  /** Lightweight single-request check via Drive changes.list when already bootstrapped. */
  fastPoll?: boolean;
}

export interface SyncCycleResult {
  workspaceId: string;
  deviceId: string;
  pulledFiles: number;
  appliedOps: number;
  skippedDuplicateOps: number;
  pushedBatches: number;
  pushedOps: number;
  conflictsCreated: number;
  hydratedAttachments: number;
  loadedSnapshotId?: string | null;
  createdSnapshotId?: string | null;
  prunedChangeFiles: number;
  gcAttachments: number;
}

export interface CachedFolders {
  rootId: string;
  devicesId: string;
  changesId: string;
  myChangesId: string;
  snapshotsId: string;
  attachmentsId: string;
  revocationsId: string;
  keysId: string;
  pairingId: string;
}

interface DiscoveredChangeFile {
  fileId: string;
  deviceId: string;
  seq: number;
  name: string;
}

const ALL_TX_TABLES = [
  ...SYNCED_TABLES,
  "whiteboardPreviews",
  "syncMeta",
  "syncDevices",
  "syncOutbox",
  "syncUploads",
  "syncRemoteCursors",
  "syncAppliedOps",
  "syncTombstones",
  "syncConflicts",
] as const;

function padSeq(seq: number): string {
  return String(seq).padStart(6, "0");
}

function parseChangeFilenameSeq(name: string): number | null {
  const match = /^(\d+)\.nbx$/.exec(name);
  if (!match) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function sanitizeRowForBootstrap(
  table: SyncedTableName,
  row: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (k === "_hlc" || k === "_rev" || k === "_fieldHlc") continue;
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
          meta[fileId] = {
            id: file?.id ?? fileId,
            mimeType: file?.mimeType,
            created: file?.created,
            lastRetrieved: file?.lastRetrieved,
            dataOmitted: true,
          };
        }
        out.files = meta;
        continue;
      }
    }
    out[k] = v;
  }
  return out;
}

function isSeqAlreadyApplied(
  cursor: SyncRemoteCursorRecord | undefined,
  seq: number,
): boolean {
  if (!cursor) return false;
  if (seq <= cursor.lastSeq) return true;
  return Array.isArray(cursor.seenSeqs) && cursor.seenSeqs.includes(seq);
}

function advanceCursor(
  prev: SyncRemoteCursorRecord | undefined,
  deviceId: string,
  seq: number,
  nowMs: number,
): SyncRemoteCursorRecord {
  let lastSeq = prev?.lastSeq ?? 0;
  const seen = new Set<number>(prev?.seenSeqs ?? []);
  if (seq > lastSeq) {
    seen.add(seq);
  }
  while (seen.has(lastSeq + 1)) {
    seen.delete(lastSeq + 1);
    lastSeq += 1;
  }
  return {
    deviceId,
    lastSeq,
    seenSeqs: Array.from(seen).sort((a, b) => a - b),
    updatedAt: nowMs,
  };
}

function detectBrowserLabel(): string {
  if (typeof navigator === "undefined" || !navigator.userAgent) {
    return "Unknown";
  }
  const ua = navigator.userAgent;
  if (ua.includes("Firefox")) return "Firefox";
  if (ua.includes("Edg/")) return "Edge";
  if (ua.includes("Chrome")) return "Chrome";
  if (ua.includes("Safari")) return "Safari";
  return "Browser";
}

export interface SyncEngineOptions {
  deviceName?: string;
  compactionFileThreshold?: number;
  compactionByteThreshold?: number;
  retentionMs?: number;
  resumableThresholdBytes?: number;
  resumableChunkSizeBytes?: number;
}

export class SyncEngine {
  private readonly db: NanoboardXDB;
  private readonly transport: SyncTransport;
  private readonly defaultDeviceName: string;
  private readonly compactionFileThreshold: number;
  private readonly compactionByteThreshold: number;
  private readonly retentionMs: number;
  private readonly resumableThresholdBytes?: number;
  private readonly resumableChunkSizeBytes?: number;
  private syncCount = 0;
  private cachedFolders: CachedFolders | null = null;
  private cachedWorkspaceKey: StoredWorkspaceKey | null = null;
  private cachedRevokedDeviceIds = new Set<string>();
  private deviceFolderMap = new Map<string, string>(); // folderId -> deviceId

  constructor(
    db: NanoboardXDB,
    transport: SyncTransport,
    options?: SyncEngineOptions,
  ) {
    this.db = db;
    this.transport = transport;
    this.defaultDeviceName = options?.deviceName ?? detectBrowserLabel();
    this.compactionFileThreshold =
      options?.compactionFileThreshold ?? DEFAULT_COMPACTION_FILE_THRESHOLD;
    this.compactionByteThreshold =
      options?.compactionByteThreshold ?? DEFAULT_COMPACTION_BYTE_THRESHOLD;
    this.retentionMs = options?.retentionMs ?? TOMBSTONE_RETENTION_MS;
    this.resumableThresholdBytes = options?.resumableThresholdBytes;
    this.resumableChunkSizeBytes = options?.resumableChunkSizeBytes;
  }

  private async getEffectiveDeviceName(): Promise<string> {
    const row = await this.db.syncMeta.get("deviceName");
    if (typeof row?.value === "string" && row.value.trim()) {
      return row.value.trim();
    }
    return this.defaultDeviceName;
  }

  async renameThisDevice(name: string): Promise<string> {
    const trimmed = name.trim() || this.defaultDeviceName;
    await this.db.syncMeta.put({ key: "deviceName", value: trimmed });
    const myDeviceId = await getOrInitDeviceId(this.db);
    const existing = await this.db.syncDevices.get(myDeviceId);
    await this.db.syncDevices.put({
      deviceId: myDeviceId,
      name: trimmed,
      status: existing?.status ?? "active",
      lastSeenAt: Date.now(),
      ackVector: existing?.ackVector,
    });
    return trimmed;
  }

  async getFolders(): Promise<CachedFolders> {
    const myDeviceId = await getOrInitDeviceId(this.db);
    return this.ensureFolders(myDeviceId);
  }

  private async ensureFolders(deviceId: string): Promise<CachedFolders> {
    if (this.cachedFolders) {
      return this.cachedFolders;
    }

    const root = await this.transport.findOrCreateFolder(WORKSPACE_FOLDER_NAME);
    const [devices, changes, snapshots, attachments, revocations, keys, pairing] =
      await Promise.all([
        this.transport.findOrCreateFolder("devices", root.id),
        this.transport.findOrCreateFolder("changes", root.id),
        this.transport.findOrCreateFolder("snapshots", root.id),
        this.transport.findOrCreateFolder("attachments", root.id),
        this.transport.findOrCreateFolder("revocations", root.id),
        this.transport.findOrCreateFolder("keys", root.id),
        this.transport.findOrCreateFolder("pairing", root.id),
      ]);
    const myChanges = await this.transport.findOrCreateFolder(
      deviceId,
      changes.id,
    );

    this.deviceFolderMap.set(myChanges.id, deviceId);
    this.cachedFolders = {
      rootId: root.id,
      devicesId: devices.id,
      changesId: changes.id,
      myChangesId: myChanges.id,
      snapshotsId: snapshots.id,
      attachmentsId: attachments.id,
      revocationsId: revocations.id,
      keysId: keys.id,
      pairingId: pairing.id,
    };
    return this.cachedFolders;
  }

  private async hasAnyLocalSyncedData(): Promise<boolean> {
    for (const tableName of SYNCED_TABLES) {
      const count = await this.db.table(tableName).count();
      if (count > 0) return true;
    }
    return false;
  }

  private async clearLocalSyncedStateForCleanJoin(): Promise<void> {
    await withRemoteOrigin(
      this.db,
      [
        ...SYNCED_TABLES,
        "whiteboardPreviews",
        "syncOutbox",
        "syncTombstones",
        "syncConflicts",
        "syncMeta",
      ],
      async () => {
        for (const tableName of SYNCED_TABLES) {
          await this.db.table(tableName).clear();
        }
        await this.db.whiteboardPreviews.clear();
        await this.db.syncOutbox.clear();
        await this.db.syncTombstones.clear();
        await this.db.syncConflicts.clear();
        await this.db.syncMeta.put({ key: "isDemoUntouched", value: false });
      },
    );
  }

  /**
   * Enqueues "put" ops for any pre-existing live local rows that are not yet
   * represented in syncOutbox (e.g. rows created before Phase 2/3 or merged on join).
   */
  private async bootstrapExistingLocalRows(
    deviceId: string,
    nowMs: number,
  ): Promise<void> {
    const alreadyDone = await this.db.syncMeta.get("initialBootstrapDone");
    if (alreadyDone?.value === true) return;

    await this.db.transaction(
      "rw",
      [...SYNCED_TABLES, "syncMeta", "syncOutbox"],
      async () => {
        const pendingRows = await this.db.syncOutbox
          .where("status")
          .anyOf(["pending", "uploading"])
          .toArray();
        const covered = new Set(
          pendingRows.map((r) => `${r.table}:${r.entityId}`),
        );

        const hlcMeta = await this.db.syncMeta.get("hlcState");
        let hlcState = (hlcMeta?.value as HlcState | undefined) ?? null;
        const seqMeta = await this.db.syncMeta.get("localSeq");
        let localSeq =
          typeof seqMeta?.value === "number" ? seqMeta.value : 0;

        const opsToAdd: SyncOutboxEntry[] = [];
        for (const tableName of SYNCED_TABLES) {
          const rows = (await this.db.table(tableName).toArray()) as Record<
            string,
            unknown
          >[];
          if (rows.length === 0) continue;
          localSeq += 1;
          let opIndex = 0;
          for (const row of rows) {
            const pk = extractPrimaryKey(tableName, row);
            const entityId = encodeEntityId(tableName, pk);
            if (covered.has(`${tableName}:${entityId}`)) continue;

            let hlc: string;
            if (typeof row._hlc === "string" && row._hlc) {
              hlc = row._hlc;
            } else {
              hlcState = tickHlc(hlcState, deviceId, nowMs);
              hlc = formatHlc(hlcState);
            }
            opsToAdd.push({
              opId: createId(),
              deviceId,
              seq: localSeq,
              opIndex: opIndex++,
              hlc,
              schemaVersion: 10,
              table: tableName,
              entityId,
              opType: "put",
              baseRev: 0,
              fields: sanitizeRowForBootstrap(tableName, row),
              status: "pending",
              createdAt: nowMs,
            });
          }
        }

        if (opsToAdd.length > 0) {
          await this.db.syncOutbox.bulkAdd(opsToAdd);
        }
        const metaUpdates: { key: string; value: unknown }[] = [
          { key: "initialBootstrapDone", value: true },
          { key: "localSeq", value: localSeq },
        ];
        if (hlcState) {
          metaUpdates.push({ key: "hlcState", value: hlcState });
        }
        await this.db.syncMeta.bulkPut(metaUpdates);
      },
    );
  }

  private async ensureWorkspace(
    deviceId: string,
    folders: CachedFolders,
    account: DriveAccountInfo,
    options?: SyncCycleOptions,
  ): Promise<{ workspaceKey: StoredWorkspaceKey; workspaceMeta: WorkspaceMetadataPayload }> {
    const rootFiles = await this.transport.listFiles(folders.rootId);
    const workspaceFiles = rootFiles.filter(
      (f) => f.name === "workspace.nbx" && f.mimeType !== FOLDER_MIME_TYPE,
    );

    const nowMs = options?.nowMs ?? Date.now();

    if (workspaceFiles.length === 0) {
      // First device creating a new workspace on Drive
      let wsKey = await getStoredWorkspaceKey(this.db);
      if (!wsKey) {
        wsKey = await createWorkspaceKey(this.db);
      } else if (!wsKey.workspaceId) {
        const wsId = `ws_${createId()}`;
        await setStoredWorkspaceId(this.db, wsId);
        wsKey = { ...wsKey, workspaceId: wsId };
      }

      const workspaceMeta: WorkspaceMetadataPayload = {
        workspaceId: wsKey.workspaceId,
        createdByDeviceId: deviceId,
        accountPermissionId: account.permissionId,
        keyVersion: wsKey.keyVersion,
        createdAt: new Date(nowMs).toISOString(),
      };

      const uploadKey = "workspace:metadata";
      const uploadRec = await this.db.syncUploads.get(uploadKey);
      let fileId = uploadRec?.driveFileId;
      if (!fileId) {
        fileId = await this.transport.generateFileId();
        await this.db.syncUploads.put({
          uploadKey,
          driveFileId: fileId,
          status: "uploading",
          createdAt: nowMs,
          updatedAt: nowMs,
        });
      }

      const encrypted = await encryptNbxJson(
        "nanoboard-x-workspace",
        wsKey.keyVersion,
        workspaceMeta,
        wsKey.key,
      );
      await this.transport.uploadFile({
        id: fileId,
        name: "workspace.nbx",
        parentId: folders.rootId,
        mimeType: "application/octet-stream",
        body: encrypted,
      });

      await this.db.syncUploads.put({
        uploadKey,
        driveFileId: fileId,
        status: "done",
        createdAt: uploadRec?.createdAt ?? nowMs,
        updatedAt: nowMs,
      });
      await this.db.syncMeta.put({
        key: "workspaceJoined",
        value: wsKey.workspaceId,
      });

      // Ensure any pre-existing local rows (e.g. from before sync was enabled) are queued
      await this.bootstrapExistingLocalRows(deviceId, nowMs);

      return { workspaceKey: wsKey, workspaceMeta };
    }

    // Existing workspace on Drive
    let wsKey = await getStoredWorkspaceKey(this.db);
    if (!wsKey) {
      // WhatsApp-style restore: read the key stored in the account's Drive
      // when the workspace is not protected with an encryption password.
      const { tryImportAccountKey } = await import("./account-key");
      const lookup = await tryImportAccountKey(
        this.db,
        this.transport,
        folders.rootId,
      );
      if (lookup.kind === "simple") {
        wsKey = lookup.installed;
      } else if (lookup.kind === "password") {
        throw new SyncEngineError(
          "needs_password",
          "This workspace is protected with a password. Enter it to load your data.",
        );
      } else {
        throw new SyncEngineError(
          "needs_key",
          "An encrypted NanoboardX workspace already exists in Google Drive. Import your sync key to join it.",
        );
      }
    }

    // Handle initial workspace race deterministically: pick the first (oldest) workspace.nbx
    // that decrypts with our key.
    let decryptedMeta: WorkspaceMetadataPayload | null = null;
    for (const file of workspaceFiles) {
      try {
        const bytes = await this.transport.downloadFile(file.id);
        const kv = peekNbxEnvelopeKeyVersion(bytes) ?? wsKey.keyVersion;
        const decryptKey = await getWorkspaceKeyForVersion(wsKey, kv);
        if (!decryptKey) continue;
        const { payload } = await decryptNbxJson<WorkspaceMetadataPayload>(
          bytes,
          "nanoboard-x-workspace",
          decryptKey,
        );
        decryptedMeta = payload;
        break;
      } catch {
        // Try next workspace file if multiple exist
      }
    }

    if (!decryptedMeta) {
      throw new SyncEngineError(
        "wrong_key",
        "The stored sync key could not decrypt workspace.nbx. Check that you imported the correct sync key.",
      );
    }

    // Account matching check via Drive about.get permissionId (Section 2 & Review Point 5)
    if (
      decryptedMeta.accountPermissionId &&
      account.permissionId &&
      decryptedMeta.accountPermissionId !== account.permissionId
    ) {
      throw new SyncEngineError(
        "account_mismatch",
        "Connected Google account does not match the account that owns this synced workspace.",
        {
          expectedPermissionId: decryptedMeta.accountPermissionId,
          actualPermissionId: account.permissionId,
          email: account.emailAddress,
        },
      );
    }

    if (wsKey.workspaceId !== decryptedMeta.workspaceId) {
      await setStoredWorkspaceId(this.db, decryptedMeta.workspaceId);
      wsKey.workspaceId = decryptedMeta.workspaceId;
    }

    // Initial join handling (demo-untouched vs existing user data)
    const joinedRow = await this.db.syncMeta.get("workspaceJoined");
    if (joinedRow?.value !== decryptedMeta.workspaceId) {
      const demoUntouched = await getIsDemoUntouched(this.db);
      if (demoUntouched) {
        // Never merge demo seed data into a real workspace
        await this.clearLocalSyncedStateForCleanJoin();
        await this.db.syncMeta.bulkPut([
          { key: "workspaceJoined", value: decryptedMeta.workspaceId },
          { key: "initialBootstrapDone", value: true },
        ]);
      } else {
        const hasLocalData = await this.hasAnyLocalSyncedData();
        if (!hasLocalData) {
          await this.db.syncMeta.bulkPut([
            { key: "workspaceJoined", value: decryptedMeta.workspaceId },
            { key: "initialBootstrapDone", value: true },
          ]);
        } else if (options?.joinMode === "replace") {
          // Keep a safety copy of this device's data before replacing it.
          const { takeSafetyBackup } = await import("@/lib/backup/auto-backup");
          await takeSafetyBackup("before-replace", this.db);
          await this.clearLocalSyncedStateForCleanJoin();
          await this.db.syncMeta.bulkPut([
            { key: "workspaceJoined", value: decryptedMeta.workspaceId },
            { key: "initialBootstrapDone", value: true },
          ]);
        } else if (options?.joinMode === "merge") {
          await this.bootstrapExistingLocalRows(deviceId, nowMs);
          await this.db.syncMeta.put({
            key: "workspaceJoined",
            value: decryptedMeta.workspaceId,
          });
        } else {
          throw new SyncEngineError(
            "needs_join_choice",
            "This device already has local data. Choose whether to merge it with Google Drive or replace it with the remote workspace.",
          );
        }
      }
    }

    return { workspaceKey: wsKey, workspaceMeta: decryptedMeta };
  }

  private async refreshDeviceFolderMap(changesFolderId: string): Promise<void> {
    const entries = await this.transport.listFiles(changesFolderId);
    for (const entry of entries) {
      if (entry.mimeType === FOLDER_MIME_TYPE) {
        this.deviceFolderMap.set(entry.id, entry.name);
      }
    }
  }

  private async discoverAllChangeFilesViaList(
    changesFolderId: string,
  ): Promise<DiscoveredChangeFile[]> {
    await this.refreshDeviceFolderMap(changesFolderId);
    const discovered: DiscoveredChangeFile[] = [];
    for (const [folderId, devId] of this.deviceFolderMap.entries()) {
      const files = await this.transport.listFiles(folderId);
      for (const f of files) {
        if (f.mimeType === FOLDER_MIME_TYPE || f.trashed) continue;
        const seq = parseChangeFilenameSeq(f.name);
        if (seq === null) continue;
        discovered.push({
          fileId: f.id,
          deviceId: devId,
          seq,
          name: f.name,
        });
      }
    }
    return discovered;
  }

  private async discoverRemoteChangeFiles(
    folders: CachedFolders,
    forceFullList: boolean,
  ): Promise<{ files: DiscoveredChangeFile[]; nextPageToken: string }> {
    const savedTokenRow = await this.db.syncMeta.get("driveChangesPageToken");
    const savedToken =
      typeof savedTokenRow?.value === "string" && savedTokenRow.value
        ? savedTokenRow.value
        : null;

    const needsFullScan =
      forceFullList ||
      !savedToken ||
      (this.syncCount > 0 && this.syncCount % FULL_RECONCILE_EVERY_N_SYNCS === 0);

    if (needsFullScan) {
      const startToken = await this.transport.getStartPageToken();
      const files = await this.discoverAllChangeFilesViaList(folders.changesId);
      return { files, nextPageToken: startToken };
    }

    // Incremental discovery via changes.list(pageToken)
    try {
      const discovered: DiscoveredChangeFile[] = [];
      let token: string | undefined = savedToken;
      let newStartToken: string | undefined;
      let sawUnknownParent = false;

      const candidateFiles: DriveFileMeta[] = [];

      while (token) {
        const page = await this.transport.listChanges(token);
        for (const change of page.changes) {
          if (change.removed || !change.file || change.file.trashed) continue;
          const file = change.file;
          if (
            file.mimeType === FOLDER_MIME_TYPE &&
            file.parents?.includes(folders.changesId)
          ) {
            this.deviceFolderMap.set(file.id, file.name);
            continue;
          }
          if (file.mimeType !== FOLDER_MIME_TYPE && file.name.endsWith(".nbx")) {
            candidateFiles.push(file);
          }
        }
        if (page.nextPageToken) {
          token = page.nextPageToken;
        } else {
          newStartToken = page.newStartPageToken ?? token;
          token = undefined;
        }
      }

      for (const file of candidateFiles) {
        const parentId = file.parents?.[0];
        if (!parentId) continue;
        if (!this.deviceFolderMap.has(parentId)) {
          sawUnknownParent = true;
          break;
        }
      }

      if (sawUnknownParent) {
        await this.refreshDeviceFolderMap(folders.changesId);
      }

      for (const file of candidateFiles) {
        const parentId = file.parents?.[0];
        if (!parentId) continue;
        const devId = this.deviceFolderMap.get(parentId);
        if (!devId) continue;
        const seq = parseChangeFilenameSeq(file.name);
        if (seq === null) continue;
        discovered.push({
          fileId: file.id,
          deviceId: devId,
          seq,
          name: file.name,
        });
      }

      return {
        files: discovered,
        nextPageToken: newStartToken ?? savedToken,
      };
    } catch (err) {
      // Expired or invalid pageToken -> fall back to full files.list reconciliation
      if (
        err instanceof DriveApiError &&
        (err.status === 400 || err.status === 410)
      ) {
        const startToken = await this.transport.getStartPageToken();
        const files = await this.discoverAllChangeFilesViaList(
          folders.changesId,
        );
        return { files, nextPageToken: startToken };
      }
      throw err;
    }
  }

  private async pullRemoteChanges(
    myDeviceId: string,
    workspaceKey: StoredWorkspaceKey,
    folders: CachedFolders,
    forceFullList: boolean,
    nowMs: number,
    revokedDeviceIds: Set<string>,
  ): Promise<{
    pulledFiles: number;
    appliedOps: number;
    skippedDuplicateOps: number;
    conflictsCreated: number;
  }> {
    const { files, nextPageToken } = await this.discoverRemoteChangeFiles(
      folders,
      forceFullList,
    );

    const cursors = await this.db.syncRemoteCursors.toArray();
    const cursorMap = new Map<string, SyncRemoteCursorRecord>(
      cursors.map((c) => [c.deviceId, c]),
    );

    // Filter out already-applied (deviceId, seq) and deduplicate discovered list
    const unseenMap = new Map<string, DiscoveredChangeFile>();
    for (const f of files) {
      if (revokedDeviceIds.has(f.deviceId)) continue;
      if (f.deviceId === myDeviceId) {
        // Own device's already-uploaded files are skipped unless returning after wipe
        // (checked via cursor; local pushes advance own cursor too)
        if (isSeqAlreadyApplied(cursorMap.get(f.deviceId), f.seq)) continue;
      } else {
        if (isSeqAlreadyApplied(cursorMap.get(f.deviceId), f.seq)) continue;
      }
      const key = `${f.deviceId}:${f.seq}`;
      if (!unseenMap.has(key)) {
        unseenMap.set(key, f);
      }
    }

    // Sort deterministically by (deviceId, seq) ascending
    const unseen = Array.from(unseenMap.values()).sort((a, b) => {
      if (a.deviceId !== b.deviceId) {
        return a.deviceId < b.deviceId ? -1 : 1;
      }
      return a.seq - b.seq;
    });

    let pulledFiles = 0;
    let appliedOps = 0;
    let skippedDuplicateOps = 0;
    let conflictsCreated = 0;

    for (const file of unseen) {
      const bytes = await this.transport.downloadFile(file.fileId);
      const kv = peekNbxEnvelopeKeyVersion(bytes) ?? workspaceKey.keyVersion;
      const decryptKey = await getWorkspaceKeyForVersion(workspaceKey, kv);
      if (!decryptKey) {
        throw new SyncEngineError(
          "wrong_key",
          `Missing workspace key version ${kv} to decrypt ${file.name}.`,
        );
      }
      const { payload } = await decryptNbxJson<ChangeBatchPayload>(
        bytes,
        "nanoboard-x-sync-batch",
        decryptKey,
      );
      if (revokedDeviceIds.has(payload.deviceId)) {
        continue;
      }

      if (payload.workspaceId !== workspaceKey.workspaceId) {
        throw new SyncEngineError(
          "workspace_mismatch",
          `Change file ${file.name} belongs to a different workspace.`,
        );
      }

      await withRemoteOrigin(this.db, [...ALL_TX_TABLES], async () => {
        const hlcMeta = await this.db.syncMeta.get("hlcState");
        let hlcState = (hlcMeta?.value as HlcState | undefined) ?? null;

        for (const op of payload.ops) {
          const already = await this.db.syncAppliedOps.get(op.opId);
          if (already) {
            skippedDuplicateOps += 1;
            continue;
          }

          // Advance local HLC (gracefully tolerate large clock skew / long-offline device)
          try {
            hlcState = receiveHlc(hlcState, op.hlc, myDeviceId, nowMs);
          } catch (err) {
            if (err instanceof HlcClockDriftError) {
              hlcState = tickHlc(hlcState, myDeviceId, nowMs);
            } else {
              throw err;
            }
          }

          const res = await applyRemoteOp(this.db, op);
          conflictsCreated += res.conflictsCreated;
          appliedOps += 1;

          await this.db.syncAppliedOps.put({
            opId: op.opId,
            deviceId: op.deviceId,
            appliedAt: nowMs,
          });
        }

        const updatedCursor = advanceCursor(
          cursorMap.get(payload.deviceId),
          payload.deviceId,
          payload.seq,
          nowMs,
        );
        cursorMap.set(payload.deviceId, updatedCursor);
        await this.db.syncRemoteCursors.put(updatedCursor);

        if (hlcState) {
          await this.db.syncMeta.put({ key: "hlcState", value: hlcState });
        }
      });

      pulledFiles += 1;
    }

    await this.db.syncMeta.put({
      key: "driveChangesPageToken",
      value: nextPageToken,
    });

    return { pulledFiles, appliedOps, skippedDuplicateOps, conflictsCreated };
  }

  private buildUploadBatches(entries: SyncOutboxEntry[]): SyncOutboxEntry[][] {
    const batches: SyncOutboxEntry[][] = [];
    let current: SyncOutboxEntry[] = [];
    let currentBytes = 0;
    let currentDriveId: string | undefined;

    for (const entry of entries) {
      const entryBytes = JSON.stringify(entry).length;
      const entryDriveId =
        entry.status === "uploading" ? entry.driveFileId : undefined;

      const mustSplitForResume =
        current.length > 0 && currentDriveId !== entryDriveId;
      const exceedsLimits =
        current.length > 0 &&
        (current.length >= MAX_BATCH_OPS ||
          currentBytes + entryBytes > MAX_BATCH_BYTES);

      if (mustSplitForResume || exceedsLimits) {
        batches.push(current);
        current = [];
        currentBytes = 0;
      }

      if (current.length === 0) {
        currentDriveId = entryDriveId;
      }
      current.push(entry);
      currentBytes += entryBytes;
    }

    if (current.length > 0) {
      batches.push(current);
    }
    return batches;
  }

  private async pushLocalOutbox(
    myDeviceId: string,
    workspaceKey: StoredWorkspaceKey,
    folders: CachedFolders,
    nowMs: number,
  ): Promise<{ pushedBatches: number; pushedOps: number }> {
    const pending = await this.db.syncOutbox
      .where("status")
      .anyOf(["pending", "uploading"])
      .sortBy("id");

    if (pending.length === 0) {
      return { pushedBatches: 0, pushedOps: 0 };
    }

    const batches = this.buildUploadBatches(pending);
    let pushedBatches = 0;
    let pushedOps = 0;

    for (const batch of batches) {
      const seqRow = await this.db.syncMeta.get("uploadBatchSeq");
      const lastSeq = typeof seqRow?.value === "number" ? seqRow.value : 0;

      // Resume an interrupted upload with its exact same pre-generated fileId & seq
      const resumingDriveFileId =
        batch[0]?.status === "uploading" ? batch[0].driveFileId : undefined;

      let batchSeq: number;
      let driveFileId: string;
      let uploadKey: string;

      if (resumingDriveFileId) {
        const existingUpload = await this.db.syncUploads
          .where("driveFileId")
          .equals(resumingDriveFileId)
          .first();
        const parsedSeq = existingUpload
          ? Number.parseInt(existingUpload.uploadKey.split(":").pop() ?? "", 10)
          : Number.NaN;
        batchSeq =
          Number.isInteger(parsedSeq) && parsedSeq > 0
            ? parsedSeq
            : lastSeq + 1;
        driveFileId = resumingDriveFileId;
        uploadKey = `batch:${myDeviceId}:${batchSeq}`;
      } else {
        batchSeq = lastSeq + 1;
        uploadKey = `batch:${myDeviceId}:${batchSeq}`;
        const existingUpload = await this.db.syncUploads.get(uploadKey);
        if (existingUpload?.driveFileId) {
          driveFileId = existingUpload.driveFileId;
        } else {
          driveFileId = await this.transport.generateFileId();
        }

        // Persist pre-generated Drive file ID BEFORE first upload attempt
        await this.db.transaction(
          "rw",
          [this.db.syncUploads, this.db.syncOutbox],
          async () => {
            await this.db.syncUploads.put({
              uploadKey,
              driveFileId,
              status: "uploading",
              createdAt: nowMs,
              updatedAt: nowMs,
            });
            for (const row of batch) {
              if (row.id !== undefined) {
                await this.db.syncOutbox.update(row.id, {
                  status: "uploading",
                  driveFileId,
                });
              }
            }
          },
        );
      }

      const preparedOps: SyncBatchOp[] = [];
      for (const row of batch) {
        const fields = row.fields ? { ...row.fields } : undefined;
        if (
          row.table === "pageAssets" &&
          (row.opType === "put" || row.opType === "patch") &&
          fields
        ) {
          const assetRow = await this.db.pageAssets.get(row.entityId);
          if (assetRow?.blob && assetRow.blob.size > 0) {
            const bytes = await blobToUint8Array(assetRow.blob);
            const { hmacId } = await uploadAttachmentBytes(
              this.db,
              this.transport,
              folders.attachmentsId,
              workspaceKey,
              bytes,
              assetRow.mimeType || "application/octet-stream",
              {
                resumableThresholdBytes: this.resumableThresholdBytes,
                chunkSizeBytes: this.resumableChunkSizeBytes,
                nowMs,
              },
            );
            fields.attachmentId = hmacId;
            await withRemoteOrigin(this.db, ["pageAssets"], async () => {
              await this.db.pageAssets.update(
                row.entityId,
                { attachmentId: hmacId } as never,
              );
            });
          }
        } else if (
          row.table === "whiteboards" &&
          (row.opType === "put" || row.opType === "patch") &&
          fields?.files &&
          typeof fields.files === "object"
        ) {
          const boardRow = await this.db.whiteboards.get(row.entityId);
          const localFiles = boardRow?.files as
            | Record<string, { dataURL?: string; mimeType?: string; attachmentId?: string }>
            | undefined;
          if (localFiles) {
            const outFiles = {
              ...(fields.files as Record<string, Record<string, unknown>>),
            };
            let updatedLocalBoard = false;
            const nextLocalFiles: Record<string, unknown> = { ...localFiles };
            for (const [fid, fMeta] of Object.entries(outFiles)) {
              const localFile = localFiles[fid];
              if (localFile?.dataURL) {
                const decoded = dataUrlToBytes(localFile.dataURL);
                if (decoded) {
                  const { hmacId } = await uploadAttachmentBytes(
                    this.db,
                    this.transport,
                    folders.attachmentsId,
                    workspaceKey,
                    decoded.bytes,
                    localFile.mimeType || decoded.mimeType,
                    {
                      resumableThresholdBytes: this.resumableThresholdBytes,
                      chunkSizeBytes: this.resumableChunkSizeBytes,
                      nowMs,
                    },
                  );
                  outFiles[fid] = { ...fMeta, attachmentId: hmacId };
                  if (localFile.attachmentId !== hmacId) {
                    nextLocalFiles[fid] = { ...localFile, attachmentId: hmacId };
                    updatedLocalBoard = true;
                  }
                }
              }
            }
            fields.files = outFiles;
            if (updatedLocalBoard && boardRow) {
              await withRemoteOrigin(this.db, ["whiteboards"], async () => {
                await this.db.whiteboards.update(row.entityId, {
                  files: nextLocalFiles as typeof boardRow.files,
                });
              });
            }
          }
        }
        preparedOps.push({
          opId: row.opId,
          deviceId: row.deviceId,
          seq: batchSeq,
          opIndex: row.opIndex,
          hlc: row.hlc,
          schemaVersion: row.schemaVersion,
          table: row.table,
          entityId: row.entityId,
          opType: row.opType,
          baseRev: row.baseRev,
          fields,
          unsetFields: row.unsetFields,
        });
      }

      const payload: ChangeBatchPayload = {
        workspaceId: workspaceKey.workspaceId,
        deviceId: myDeviceId,
        seq: batchSeq,
        createdAt: new Date(nowMs).toISOString(),
        ops: preparedOps,
      };


      const encrypted = await encryptNbxJson(
        "nanoboard-x-sync-batch",
        workspaceKey.keyVersion,
        payload,
        workspaceKey.key,
      );

      // Idempotent upload: if earlier attempt succeeded on server but response was lost,
      // Drive returns 409 and transport resolves to the existing file metadata.
      await this.transport.uploadFile({
        id: driveFileId,
        name: `${padSeq(batchSeq)}.nbx`,
        parentId: folders.myChangesId,
        mimeType: "application/octet-stream",
        body: encrypted,
      });

      // Mark upload done, outbox rows sent, own ops recorded in syncAppliedOps,
      // and advance uploadBatchSeq + own cursor.
      await this.db.transaction(
        "rw",
        [
          this.db.syncUploads,
          this.db.syncOutbox,
          this.db.syncAppliedOps,
          this.db.syncRemoteCursors,
          this.db.syncMeta,
        ],
        async () => {
          const prevUpload = await this.db.syncUploads.get(uploadKey);
          await this.db.syncUploads.put({
            uploadKey,
            driveFileId,
            status: "done",
            createdAt: prevUpload?.createdAt ?? nowMs,
            updatedAt: nowMs,
          });
          for (const row of batch) {
            if (row.id !== undefined) {
              await this.db.syncOutbox.update(row.id, {
                status: "sent",
                driveFileId,
              });
            }
            await this.db.syncAppliedOps.put({
              opId: row.opId,
              deviceId: myDeviceId,
              appliedAt: nowMs,
            });
          }
          const prevCursor = await this.db.syncRemoteCursors.get(myDeviceId);
          await this.db.syncRemoteCursors.put(
            advanceCursor(prevCursor, myDeviceId, batchSeq, nowMs),
          );
          await this.db.syncMeta.put({
            key: "uploadBatchSeq",
            value: Math.max(lastSeq, batchSeq),
          });
        },
      );

      // Seed _syncedContentJson on newly created pageContents rows when first pushed
      // (never overwrite an existing common-ancestor base during a concurrent patch push).
      const createdPageIds = new Set<string>();
      for (const row of batch) {
        if (row.table === "pageContents" && row.opType === "put") {
          createdPageIds.add(row.entityId);
        }
      }
      if (createdPageIds.size > 0) {
        await withRemoteOrigin(this.db, ["pageContents"], async () => {
          for (const pid of createdPageIds) {
            const current = (await this.db.pageContents.get(pid)) as
              | (Record<string, unknown> & { contentJson?: unknown })
              | undefined;
            if (current && current._syncedContentJson === undefined) {
              await this.db.pageContents.put({
                ...current,
                _syncedContentJson: current.contentJson,
              } as never);
            }
          }
        });
      }

      pushedBatches += 1;
      pushedOps += batch.length;
    }

    return { pushedBatches, pushedOps };
  }

  private async updateOwnDeviceFile(
    myDeviceId: string,
    workspaceKey: StoredWorkspaceKey,
    folders: CachedFolders,
    nowMs: number,
  ): Promise<void> {
    const cursors = await this.db.syncRemoteCursors.toArray();
    const ackVector: Record<string, number> = {};
    for (const c of cursors) {
      ackVector[c.deviceId] = c.lastSeq;
    }

    const [deviceName, myCrypto, lastSnapIdRow, lastSnapAtRow] =
      await Promise.all([
        this.getEffectiveDeviceName(),
        getOrCreateDeviceCryptoKeyPair(this.db),
        this.db.syncMeta.get("lastAckedSnapshotId"),
        this.db.syncMeta.get("lastAckedSnapshotAt"),
      ]);

    const devicePayload: DeviceRecordPayload = {
      deviceId: myDeviceId,
      name: deviceName,
      browser: detectBrowserLabel(),
      status: "active",
      lastSeenAt: new Date(nowMs).toISOString(),
      ackVector,
      lastSnapshotId:
        typeof lastSnapIdRow?.value === "string" ? lastSnapIdRow.value : null,
      lastSnapshotAt:
        typeof lastSnapAtRow?.value === "number" ? lastSnapAtRow.value : null,
      devicePubKey: myCrypto.publicKeyB64,
      keyVersion: workspaceKey.keyVersion,
    };

    await this.db.syncDevices.put({
      deviceId: myDeviceId,
      name: deviceName,
      status: "active",
      lastSeenAt: nowMs,
      ackVector,
    });

    const encrypted = await encryptNbxJson(
      "nanoboard-x-device",
      workspaceKey.keyVersion,
      devicePayload,
      workspaceKey.key,
    );

    const fileIdMeta = await this.db.syncMeta.get("ownDeviceDriveFileId");
    const existingFileId =
      typeof fileIdMeta?.value === "string" && fileIdMeta.value
        ? fileIdMeta.value
        : null;

    if (existingFileId) {
      try {
        await this.transport.updateFile({
          fileId: existingFileId,
          mimeType: "application/octet-stream",
          body: encrypted,
        });
        return;
      } catch (err) {
        if (!(err instanceof DriveApiError && err.status === 404)) {
          throw err;
        }
      }
    }

    // Check if devices/<myDeviceId>.nbx already exists on Drive
    const files = await this.transport.listFiles(folders.devicesId);
    const existing = files.find((f) => f.name === `${myDeviceId}.nbx`);
    if (existing) {
      await this.transport.updateFile({
        fileId: existing.id,
        mimeType: "application/octet-stream",
        body: encrypted,
      });
      await this.db.syncMeta.put({
        key: "ownDeviceDriveFileId",
        value: existing.id,
      });
      return;
    }

    const newId = await this.transport.generateFileId();
    const created = await this.transport.uploadFile({
      id: newId,
      name: `${myDeviceId}.nbx`,
      parentId: folders.devicesId,
      mimeType: "application/octet-stream",
      body: encrypted,
    });
    await this.db.syncMeta.put({
      key: "ownDeviceDriveFileId",
      value: created.id,
    });
  }


  /**
   * Reads all devices/*.nbx records from Drive, decrypts with keyring,
   * merges with revocation status, and updates db.syncDevices.
   */
  async refreshDevicesFromDrive(
    workspaceKey?: StoredWorkspaceKey,
    revokedDeviceIds?: Set<string>,
  ): Promise<Array<DeviceRecordPayload & { lastSeenMs: number }>> {
    const myDeviceId = await getOrInitDeviceId(this.db);
    const folders = await this.ensureFolders(myDeviceId);
    const key = workspaceKey ?? (await getStoredWorkspaceKey(this.db));
    if (!key) return [];

    const revoked = new Set<string>(revokedDeviceIds ?? []);
    const localDevs = await this.db.syncDevices.toArray();
    for (const d of localDevs) {
      if (d.status === "revoked") revoked.add(d.deviceId);
    }

    const files = await this.transport.listFiles(folders.devicesId);
    const records: Array<DeviceRecordPayload & { lastSeenMs: number }> = [];
    for (const file of files) {
      if (!file.name.endsWith(".nbx")) continue;
      try {
        const bytes = await this.transport.downloadFile(file.id);
        const kv = peekNbxEnvelopeKeyVersion(bytes) ?? key.keyVersion;
        const decKey = await getWorkspaceKeyForVersion(key, kv);
        if (!decKey) continue;
        const { payload } = await decryptNbxJson<DeviceRecordPayload>(
          bytes,
          "nanoboard-x-device",
          decKey,
        );
        const status: "active" | "revoked" = revoked.has(payload.deviceId)
          ? "revoked"
          : payload.status;
        const parsedMs = Date.parse(payload.lastSeenAt);
        const lastSeenMs = Number.isFinite(parsedMs) ? parsedMs : Date.now();
        records.push({ ...payload, status, lastSeenMs });
        await this.db.syncDevices.put({
          deviceId: payload.deviceId,
          name: payload.name,
          status,
          lastSeenAt: lastSeenMs,
          ackVector: payload.ackVector,
        });
      } catch {
        // Ignore unreadable device files
      }
    }
    return records;
  }

  /**
   * Checks Drive for a newer snapshot (e.g. after a restore, on fresh join,
   * or when a long-offline device returns after change files were pruned).
   * If loaded, keeps this device's pending syncOutbox untouched so callers
   * replay it on top after pulling newer changes.
   */
  private async maybeLoadSnapshotForRecovery(
    workspaceKey: StoredWorkspaceKey,
    folders: CachedFolders,
    nowMs: number,
  ): Promise<{
    loadedSnapshotId: string | null;
    pendingOutboxBeforeSnapshot: SyncOutboxEntry[];
  }> {
    const snapshots = await listDriveSnapshots(
      this.transport,
      folders.snapshotsId,
      workspaceKey,
    );
    if (snapshots.length === 0) {
      return { loadedSnapshotId: null, pendingOutboxBeforeSnapshot: [] };
    }

    const newest = snapshots[0].payload;
    const [lastAckRow, epochRow, cursors] = await Promise.all([
      this.db.syncMeta.get("lastAckedSnapshotId"),
      this.db.syncMeta.get("recoveryEpoch"),
      this.db.syncRemoteCursors.toArray(),
    ]);
    const localEpoch = typeof epochRow?.value === "number" ? epochRow.value : 0;
    const lastAckId =
      typeof lastAckRow?.value === "string" ? lastAckRow.value : null;

    if (lastAckId === newest.snapshotId && newest.recoveryEpoch <= localEpoch) {
      return { loadedSnapshotId: null, pendingOutboxBeforeSnapshot: [] };
    }

    // Decide whether we need to load this snapshot:
    // 1. Recovery epoch advanced (manual snapshot restore on another device), OR
    // 2. We have no cursors yet (clean join), OR
    // 3. A change file covered by the snapshot is missing from Drive (pruned while offline).
    let needsSnapshotLoad =
      newest.recoveryEpoch > localEpoch || cursors.length === 0;

    if (!needsSnapshotLoad) {
      const cursorMap = new Map(cursors.map((c) => [c.deviceId, c.lastSeq]));
      const allRemoteChangeFiles = await this.discoverAllChangeFilesViaList(
        folders.changesId,
      );
      const availableSet = new Set(
        allRemoteChangeFiles.map((f) => `${f.deviceId}:${f.seq}`),
      );
      for (const [devId, coveredSeq] of Object.entries(newest.coverageVector)) {
        const localSeq = cursorMap.get(devId) ?? 0;
        if (coveredSeq > localSeq) {
          // Check if the next needed seq (localSeq + 1) was pruned from changes/
          if (!availableSet.has(`${devId}:${localSeq + 1}`)) {
            needsSnapshotLoad = true;
            break;
          }
        }
      }
    }

    if (!needsSnapshotLoad) {
      // We already have all change files; just acknowledge the newest snapshot
      await this.db.syncMeta.bulkPut([
        { key: "lastAckedSnapshotId", value: newest.snapshotId },
        { key: "lastAckedSnapshotAt", value: newest.createdAt },
      ]);
      return { loadedSnapshotId: null, pendingOutboxBeforeSnapshot: [] };
    }

    // Preserve local pending outbox before replacing synced tables with snapshot
    const pendingOutboxBeforeSnapshot = await this.db.syncOutbox
      .where("status")
      .anyOf(["pending", "uploading"])
      .sortBy("id");

    await applySnapshotPreservingOutbox(this.db, newest, nowMs);
    return {
      loadedSnapshotId: newest.snapshotId,
      pendingOutboxBeforeSnapshot,
    };
  }

  /**
   * Replays this device's pending outbox on top of a loaded snapshot + newer
   * remote changes using the normal merge engine, ensuring zero silent loss
   * for long-offline returning devices (>30 days or >180 days).
   */
  private async replayPendingOutboxOnTop(
    pendingOutbox: SyncOutboxEntry[],
    nowMs: number,
  ): Promise<number> {
    if (pendingOutbox.length === 0) return 0;
    let conflictsCreated = 0;

    await withRemoteOrigin(this.db, [...ALL_TX_TABLES], async () => {
      for (const entry of pendingOutbox) {
        if (entry.table === "*") continue;
        // If this was a partial patch targeting a record whose tombstone was purged (>180 days)
        // and the record is absent from the snapshot, upgrade to a put so the edit is resurrected
        // rather than dropped, and record a notice conflict!
        let opToApply: SyncBatchOp = {
          opId: entry.opId,
          deviceId: entry.deviceId,
          seq: entry.seq,
          opIndex: entry.opIndex,
          hlc: entry.hlc,
          schemaVersion: entry.schemaVersion,
          table: entry.table,
          entityId: entry.entityId,
          opType: entry.opType,
          baseRev: entry.baseRev,
          fields: entry.fields,
          unsetFields: entry.unsetFields,
        };
        if (entry.opType === "patch") {
          const table = this.db.table(entry.table);
          const pk = entry.entityId.includes("::")
            ? entry.entityId.split("::")
            : entry.entityId;
          const existing = await table.get(pk);
          const tombstone = await this.db.syncTombstones.get([
            entry.table,
            entry.entityId,
          ]);
          if (!existing && !tombstone) {
            opToApply = { ...opToApply, opType: "put" };
            await this.db.syncConflicts.put({
              id: `cf_ret_${entry.opId}`,
              table: entry.table,
              entityId: entry.entityId,
              status: "open",
              kind: "resurrected_after_retention",
              localValue: { fields: entry.fields, hlc: entry.hlc },
              remoteValue: { note: "Record was purged beyond tombstone retention while offline; local edit preserved." },
              createdAt: nowMs,
            });
            conflictsCreated += 1;
          }
        }
        const res = await applyRemoteOp(this.db, opToApply);
        conflictsCreated += res.conflictsCreated;
      }
    });

    return conflictsCreated;
  }

  /**
   * Runs compaction (if threshold met) + safe pruning (>=180d & all active devices acked)
   * + safe attachment garbage collection.
   */
  async compactAndPrune(options?: {
    forceSnapshot?: boolean;
    nowMs?: number;
  }): Promise<{
    createdSnapshotId: string | null;
    prunedChangeFiles: number;
    gcAttachments: number;
  }> {
    const nowMs = options?.nowMs ?? Date.now();
    const myDeviceId = await getOrInitDeviceId(this.db);
    const folders = await this.ensureFolders(myDeviceId);
    const workspaceKey = await getStoredWorkspaceKey(this.db);
    if (!workspaceKey) {
      return { createdSnapshotId: null, prunedChangeFiles: 0, gcAttachments: 0 };
    }

    const [allChangeFiles, existingSnapshots, devices] = await Promise.all([
      this.discoverAllChangeFilesViaList(folders.changesId),
      listDriveSnapshots(this.transport, folders.snapshotsId, workspaceKey),
      this.refreshDevicesFromDrive(workspaceKey),
    ]);

    const newestSnapshot = existingSnapshots[0]?.payload ?? null;
    // Count uncompacted change files not yet covered by newestSnapshot
    const uncompacted = allChangeFiles.filter(
      (f) => !newestSnapshot || (newestSnapshot.coverageVector[f.deviceId] ?? 0) < f.seq,
    );

    let uncompactedBytes = 0;
    if (!options?.forceSnapshot && uncompacted.length > 0 && uncompacted.length < this.compactionFileThreshold) {
      // Estimate size from Drive file metadata when needed
      for (const devId of new Set(uncompacted.map((u) => u.deviceId))) {
        const subFolders = await this.transport.listFiles(folders.changesId);
        const df = subFolders.find((f) => f.name === devId);
        if (!df) continue;
        const files = await this.transport.listFiles(df.id);
        for (const f of files) {
          const seq = parseChangeFilenameSeq(f.name);
          if (
            seq !== null &&
            (!newestSnapshot || (newestSnapshot.coverageVector[devId] ?? 0) < seq)
          ) {
            uncompactedBytes += Number(f.size ?? 0) || 0;
          }
        }
      }
    }

    let createdSnapshotId: string | null = null;
    const allSnapshots = [...existingSnapshots];
    if (
      options?.forceSnapshot ||
      uncompacted.length >= this.compactionFileThreshold ||
      uncompactedBytes >= this.compactionByteThreshold
    ) {
      const created = await createAndUploadSnapshot(
        this.db,
        this.transport,
        folders.snapshotsId,
        workspaceKey,
        {
          deviceId: myDeviceId,
          nowMs,
          retentionMs: this.retentionMs,
        },
      );
      createdSnapshotId = created.payload.snapshotId;
      allSnapshots.unshift(created);
      await this.updateOwnDeviceFile(myDeviceId, workspaceKey, folders, nowMs);
    }

    // Re-evaluate safe pruning against all snapshots and active recent devices
    const ackInfos: DeviceSnapshotAckInfo[] = devices.map((d) => ({
      deviceId: d.deviceId,
      status: d.status,
      lastSeenAt: d.lastSeenMs,
      lastAckedSnapshotId: d.lastSnapshotId ?? undefined,
      lastAckedSnapshotAt: d.lastSnapshotAt ?? undefined,
    }));
    // Ensure our own latest ack is reflected
    const myLastSnapId = (await this.db.syncMeta.get("lastAckedSnapshotId"))?.value;
    const myLastSnapAt = (await this.db.syncMeta.get("lastAckedSnapshotAt"))?.value;
    const myInfoIdx = ackInfos.findIndex((a) => a.deviceId === myDeviceId);
    const myAckInfo: DeviceSnapshotAckInfo = {
      deviceId: myDeviceId,
      status: "active",
      lastSeenAt: nowMs,
      lastAckedSnapshotId: typeof myLastSnapId === "string" ? myLastSnapId : undefined,
      lastAckedSnapshotAt: typeof myLastSnapAt === "number" ? myLastSnapAt : undefined,
    };
    if (myInfoIdx >= 0) ackInfos[myInfoIdx] = myAckInfo;
    else ackInfos.push(myAckInfo);

    const { prunableFileIds, allActiveDevicesAckedLatestSnapshot } =
      selectSafePrunableChangeFiles({
        changeFiles: allChangeFiles,
        snapshots: allSnapshots.map((s) => s.payload),
        devices: ackInfos,
        nowMs,
        retentionMs: this.retentionMs,
      });

    for (const fileId of prunableFileIds) {
      await this.transport.deleteFile(fileId).catch(() => undefined);
    }

    // Collect attachment IDs referenced by any retained snapshot (within retention window)
    const retainedSnapshotAttachmentIds = new Set<string>();
    for (const snap of allSnapshots) {
      if (nowMs - snap.payload.createdAt < this.retentionMs) {
        for (const entry of snap.payload.attachmentIndex) {
          retainedSnapshotAttachmentIds.add(entry.attachmentId);
        }
      }
    }

    const gcDeleted = await garbageCollectAttachments(
      this.db,
      this.transport,
      folders.attachmentsId,
      {
        retainedSnapshotAttachmentIds,
        allActiveDevicesAckedLatestSnapshot,
      },
    );

    return {
      createdSnapshotId,
      prunedChangeFiles: prunableFileIds.length,
      gcAttachments: gcDeleted.length,
    };
  }

  async createSnapshotNow(nowMs = Date.now()): Promise<DiscoveredSnapshot> {
    const myDeviceId = await getOrInitDeviceId(this.db);
    const folders = await this.ensureFolders(myDeviceId);
    const workspaceKey = await getStoredWorkspaceKey(this.db);
    if (!workspaceKey) {
      throw new SyncEngineError("needs_key", "Workspace key is not configured.");
    }
    const created = await createAndUploadSnapshot(
      this.db,
      this.transport,
      folders.snapshotsId,
      workspaceKey,
      { deviceId: myDeviceId, nowMs, retentionMs: this.retentionMs },
    );
    await this.updateOwnDeviceFile(myDeviceId, workspaceKey, folders, nowMs);
    return created;
  }

  async listSnapshots(): Promise<DiscoveredSnapshot[]> {
    const myDeviceId = await getOrInitDeviceId(this.db);
    const folders = await this.ensureFolders(myDeviceId);
    const workspaceKey = await getStoredWorkspaceKey(this.db);
    if (!workspaceKey) return [];
    return listDriveSnapshots(this.transport, folders.snapshotsId, workspaceKey);
  }

  async restoreSnapshot(snapshotId: string, nowMs = Date.now()): Promise<void> {
    const myDeviceId = await getOrInitDeviceId(this.db);
    const folders = await this.ensureFolders(myDeviceId);
    const workspaceKey = await getStoredWorkspaceKey(this.db);
    if (!workspaceKey) {
      throw new SyncEngineError("needs_key", "Workspace key is not configured.");
    }
    const snapshots = await listDriveSnapshots(
      this.transport,
      folders.snapshotsId,
      workspaceKey,
    );
    const target = snapshots.find((s) => s.payload.snapshotId === snapshotId);
    if (!target) {
      throw new Error(`Snapshot ${snapshotId} not found.`);
    }

    const epochRow = await this.db.syncMeta.get("recoveryEpoch");
    const nextEpoch =
      Math.max(
        typeof epochRow?.value === "number" ? epochRow.value : 0,
        target.payload.recoveryEpoch,
      ) + 1;

    await applySnapshotPreservingOutbox(
      this.db,
      { ...target.payload, recoveryEpoch: nextEpoch },
      nowMs,
    );
    // Clear pending outbox since this is an explicit user restore
    await this.db.syncOutbox.clear();
    await hydrateMissingAttachments(
      this.db,
      this.transport,
      folders.attachmentsId,
      workspaceKey,
    );
    // Publish a new snapshot with the incremented recoveryEpoch so other devices converge cleanly
    await createAndUploadSnapshot(
      this.db,
      this.transport,
      folders.snapshotsId,
      workspaceKey,
      {
        deviceId: myDeviceId,
        nowMs,
        recoveryEpoch: nextEpoch,
        retentionMs: this.retentionMs,
      },
    );
    await this.updateOwnDeviceFile(myDeviceId, workspaceKey, folders, nowMs);
  }

  async revokeDevice(targetDeviceId: string, nowMs = Date.now()): Promise<{
    newKeyVersion: number;
  }> {
    const myDeviceId = await getOrInitDeviceId(this.db);
    const folders = await this.ensureFolders(myDeviceId);
    const workspaceKey = await getStoredWorkspaceKey(this.db);
    if (!workspaceKey) {
      throw new SyncEngineError("needs_key", "Workspace key is not configured.");
    }
    const devices = await this.refreshDevicesFromDrive(workspaceKey);
    const activeTargets: ActiveDeviceKeyTarget[] = devices.map((d) => ({
      deviceId: d.deviceId,
      devicePubKey: d.devicePubKey,
      status: d.status,
    }));

    // Simple mode: "Remove device" does not rotate the key, because the key
    // lives in the Google account's Drive and the removed device could read it
    // again anyway. The device is only dropped from the list until it syncs.
    const { readDriveKeyState } = await import("./account-key");
    const driveMode = await readDriveKeyState(this.transport, folders.rootId)
      .then((s) => s.mode)
      .catch(() => "password" as const);
    if (driveMode === "simple") {
      const files = await this.transport.listFiles(folders.devicesId);
      for (const f of files) {
        if (f.name === `${targetDeviceId}.nbx` || f.name.startsWith(`${targetDeviceId}.`)) {
          await this.transport.deleteFile(f.id).catch(() => undefined);
        }
      }
      await this.db.syncDevices.delete(targetDeviceId);
      return { newKeyVersion: workspaceKey.keyVersion };
    }

    const { nextKey } = await revokeDeviceAndRotateKey(
      this.db,
      this.transport,
      folders.revocationsId,
      {
        targetDeviceId,
        myDeviceId,
        activeDevices: activeTargets,
        nowMs,
      },
    );
    await this.updateOwnDeviceFile(myDeviceId, nextKey, folders, nowMs);
    return { newKeyVersion: nextKey.keyVersion };
  }

  /**
   * Executes one full pull-before-push sync cycle (Phase 4 complete):
   * 0. Process revocations & key rotation
   * 1a. Check for newer snapshot (returning long-offline device or restore)
   * 1b. Pull remote change batches (ignoring revoked devices)
   * 1c. Replay local pending outbox on top if a snapshot was loaded
   * 1d. Hydrate missing binary attachments (pageAssets & whiteboard images)
   * 2. Push local pending outbox batches (uploading binary attachments first)
   * 3. Update single-writer devices/<thisDeviceId>.nbx & refresh devices list
   * 4. Compact & safely prune if thresholds met
   */
  async syncOnce(options?: SyncCycleOptions): Promise<SyncCycleResult> {
    const nowMs = options?.nowMs ?? Date.now();
    const myDeviceId = await getOrInitDeviceId(this.db);

    // Fast-poll path: when already bootstrapped and not due for periodic full reconciliation,
    // use a single Drive changes.list(savedToken) call to detect if anything changed at all.
    const canFastPoll =
      Boolean(options?.fastPoll) &&
      !options?.forceFullList &&
      !options?.joinMode &&
      this.syncCount > 0 &&
      this.syncCount % FULL_RECONCILE_EVERY_N_SYNCS !== 0 &&
      this.cachedFolders !== null &&
      this.cachedWorkspaceKey !== null;

    if (canFastPoll) {
      const pendingRestore = await this.db.syncOutbox
        .filter(
          (row) =>
            (row.status === "pending" || row.status === "uploading") &&
            row.opId.startsWith("nbxrestore:"),
        )
        .count();
      if (pendingRestore > 0) {
        // Fall through to the full cycle, which pushes restore ops first.
        options = { ...options, fastPoll: false };
      }
    }

    if (canFastPoll && options?.fastPoll) {
      const savedTokenRow = await this.db.syncMeta.get("driveChangesPageToken");
      const savedToken =
        typeof savedTokenRow?.value === "string" && savedTokenRow.value
          ? savedTokenRow.value
          : null;
      if (savedToken) {
        try {
          const folders = this.cachedFolders!;
          let token: string | undefined = savedToken;
          let newStartToken: string | undefined;
          let hasSpecialChanges = false;
          const candidateFiles: DriveFileMeta[] = [];

          while (token) {
            const page = await this.transport.listChanges(token);
            for (const change of page.changes) {
              if (change.removed || !change.file || change.file.trashed) continue;
              const file = change.file;
              const parents = file.parents ?? [];
              if (
                parents.includes(folders.revocationsId) ||
                parents.includes(folders.snapshotsId)
              ) {
                hasSpecialChanges = true;
              } else if (parents.includes(folders.devicesId)) {
                // Ignore our own device heartbeat file so we don't trigger a full scan after pushing
                if (file.name !== `${myDeviceId}.nbx`) {
                  hasSpecialChanges = true;
                }
              } else if (
                file.mimeType === FOLDER_MIME_TYPE &&
                parents.includes(folders.changesId)
              ) {
                this.deviceFolderMap.set(file.id, file.name);
              } else if (
                file.mimeType !== FOLDER_MIME_TYPE &&
                file.name.endsWith(".nbx") &&
                !parents.includes(folders.myChangesId)
              ) {
                candidateFiles.push(file);
              }
            }
            if (page.nextPageToken) {
              token = page.nextPageToken;
            } else {
              newStartToken = page.newStartPageToken ?? token;
              token = undefined;
            }
          }

          const pendingOutbox = await this.db.syncOutbox
            .where("status")
            .anyOf("pending", "uploading")
            .count();

          if (
            !hasSpecialChanges &&
            candidateFiles.length === 0 &&
            pendingOutbox === 0
          ) {
            if (newStartToken && newStartToken !== savedToken) {
              await this.db.syncMeta.put({
                key: "driveChangesPageToken",
                value: newStartToken,
              });
            }
            this.syncCount += 1;
            await this.db.syncMeta.put({ key: "lastSyncedAt", value: nowMs });
            return {
              workspaceId: this.cachedWorkspaceKey!.workspaceId,
              deviceId: myDeviceId,
              pulledFiles: 0,
              appliedOps: 0,
              skippedDuplicateOps: 0,
              pushedBatches: 0,
              pushedOps: 0,
              conflictsCreated: 0,
              hydratedAttachments: 0,
              loadedSnapshotId: null,
              createdSnapshotId: null,
              prunedChangeFiles: 0,
              gcAttachments: 0,
            };
          }

          // If only change files or local outbox changed (no revocations/snapshots),
          // pull & push directly without re-scanning revocations/snapshots/devices.
          if (!hasSpecialChanges) {
            const workspaceKey = this.cachedWorkspaceKey!;
            let pullRes = {
              pulledFiles: 0,
              appliedOps: 0,
              skippedDuplicateOps: 0,
              conflictsCreated: 0,
            };
            if (candidateFiles.length > 0) {
              pullRes = await this.pullRemoteChanges(
                myDeviceId,
                workspaceKey,
                folders,
                false,
                nowMs,
                this.cachedRevokedDeviceIds,
              );
            } else if (newStartToken && newStartToken !== savedToken) {
              await this.db.syncMeta.put({
                key: "driveChangesPageToken",
                value: newStartToken,
              });
            }

            const hydratedAttachments =
              pullRes.appliedOps > 0
                ? await hydrateMissingAttachments(
                    this.db,
                    this.transport,
                    folders.attachmentsId,
                    workspaceKey,
                  )
                : 0;

            const pushRes =
              pendingOutbox > 0
                ? await this.pushLocalOutbox(
                    myDeviceId,
                    workspaceKey,
                    folders,
                    nowMs,
                  )
                : { pushedBatches: 0, pushedOps: 0 };

            if (pullRes.pulledFiles > 0 || pushRes.pushedBatches > 0) {
              await this.updateOwnDeviceFile(
                myDeviceId,
                workspaceKey,
                folders,
                nowMs,
              );
            }

            this.syncCount += 1;
            await this.db.syncMeta.put({ key: "lastSyncedAt", value: nowMs });
            return {
              workspaceId: workspaceKey.workspaceId,
              deviceId: myDeviceId,
              pulledFiles: pullRes.pulledFiles,
              appliedOps: pullRes.appliedOps,
              skippedDuplicateOps: pullRes.skippedDuplicateOps,
              pushedBatches: pushRes.pushedBatches,
              pushedOps: pushRes.pushedOps,
              conflictsCreated: pullRes.conflictsCreated,
              hydratedAttachments,
              loadedSnapshotId: null,
              createdSnapshotId: null,
              prunedChangeFiles: 0,
              gcAttachments: 0,
            };
          }
        } catch (err) {
          if (
            !(
              err instanceof DriveApiError &&
              (err.status === 400 || err.status === 410)
            )
          ) {
            throw err;
          }
          // Expired pageToken: fall through to full sync cycle
        }
      }
    }

    const account = await this.transport.getAccountInfo();
    const folders = await this.ensureFolders(myDeviceId);

    const { workspaceKey: initialKey } = await this.ensureWorkspace(
      myDeviceId,
      folders,
      account,
      options,
    );

    // 0. Check revocations & apply any key rotation wrapped for this device
    const revRes = await processRemoteRevocations(
      this.db,
      this.transport,
      folders.revocationsId,
      myDeviceId,
      initialKey,
    );
    let selfRevoked = revRes.selfRevoked;
    if (selfRevoked) {
      // Simple mode: a removed device that is still signed in to the same
      // Google account can read the key from Drive and come back.
      try {
        const { tryRejoinAfterRemoval } = await import("./account-key");
        if (
          await tryRejoinAfterRemoval(this.db, this.transport, folders.rootId)
        ) {
          selfRevoked = false;
          revRes.revokedDeviceIds.delete(myDeviceId);
        }
      } catch {
        // Keep the revoked state if Drive cannot be read
      }
    }
    if (selfRevoked) {
      throw new SyncEngineError(
        "device_revoked",
        "This device was revoked from the workspace. Re-pair or restore with your recovery passphrase to reconnect.",
      );
    }
    const workspaceKey = revRes.storedKey;
    this.cachedWorkspaceKey = workspaceKey;

    // Keep the account key file in Drive in step with the current key/mode
    // (also migrates workspaces created before the mode flag existed).
    try {
      const { reconcileAccountKeyFiles } = await import("./account-key");
      await reconcileAccountKeyFiles(
        this.db,
        this.transport,
        folders.rootId,
        workspaceKey,
        nowMs,
      );
    } catch {
      // Non-fatal: sync itself does not depend on the account key file.
    }
    this.cachedRevokedDeviceIds = revRes.revokedDeviceIds;

    // 0b. If this device restored a backup, push the authoritative restore ops
    // BEFORE pulling, so older remote ops can't be applied on top first.
    const pendingRestoreOps = await this.db.syncOutbox
      .filter(
        (row) =>
          (row.status === "pending" || row.status === "uploading") &&
          row.opId.startsWith("nbxrestore:"),
      )
      .count();
    let earlyPush = { pushedBatches: 0, pushedOps: 0 };
    if (pendingRestoreOps > 0) {
      earlyPush = await this.pushLocalOutbox(
        myDeviceId,
        workspaceKey,
        folders,
        nowMs,
      );
    }

    // 1a. Check if a newer snapshot needs to be loaded (preserving pending outbox)
    const snapRes =
      pendingRestoreOps > 0
        ? { loadedSnapshotId: null, pendingOutboxBeforeSnapshot: [] }
        : await this.maybeLoadSnapshotForRecovery(workspaceKey, folders, nowMs);

    // 1b. PULL remote changes first (safe even after >30 days offline)
    const pullRes = await this.pullRemoteChanges(
      myDeviceId,
      workspaceKey,
      folders,
      Boolean(options?.forceFullList) || Boolean(snapRes.loadedSnapshotId),
      nowMs,
      revRes.revokedDeviceIds,
    );

    // 1c. If a snapshot was loaded, replay local pending outbox on top
    const replayConflicts = await this.replayPendingOutboxOnTop(
      snapRes.pendingOutboxBeforeSnapshot,
      nowMs,
    );

    // 1d. Download any missing binary attachments (pageAssets blobs & whiteboard images)
    const hydratedAttachments = await hydrateMissingAttachments(
      this.db,
      this.transport,
      folders.attachmentsId,
      workspaceKey,
    );

    // 2. PUSH local pending outbox batches (uploading binary attachments first)
    const pushRes = await this.pushLocalOutbox(
      myDeviceId,
      workspaceKey,
      folders,
      nowMs,
    );

    // 3. Update single-writer devices/<thisDeviceId>.nbx
    if (
      pullRes.pulledFiles > 0 ||
      pushRes.pushedBatches > 0 ||
      snapRes.loadedSnapshotId ||
      this.syncCount === 0
    ) {
      await this.updateOwnDeviceFile(myDeviceId, workspaceKey, folders, nowMs);
    }

    // Refresh remote devices list
    await this.refreshDevicesFromDrive(workspaceKey, revRes.revokedDeviceIds);

    // 4. Compact & safely prune if thresholds met
    let compactRes = {
      createdSnapshotId: null as string | null,
      prunedChangeFiles: 0,
      gcAttachments: 0,
    };
    if (!options?.skipCompaction) {
      compactRes = await this.compactAndPrune({ nowMs });
    }

    this.syncCount += 1;
    await this.db.syncMeta.put({ key: "lastSyncedAt", value: nowMs });

    return {
      workspaceId: workspaceKey.workspaceId,
      deviceId: myDeviceId,
      pulledFiles: pullRes.pulledFiles,
      appliedOps: pullRes.appliedOps,
      skippedDuplicateOps: pullRes.skippedDuplicateOps,
      pushedBatches: pushRes.pushedBatches + earlyPush.pushedBatches,
      pushedOps: pushRes.pushedOps + earlyPush.pushedOps,
      conflictsCreated: pullRes.conflictsCreated + replayConflicts,
      hydratedAttachments,
      loadedSnapshotId: snapRes.loadedSnapshotId,
      createdSnapshotId: compactRes.createdSnapshotId,
      prunedChangeFiles: compactRes.prunedChangeFiles,
      gcAttachments: compactRes.gcAttachments,
    };
  }
}
