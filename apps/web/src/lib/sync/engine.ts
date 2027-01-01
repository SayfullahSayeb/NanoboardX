import { createId } from "@paralleldrive/cuid2";
import { generateDeviceId, runWithSyncOrigin, type NanoboardXDB } from "@/lib/db/db";
import {
  SYNCED_TABLES,
  type SyncedTableName,
  type SyncOutboxEntry,
  type SyncRemoteCursorRecord,
} from "@/lib/db/schema";
import { decryptNbxJson, encryptNbxJson } from "./crypto";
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
  getStoredWorkspaceKey,
  setStoredWorkspaceId,
  type StoredWorkspaceKey,
} from "./workspace-key";

const MAX_BATCH_OPS = 100;
const MAX_BATCH_BYTES = 512 * 1024;
const FULL_RECONCILE_EVERY_N_SYNCS = 10;

export type SyncEngineErrorCode =
  | "needs_key"
  | "wrong_key"
  | "account_mismatch"
  | "needs_join_choice"
  | "workspace_mismatch";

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
}

interface CachedFolders {
  rootId: string;
  devicesId: string;
  changesId: string;
  myChangesId: string;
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

export class SyncEngine {
  private readonly db: NanoboardXDB;
  private readonly transport: SyncTransport;
  private readonly deviceName: string;
  private syncCount = 0;
  private cachedFolders: CachedFolders | null = null;
  private deviceFolderMap = new Map<string, string>(); // folderId -> deviceId

  constructor(
    db: NanoboardXDB,
    transport: SyncTransport,
    options?: { deviceName?: string },
  ) {
    this.db = db;
    this.transport = transport;
    this.deviceName = options?.deviceName ?? detectBrowserLabel();
  }

  private async ensureFolders(deviceId: string): Promise<CachedFolders> {
    if (this.cachedFolders) {
      return this.cachedFolders;
    }

    const root = await this.transport.findOrCreateFolder(WORKSPACE_FOLDER_NAME);
    const [devices, changes] = await Promise.all([
      this.transport.findOrCreateFolder("devices", root.id),
      this.transport.findOrCreateFolder("changes", root.id),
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
    const wsKey = await getStoredWorkspaceKey(this.db);
    if (!wsKey) {
      throw new SyncEngineError(
        "needs_key",
        "An encrypted NanoboardX workspace already exists in Google Drive. Import your sync key to join it.",
      );
    }

    // Handle initial workspace race deterministically: pick the first (oldest) workspace.nbx
    // that decrypts with our key.
    let decryptedMeta: WorkspaceMetadataPayload | null = null;
    for (const file of workspaceFiles) {
      try {
        const bytes = await this.transport.downloadFile(file.id);
        const { payload } = await decryptNbxJson<WorkspaceMetadataPayload>(
          bytes,
          "nanoboard-x-workspace",
          wsKey.key,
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
      const { payload } = await decryptNbxJson<ChangeBatchPayload>(
        bytes,
        "nanoboard-x-sync-batch",
        workspaceKey.key,
      );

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

      const payload: ChangeBatchPayload = {
        workspaceId: workspaceKey.workspaceId,
        deviceId: myDeviceId,
        seq: batchSeq,
        createdAt: new Date(nowMs).toISOString(),
        ops: batch.map((row) => ({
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
          fields: row.fields,
          unsetFields: row.unsetFields,
        })),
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

    const devicePayload: DeviceRecordPayload = {
      deviceId: myDeviceId,
      name: this.deviceName,
      browser: detectBrowserLabel(),
      status: "active",
      lastSeenAt: new Date(nowMs).toISOString(),
      ackVector,
      lastSnapshotId: null,
    };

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
   * Executes one full pull-before-push sync cycle.
   */
  async syncOnce(options?: SyncCycleOptions): Promise<SyncCycleResult> {
    const nowMs = options?.nowMs ?? Date.now();
    const myDeviceId = await getOrInitDeviceId(this.db);
    const account = await this.transport.getAccountInfo();
    const folders = await this.ensureFolders(myDeviceId);

    const { workspaceKey } = await this.ensureWorkspace(
      myDeviceId,
      folders,
      account,
      options,
    );

    // 1. PULL remote changes first (safe even after >30 days offline)
    const pullRes = await this.pullRemoteChanges(
      myDeviceId,
      workspaceKey,
      folders,
      Boolean(options?.forceFullList),
      nowMs,
    );

    // 2. PUSH local pending outbox batches
    const pushRes = await this.pushLocalOutbox(
      myDeviceId,
      workspaceKey,
      folders,
      nowMs,
    );

    // 3. Update single-writer devices/<thisDeviceId>.nbx
    if (pullRes.pulledFiles > 0 || pushRes.pushedBatches > 0 || this.syncCount === 0) {
      await this.updateOwnDeviceFile(myDeviceId, workspaceKey, folders, nowMs);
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
    };
  }
}
