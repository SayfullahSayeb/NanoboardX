import { runWithSyncOrigin, type NanoboardXDB } from "@/lib/db/db";
import type { PageAsset, Whiteboard } from "@/lib/db/schema";
import {
  bytesToBase64,
  base64ToBytes,
  computeAttachmentHmacId,
  decryptNbxBinary,
  encryptNbxBinary,
} from "./crypto";
import {
  RESUMABLE_UPLOAD_THRESHOLD_BYTES,
  type ResumableUploadSession,
  type SyncTransport,
} from "./drive-transport";
import {
  getWorkspaceKeyForVersion,
  type StoredWorkspaceKey,
} from "./workspace-key";

export async function blobToUint8Array(blob: Blob): Promise<Uint8Array<ArrayBuffer>> {
  if (typeof blob.arrayBuffer === "function") {
    return new Uint8Array(await blob.arrayBuffer());
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () =>
      resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read Blob"));
    reader.readAsArrayBuffer(blob);
  });
}

export function dataUrlToBytes(
  dataUrl: string,
): { bytes: Uint8Array<ArrayBuffer>; mimeType: string } | null {
  const match = /^data:([^;,]+)?(?:;base64)?,(.*)$/i.exec(dataUrl);
  if (!match) return null;
  const mimeType = match[1] || "application/octet-stream";
  const isBase64 = /;base64,/i.test(dataUrl.slice(0, dataUrl.indexOf(",") + 1));
  if (isBase64) {
    return { bytes: base64ToBytes(match[2]), mimeType };
  }
  const decoded = decodeURIComponent(match[2]);
  return {
    bytes: new Uint8Array(new TextEncoder().encode(decoded)),
    mimeType,
  };
}

export function bytesToDataUrl(bytes: Uint8Array, mimeType: string): string {
  return `data:${mimeType || "application/octet-stream"};base64,${bytesToBase64(bytes)}`;
}

function resumableMetaKey(hmacId: string): string {
  return `resumable:${hmacId}`;
}

export interface UploadAttachmentOptions {
  resumableThresholdBytes?: number;
  chunkSizeBytes?: number;
  nowMs?: number;
}

/**
 * Encrypts and uploads a binary attachment under NanoboardX/attachments/<hmacId>.bin.
 * - Deduplicates locally and against remote Drive listing (content-addressed via workspace HMAC).
 * - Uses pre-generated Drive file ID persisted in syncUploads for idempotency.
 * - Uses resumable upload when encrypted payload exceeds threshold (default 5 MB),
 *   persisting session URI & offset in syncMeta so interrupted uploads resume cleanly.
 */
