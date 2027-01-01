import {
  DriveApiError,
  FOLDER_MIME_TYPE,
  type DriveAccountInfo,
  type DriveChangeEntry,
  type DriveChangesPage,
  type DriveFileMeta,
  type SyncTransport,
  type UploadResumableInput,
} from "./drive-transport";

interface StoredDriveObject {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  trashed: boolean;
  body: Uint8Array;
  createdAt: number;
  modifiedAt: number;
}

interface ChangeLogItem {
  seq: number;
  entry: DriveChangeEntry;
}

/**
 * In-memory Google Drive API v3 simulator for multi-device sync tests.
 * Supports pre-generated IDs with 409 Conflict idempotency, changes.list
 * pageTokens (including pagination and token expiry), and fault injection
 * (e.g. lost network response after server already persisted the upload).
 */
export class MemoryDriveServer {
  private readonly objects = new Map<string, StoredDriveObject>();
  private readonly changeLog: ChangeLogItem[] = [];
  private nextIdCounter = 1;
  private nextChangeSeq = 1;
  private minValidPageToken = 1;
  private clock = 1_700_000_000_000;

  /** Test fault hook: if > 0, next upload persists on server then throws network error. */
  failNextUploadAfterCreateCount = 0;
  /** Test fault hook: optional page size for changes.list pagination tests. */
  changesPageSize = 50;
  /** Test fault hook: fail resumable upload after uploading N chunks to test resume. */
  failResumableAfterChunks: number | null = null;
  /** Tracks resumable upload sessions by sessionUri. */
  private readonly resumableSessions = new Map<
    string,
    {
      id: string;
      name: string;
      parentId: string;
      mimeType: string;
      totalBytes: number;
      buffer: Uint8Array;
      offset: number;
    }
  >();

  private allocateId(): string {
    const id = `drv_${String(this.nextIdCounter).padStart(6, "0")}`;
    this.nextIdCounter += 1;
    return id;
  }

  private toMeta(obj: StoredDriveObject): DriveFileMeta {
    return {
      id: obj.id,
      name: obj.name,
      mimeType: obj.mimeType,
      parents: [...obj.parents],
      trashed: obj.trashed,
      size: String(obj.body.byteLength),
      modifiedTime: new Date(obj.modifiedAt).toISOString(),
    };
  }

  private recordChange(obj: StoredDriveObject, removed = false): void {
    const seq = this.nextChangeSeq;
    this.nextChangeSeq += 1;
    this.changeLog.push({
      seq,
      entry: {
        fileId: obj.id,
        removed,
        file: removed ? undefined : this.toMeta(obj),
      },
    });
  }

  /** Simulates Google expiring old changes.list pageTokens (triggers files.list fallback). */
  expireOldPageTokens(): void {
    this.minValidPageToken = this.nextChangeSeq;
  }

  /** Lists all non-trashed files (for test assertions). */
  getAllFiles(): DriveFileMeta[] {
    return Array.from(this.objects.values())
      .filter((o) => !o.trashed && o.mimeType !== FOLDER_MIME_TYPE)
      .map((o) => this.toMeta(o));
  }

  createClient(account: DriveAccountInfo): SyncTransport {
    return {
      getAccountInfo: async () => ({ ...account }),

      findOrCreateFolder: async (name: string, parentId?: string) => {
        const parent = parentId ?? "root";
        const existing = Array.from(this.objects.values())
          .filter(
            (o) =>
              !o.trashed &&
              o.mimeType === FOLDER_MIME_TYPE &&
              o.name === name &&
              o.parents.includes(parent),
          )
          .sort((a, b) => a.createdAt - b.createdAt);
        if (existing.length > 0) {
          return this.toMeta(existing[0]);
        }
        const now = (this.clock += 1);
        const obj: StoredDriveObject = {
          id: this.allocateId(),
          name,
          mimeType: FOLDER_MIME_TYPE,
          parents: [parent],
          trashed: false,
          body: new Uint8Array(0),
          createdAt: now,
          modifiedAt: now,
        };
        this.objects.set(obj.id, obj);
        this.recordChange(obj);
        return this.toMeta(obj);
      },

      generateFileId: async () => this.allocateId(),

      uploadFile: async (input) => {
        const id = input.id ?? this.allocateId();
        const existing = this.objects.get(id);
        if (existing && input.id) {
          // Match real Google Drive + drive-transport.ts idempotent 409 behavior:
          // transport catches 409 and returns files.get(id).
          return this.toMeta(existing);
        }
        const now = (this.clock += 1);
        const obj: StoredDriveObject = {
          id,
          name: input.name,
          mimeType: input.mimeType ?? "application/octet-stream",
          parents: [input.parentId],
          trashed: false,
          body: new Uint8Array(input.body),
          createdAt: now,
          modifiedAt: now,
        };
        this.objects.set(id, obj);
        this.recordChange(obj);

        if (this.failNextUploadAfterCreateCount > 0) {
          this.failNextUploadAfterCreateCount -= 1;
          throw new DriveApiError(503, "Simulated network timeout after server write");
        }

        return this.toMeta(obj);
      },

      uploadResumableFile: async (input: UploadResumableInput) => {
        const id = input.id ?? this.allocateId();
        const existing = this.objects.get(id);
        if (existing && input.id) {
          return this.toMeta(existing);
        }
        const chunkSize = Math.max(1024, input.chunkSizeBytes ?? 256 * 1024);
        let sessionUri = input.session?.sessionUri ?? "";
        let session = sessionUri ? this.resumableSessions.get(sessionUri) : undefined;
        if (!session) {
          sessionUri = `mem://resumable/${this.allocateId()}`;
          session = {
            id,
            name: input.name,
            parentId: input.parentId,
            mimeType: input.mimeType ?? "application/octet-stream",
            totalBytes: input.body.byteLength,
            buffer: new Uint8Array(input.body.byteLength),
            offset: 0,
          };
          this.resumableSessions.set(sessionUri, session);
          input.onSessionUpdate?.({ sessionUri, offset: 0 });
        }

        let chunksUploadedThisCall = 0;
        while (session.offset < session.totalBytes) {
          if (
            this.failResumableAfterChunks !== null &&
            chunksUploadedThisCall >= this.failResumableAfterChunks
          ) {
            this.failResumableAfterChunks = null;
            throw new DriveApiError(503, "Simulated resumable upload interruption");
          }
          const end = Math.min(session.offset + chunkSize, session.totalBytes);
          session.buffer.set(input.body.subarray(session.offset, end), session.offset);
          session.offset = end;
          chunksUploadedThisCall += 1;
          input.onSessionUpdate?.({ sessionUri, offset: session.offset });
        }

        const now = (this.clock += 1);
        const obj: StoredDriveObject = {
          id: session.id,
          name: session.name,
          mimeType: session.mimeType,
          parents: [session.parentId],
          trashed: false,
          body: new Uint8Array(session.buffer),
          createdAt: now,
          modifiedAt: now,
        };
        this.objects.set(obj.id, obj);
        this.resumableSessions.delete(sessionUri);
        this.recordChange(obj);
        return this.toMeta(obj);
      },

      updateFile: async (input) => {
        const obj = this.objects.get(input.fileId);
        if (!obj || obj.trashed) {
          throw new DriveApiError(404, "File not found");
        }
        obj.body = new Uint8Array(input.body);
        if (input.mimeType) obj.mimeType = input.mimeType;
        obj.modifiedAt = (this.clock += 1);
        this.recordChange(obj);
        return this.toMeta(obj);
      },

      getFileMeta: async (fileId: string) => {
        const obj = this.objects.get(fileId);
        if (!obj) return null;
        return this.toMeta(obj);
      },

      listFiles: async (parentId: string) => {
        return Array.from(this.objects.values())
          .filter((o) => !o.trashed && o.parents.includes(parentId))
          .sort((a, b) => a.createdAt - b.createdAt)
          .map((o) => this.toMeta(o));
      },

      downloadFile: async (fileId: string) => {
        const obj = this.objects.get(fileId);
        if (!obj || obj.trashed) {
          throw new DriveApiError(404, "File not found");
        }
        return new Uint8Array(obj.body);
      },

      deleteFile: async (fileId: string) => {
        const obj = this.objects.get(fileId);
        if (!obj) return;
        obj.trashed = true;
        this.recordChange(obj, true);
      },

      getStartPageToken: async () => String(this.nextChangeSeq),

      listChanges: async (pageToken: string): Promise<DriveChangesPage> => {
        const tokenNum = Number(pageToken);
        if (
          !Number.isInteger(tokenNum) ||
          tokenNum < this.minValidPageToken
        ) {
          throw new DriveApiError(410, "Start page token is no longer valid");
        }
        const matching = this.changeLog.filter((item) => item.seq >= tokenNum);
        const slice = matching.slice(0, this.changesPageSize);
        const hasMore = matching.length > slice.length;
        if (hasMore) {
          const nextToken = slice[slice.length - 1].seq + 1;
          return {
            changes: slice.map((item) => item.entry),
            nextPageToken: String(nextToken),
          };
        }
        return {
          changes: slice.map((item) => item.entry),
          newStartPageToken: String(this.nextChangeSeq),
        };
      },
    };
  }
}