export async function uploadAttachmentBytes(
  db: NanoboardXDB,
  transport: SyncTransport,
  attachmentsFolderId: string,
  storedKey: StoredWorkspaceKey,
  plaintext: Uint8Array,
  mimeType: string,
  options?: UploadAttachmentOptions,
): Promise<{ hmacId: string; uploaded: boolean; driveFileId?: string }> {
  const now = options?.nowMs ?? Date.now();
  const hmacId = await computeAttachmentHmacId(
    storedKey.attachmentKey,
    plaintext,
  );
  const fileName = `${hmacId}.bin`;

  // Fast-path local dedup
  const existingLocal = await db.syncAttachments.get(hmacId);
  if (existingLocal && existingLocal.status === "uploaded") {
    return { hmacId, uploaded: false };
  }

  // Remote dedup check
  const remoteFiles = await transport.listFiles(attachmentsFolderId);
  const existingRemote = remoteFiles.find((f) => f.name === fileName);
  if (existingRemote) {
    await db.syncAttachments.put({
      attachmentId: hmacId,
      status: "uploaded",
      refCount: Math.max(1, existingLocal?.refCount ?? 1),
      size: plaintext.byteLength,
      mimeType,
      updatedAt: now,
    });
    return { hmacId, uploaded: false, driveFileId: existingRemote.id };
  }

  const encrypted = await encryptNbxBinary(
    plaintext,
    hmacId,
    storedKey.keyVersion,
    storedKey.key,
  );

  // Idempotent pre-generated file ID
  const uploadKey = `att:${hmacId}`;
  let uploadRecord = await db.syncUploads.get(uploadKey);
  if (!uploadRecord) {
    const driveFileId = await transport.generateFileId();
    uploadRecord = {
      uploadKey,
      driveFileId,
      status: "pending",
      createdAt: now,
      updatedAt: now,
    };
    await db.syncUploads.put(uploadRecord);
  }

  await db.syncUploads.update(uploadKey, { status: "uploading", updatedAt: now });

  const threshold =
    options?.resumableThresholdBytes ?? RESUMABLE_UPLOAD_THRESHOLD_BYTES;
  const sessionRow = await db.syncMeta.get(resumableMetaKey(hmacId));
  const savedSession =
    sessionRow?.value && typeof sessionRow.value === "object"
      ? (sessionRow.value as ResumableUploadSession)
      : undefined;

  let uploadedMeta;
  try {
    if (
      encrypted.byteLength > threshold &&
      typeof transport.uploadResumableFile === "function"
    ) {
      uploadedMeta = await transport.uploadResumableFile({
        id: uploadRecord.driveFileId,
        name: fileName,
        parentId: attachmentsFolderId,
        mimeType: "application/octet-stream",
        body: encrypted,
        chunkSizeBytes: options?.chunkSizeBytes,
        session: savedSession,
        onSessionUpdate: (session) => {
          void db.syncMeta.put({
            key: resumableMetaKey(hmacId),
            value: session,
          });
        },
      });
    } else {
      uploadedMeta = await transport.uploadFile({
        id: uploadRecord.driveFileId,
        name: fileName,
        parentId: attachmentsFolderId,
        mimeType: "application/octet-stream",
        body: encrypted,
      });
    }
  } catch (err) {
    await db.syncUploads.update(uploadKey, {
      status: "failed",
      updatedAt: Date.now(),
    });
    throw err;
  }

  await db.syncMeta.delete(resumableMetaKey(hmacId));
  await db.syncUploads.update(uploadKey, {
    status: "done",
    updatedAt: Date.now(),
  });
  await db.syncAttachments.put({
    attachmentId: hmacId,
    status: "uploaded",
    refCount: Math.max(1, existingLocal?.refCount ?? 1),
    size: plaintext.byteLength,
    mimeType,
    updatedAt: Date.now(),
  });

  return { hmacId, uploaded: true, driveFileId: uploadedMeta.id };
}

/**
 * Downloads, decrypts, and verifies an attachment from NanoboardX/attachments/<hmacId>.bin.
 */
export async function downloadAttachmentBytes(
  db: NanoboardXDB,
  transport: SyncTransport,
  attachmentsFolderId: string,
  storedKey: StoredWorkspaceKey,
  hmacId: string,
  mimeType = "application/octet-stream",
): Promise<Uint8Array<ArrayBuffer> | null> {
  const fileName = `${hmacId}.bin`;
  const files = await transport.listFiles(attachmentsFolderId);
  const remote = files.find((f) => f.name === fileName);
  if (!remote) return null;

  const encrypted = await transport.downloadFile(remote.id);
  const { plaintext } = await decryptNbxBinary(encrypted, hmacId, (ver) =>
    getWorkspaceKeyForVersion(storedKey, ver),
  );

  // Verify HMAC matches filename (guards against Drive file-swap attacks)
  const actualHmac = await computeAttachmentHmacId(
    storedKey.attachmentKey,
    plaintext,
  );
  if (actualHmac !== hmacId) {
    throw new Error(`Attachment HMAC mismatch for ${hmacId}`);
  }

  await db.syncAttachments.put({
    attachmentId: hmacId,
    status: "downloaded",
    refCount: 1,
    size: plaintext.byteLength,
    mimeType,
    updatedAt: Date.now(),
  });

  return plaintext;
}

/**
 * Downloads any missing binary blobs for synced pageAssets and whiteboard image files.
 */
export async function hydrateMissingAttachments(
  db: NanoboardXDB,
  transport: SyncTransport,
  attachmentsFolderId: string,
  storedKey: StoredWorkspaceKey,
): Promise<number> {
  let hydrated = 0;

  // 1. PageAssets with empty placeholder blobs
  const assets = await db.pageAssets.toArray();
  for (const asset of assets) {
    const rec = asset as PageAsset & { attachmentId?: string };
    const hmacId = rec.attachmentId;
    if (!hmacId) continue;
    if (rec.blob && rec.blob.size > 0) continue;
    if (rec.size === 0) continue;

    const bytes = await downloadAttachmentBytes(
      db,
      transport,
      attachmentsFolderId,
      storedKey,
      hmacId,
      rec.mimeType,
    );
    if (!bytes) continue;

    const blob = new Blob([bytes], {
      type: rec.mimeType || "application/octet-stream",
    });
    await runWithSyncOrigin(db, "remote", () =>
      db.transaction("rw", [db.pageAssets], async () => {
        await db.pageAssets.update(rec.id, { blob });
      }),
    );
    hydrated += 1;
  }

  // 2. Whiteboard image files with omitted dataURLs
  const boards = await db.whiteboards.toArray();
  for (const board of boards) {
    const files = board.files as
      | Record<
          string,
          {
            id?: string;
            mimeType?: string;
            dataURL?: string;
            dataOmitted?: boolean;
            attachmentId?: string;
            [k: string]: unknown;
          }
        >
      | undefined;
    if (!files || typeof files !== "object") continue;

    let changed = false;
    const nextFiles: Record<string, unknown> = { ...files };
    for (const [fileId, file] of Object.entries(files)) {
      if (!file || !file.attachmentId) continue;
      if (typeof file.dataURL === "string" && file.dataURL.length > 0) continue;

      const bytes = await downloadAttachmentBytes(
        db,
        transport,
        attachmentsFolderId,
        storedKey,
        file.attachmentId,
        file.mimeType ?? "application/octet-stream",
      );
      if (!bytes) continue;

      const dataURL = bytesToDataUrl(
        bytes,
        file.mimeType ?? "application/octet-stream",
      );
      const updated = { ...file, dataURL };
      delete updated.dataOmitted;
      nextFiles[fileId] = updated;
      changed = true;
      hydrated += 1;
    }

    if (changed) {
      await runWithSyncOrigin(db, "remote", () =>
        db.transaction("rw", [db.whiteboards], async () => {
          await db.whiteboards.update(board.id, {
            files: nextFiles as Whiteboard["files"],
          });
        }),
      );
    }
  }

  return hydrated;
}

/**
 * Collects all attachment HMAC IDs currently referenced by local live tables.
 */
export async function collectLocalReferencedAttachmentIds(
  db: NanoboardXDB,
): Promise<Set<string>> {
  const refs = new Set<string>();
  const assets = await db.pageAssets.toArray();
  for (const asset of assets) {
    const attId = (asset as PageAsset & { attachmentId?: string }).attachmentId;
    if (attId) refs.add(attId);
  }
  const boards = await db.whiteboards.toArray();
  for (const board of boards) {
    const files = board.files as
      | Record<string, { attachmentId?: string }>
      | undefined;
    if (!files || typeof files !== "object") continue;
    for (const file of Object.values(files)) {
      if (file?.attachmentId) refs.add(file.attachmentId);
    }
  }
  return refs;
}

/**
 * Safe attachment garbage collection:
 * Only deletes remote attachments/<hmacId>.bin when:
 * 1. All active devices seen within the retention window have acknowledged the latest snapshot, AND
 * 2. The attachment is not referenced by any live local record or any retained snapshot.
 */
export async function garbageCollectAttachments(
  db: NanoboardXDB,
  transport: SyncTransport,
  attachmentsFolderId: string,
  options: {
    retainedSnapshotAttachmentIds: Set<string>;
    allActiveDevicesAckedLatestSnapshot: boolean;
  },
): Promise<string[]> {
  if (!options.allActiveDevicesAckedLatestSnapshot) {
    return [];
  }
  const liveRefs = await collectLocalReferencedAttachmentIds(db);
  const remoteFiles = await transport.listFiles(attachmentsFolderId);
  const deleted: string[] = [];

  for (const file of remoteFiles) {
    if (!file.name.endsWith(".bin")) continue;
    const hmacId = file.name.slice(0, -4);
    if (
      liveRefs.has(hmacId) ||
      options.retainedSnapshotAttachmentIds.has(hmacId)
    ) {
      continue;
    }
    await transport.deleteFile(file.id);
    await db.syncAttachments.delete(hmacId).catch(() => undefined);
    deleted.push(hmacId);
  }
  return deleted;
}
