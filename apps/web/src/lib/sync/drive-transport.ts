const DRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3";
export const FOLDER_MIME_TYPE = "application/vnd.google-apps.folder";
export const WORKSPACE_FOLDER_NAME = "NanoboardX";

export const RESUMABLE_UPLOAD_THRESHOLD_BYTES = 5 * 1024 * 1024; // 5 MB per Google Drive API v3 guidance
export const RESUMABLE_CHUNK_SIZE_BYTES = 1024 * 1024; // 1 MB (multiple of 256 KiB)

export interface ResumableUploadSession {
  sessionUri: string;
  offset: number;
}

export interface UploadResumableInput {
  id?: string;
  name: string;
  parentId: string;
  mimeType?: string;
  body: Uint8Array;
  chunkSizeBytes?: number;
  session?: ResumableUploadSession;
  onSessionUpdate?: (session: ResumableUploadSession) => void;
}


export interface DriveAccountInfo {
  displayName: string | null;
  emailAddress: string | null;
  permissionId: string | null;
}

export interface DriveFileMeta {
  id: string;
  name: string;
  mimeType?: string;
  parents?: string[];
  trashed?: boolean;
  size?: string;
  modifiedTime?: string;
}

export interface DriveChangeEntry {
  fileId: string;
  removed: boolean;
  file?: DriveFileMeta;
}

export interface DriveChangesPage {
  changes: DriveChangeEntry[];
  nextPageToken?: string;
  newStartPageToken?: string;
}

export interface SyncTransport {
  getAccountInfo(): Promise<DriveAccountInfo>;
  findOrCreateFolder(name: string, parentId?: string): Promise<DriveFileMeta>;
  generateFileId(): Promise<string>;
  uploadFile(input: {
    id?: string;
    name: string;
    parentId: string;
    mimeType?: string;
    body: Uint8Array;
  }): Promise<DriveFileMeta>;
  uploadResumableFile?(input: UploadResumableInput): Promise<DriveFileMeta>;
  updateFile(input: {
    fileId: string;
    mimeType?: string;
    body: Uint8Array;
  }): Promise<DriveFileMeta>;
  getFileMeta(fileId: string): Promise<DriveFileMeta | null>;
  listFiles(parentId: string): Promise<DriveFileMeta[]>;
  downloadFile(fileId: string): Promise<Uint8Array>;
  deleteFile(fileId: string): Promise<void>;
  getStartPageToken(): Promise<string>;
  listChanges(pageToken: string): Promise<DriveChangesPage>;
}

export class DriveApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "DriveApiError";
    this.status = status;
  }
}

function escapeDriveQueryLiteral(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

async function driveJson<T>(
  url: string,
  accessToken: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${accessToken}`);
  const response = await fetch(url, { ...init, headers });
  if (!response.ok) {
    let detail = `Drive API request failed (${response.status})`;
    try {
      const errBody = (await response.json()) as {
        error?: { message?: string };
      };
      if (errBody.error?.message) {
        detail = errBody.error.message;
      }
    } catch {
      // Keep default detail
    }
    throw new DriveApiError(response.status, detail);
  }
  return (await response.json()) as T;
}

export async function getDriveAccountInfo(
  accessToken: string,
): Promise<DriveAccountInfo> {
  const url = `${DRIVE_API_BASE}/about?fields=user(displayName,emailAddress,permissionId)`;
  const data = await driveJson<{
    user?: {
      displayName?: string;
      emailAddress?: string;
      permissionId?: string;
    };
  }>(url, accessToken);
  return {
    displayName: data.user?.displayName ?? null,
    emailAddress: data.user?.emailAddress ?? null,
    permissionId: data.user?.permissionId ?? null,
  };
}

export async function findOrCreateFolder(
  accessToken: string,
  name: string,
  parentId?: string,
): Promise<DriveFileMeta> {
  const escapedName = escapeDriveQueryLiteral(name);
  const clauses = [
    `mimeType='${FOLDER_MIME_TYPE}'`,
    `name='${escapedName}'`,
    "trashed=false",
  ];
  if (parentId) {
    clauses.push(`'${escapeDriveQueryLiteral(parentId)}' in parents`);
  } else {
    clauses.push("'root' in parents");
  }

  const searchParams = new URLSearchParams({
    q: clauses.join(" and "),
    spaces: "drive",
    fields: "files(id,name,mimeType,parents,modifiedTime)",
    orderBy: "createdTime asc",
    pageSize: "10",
  });

  const existing = await driveJson<{ files?: DriveFileMeta[] }>(
    `${DRIVE_API_BASE}/files?${searchParams.toString()}`,
    accessToken,
  );
  if (existing.files && existing.files.length > 0) {
    return existing.files[0];
  }

  const metadata: Record<string, unknown> = {
    name,
    mimeType: FOLDER_MIME_TYPE,
  };
  if (parentId) {
    metadata.parents = [parentId];
  }

  return driveJson<DriveFileMeta>(
    `${DRIVE_API_BASE}/files?fields=id,name,mimeType,parents,modifiedTime`,
    accessToken,
    {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(metadata),
    },
  );
}

export async function findOrCreateWorkspaceFolder(
  accessToken: string,
): Promise<DriveFileMeta> {
  return findOrCreateFolder(accessToken, WORKSPACE_FOLDER_NAME);
}

export async function generateFileId(accessToken: string): Promise<string> {
  const data = await driveJson<{ ids?: string[] }>(
    `${DRIVE_API_BASE}/files/generateIds?count=1&space=drive`,
    accessToken,
  );
  const id = data.ids?.[0];
  if (!id) {
    throw new DriveApiError(500, "Drive generateIds returned no ID");
  }
  return id;
}

function buildMultipartBody(
  boundary: string,
  metadata: Record<string, unknown>,
  mimeType: string,
  body: Uint8Array,
): Blob {
  const metaPart =
    `--${boundary}\r\n` +
    "Content-Type: application/json; charset=UTF-8\r\n\r\n" +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: ${mimeType}\r\n\r\n`;
  const closing = `\r\n--${boundary}--`;
  return new Blob([metaPart, new Uint8Array(body), closing], {
    type: `multipart/related; boundary=${boundary}`,
  });
}

export async function uploadFile(
  accessToken: string,
  input: {
    id?: string;
    name: string;
    parentId: string;
    mimeType?: string;
    body: Uint8Array;
  },
): Promise<DriveFileMeta> {
  const mimeType = input.mimeType ?? "application/octet-stream";
  const metadata: Record<string, unknown> = {
    name: input.name,
    parents: [input.parentId],
  };
  if (input.id) {
    metadata.id = input.id;
  }

  const boundary = `nbx_${crypto.randomUUID().replace(/-/g, "")}`;
  const multipart = buildMultipartBody(boundary, metadata, mimeType, input.body);

  const response = await fetch(
    `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,name,mimeType,parents,size,modifiedTime`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": `multipart/related; boundary=${boundary}`,
      },
      body: multipart,
    },
  );

  // Idempotent retry: if a pre-generated file ID was already created on an earlier
  // attempt whose response was lost, Drive returns 409 Conflict.
  if (response.status === 409 && input.id) {
    return driveJson<DriveFileMeta>(
      `${DRIVE_API_BASE}/files/${encodeURIComponent(input.id)}?fields=id,name,mimeType,parents,size,modifiedTime`,
      accessToken,
    );
  }

  if (!response.ok) {
    let detail = `Drive upload failed (${response.status})`;
    try {
      const errBody = (await response.json()) as {
        error?: { message?: string };
      };
      if (errBody.error?.message) {
        detail = errBody.error.message;
      }
    } catch {
      // Keep default detail
    }
    throw new DriveApiError(response.status, detail);
  }

  return (await response.json()) as DriveFileMeta;
}


function parseRangeEnd(rangeHeader: string | null): number {
  if (!rangeHeader) return 0;
  const match = /bytes=0-(\d+)/i.exec(rangeHeader);
  if (!match) return 0;
  return Number(match[1]) + 1;
}

export async function uploadFileResumable(
  accessToken: string,
  input: UploadResumableInput,
): Promise<DriveFileMeta> {
  const mimeType = input.mimeType ?? "application/octet-stream";
  const totalBytes = input.body.byteLength;
  const chunkSize = Math.max(
    256 * 1024,
    input.chunkSizeBytes ?? RESUMABLE_CHUNK_SIZE_BYTES,
  );

  let sessionUri = input.session?.sessionUri ?? "";
  let offset: number;

  const initiateSession = async (): Promise<string | DriveFileMeta> => {
    const metadata: Record<string, unknown> = {
      name: input.name,
      parents: [input.parentId],
    };
    if (input.id) {
      metadata.id = input.id;
    }
    const initRes = await fetch(
      `${DRIVE_UPLOAD_BASE}/files?uploadType=resumable&fields=id,name,mimeType,parents,size,modifiedTime`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json; charset=UTF-8",
          "X-Upload-Content-Type": mimeType,
          "X-Upload-Content-Length": String(totalBytes),
        },
        body: JSON.stringify(metadata),
      },
    );
    if (initRes.status === 409 && input.id) {
      return driveJson<DriveFileMeta>(
        `${DRIVE_API_BASE}/files/${encodeURIComponent(input.id)}?fields=id,name,mimeType,parents,size,modifiedTime`,
        accessToken,
      );
    }
    if (!initRes.ok) {
      throw new DriveApiError(
        initRes.status,
        `Drive resumable init failed (${initRes.status})`,
      );
    }
    const location = initRes.headers.get("Location");
    if (!location) {
      throw new DriveApiError(500, "Drive resumable init missing Location header");
    }
    return location;
  };

  if (!sessionUri) {
    const initiated = await initiateSession();
    if (typeof initiated !== "string") return initiated;
    sessionUri = initiated;
    offset = 0;
    input.onSessionUpdate?.({ sessionUri, offset });
  } else {
    // Query existing resumable session for last confirmed byte offset
    const statusRes = await fetch(sessionUri, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Range": `bytes */${totalBytes}`,
      },
    });
    if (statusRes.status === 200 || statusRes.status === 201) {
      return (await statusRes.json()) as DriveFileMeta;
    }
    if (statusRes.status === 308) {
      offset = parseRangeEnd(statusRes.headers.get("Range"));
      input.onSessionUpdate?.({ sessionUri, offset });
    } else if (statusRes.status === 404 || statusRes.status === 410) {
      // Session expired: start a fresh session with the same pre-generated file ID
      const initiated = await initiateSession();
      if (typeof initiated !== "string") return initiated;
      sessionUri = initiated;
      offset = 0;
      input.onSessionUpdate?.({ sessionUri, offset });
    } else if (statusRes.status === 409 && input.id) {
      return driveJson<DriveFileMeta>(
        `${DRIVE_API_BASE}/files/${encodeURIComponent(input.id)}?fields=id,name,mimeType,parents,size,modifiedTime`,
        accessToken,
      );
    } else {
      throw new DriveApiError(
        statusRes.status,
        `Drive resumable status check failed (${statusRes.status})`,
      );
    }
  }

  while (offset < totalBytes || totalBytes === 0) {
    const end = Math.min(offset + chunkSize, totalBytes);
    const chunk = input.body.subarray(offset, end);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": mimeType,
    };
    if (totalBytes > 0) {
      headers["Content-Range"] = `bytes ${offset}-${end - 1}/${totalBytes}`;
    }
    const res = await fetch(sessionUri, {
      method: "PUT",
      headers,
      body: new Blob([new Uint8Array(chunk)], { type: mimeType }),
    });
    if (res.status === 200 || res.status === 201) {
      return (await res.json()) as DriveFileMeta;
    }
    if (res.status === 308) {
      const confirmed = parseRangeEnd(res.headers.get("Range"));
      offset = confirmed > offset ? confirmed : end;
      input.onSessionUpdate?.({ sessionUri, offset });
      continue;
    }
    if (res.status === 409 && input.id) {
      return driveJson<DriveFileMeta>(
        `${DRIVE_API_BASE}/files/${encodeURIComponent(input.id)}?fields=id,name,mimeType,parents,size,modifiedTime`,
        accessToken,
      );
    }
    throw new DriveApiError(
      res.status,
      `Drive resumable chunk upload failed (${res.status})`,
    );
  }

  throw new DriveApiError(500, "Drive resumable upload ended without completion");
}

export async function updateFile(
  accessToken: string,
  input: {
    fileId: string;
    mimeType?: string;
    body: Uint8Array;
  },
): Promise<DriveFileMeta> {
  const mimeType = input.mimeType ?? "application/octet-stream";
  const response = await fetch(
    `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(input.fileId)}?uploadType=media&fields=id,name,mimeType,parents,size,modifiedTime`,
    {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": mimeType,
      },
      body: new Blob([new Uint8Array(input.body)], { type: mimeType }),
    },
  );
  if (!response.ok) {
    throw new DriveApiError(
      response.status,
      `Drive file update failed (${response.status})`,
    );
  }
  return (await response.json()) as DriveFileMeta;
}

export async function getFileMeta(
  accessToken: string,
  fileId: string,
): Promise<DriveFileMeta | null> {
  const response = await fetch(
    `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,parents,trashed,size,modifiedTime`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
    },
  );
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new DriveApiError(
      response.status,
      `Drive getFileMeta failed (${response.status})`,
    );
  }
  return (await response.json()) as DriveFileMeta;
}

export async function listFiles(
  accessToken: string,
  parentId: string,
): Promise<DriveFileMeta[]> {
  const all: DriveFileMeta[] = [];
  let pageToken: string | undefined;
  do {
    const params = new URLSearchParams({
      q: `'${escapeDriveQueryLiteral(parentId)}' in parents and trashed=false`,
      spaces: "drive",
      fields: "nextPageToken,files(id,name,mimeType,parents,size,modifiedTime)",
      orderBy: "createdTime asc",
      pageSize: "100",
    });
    if (pageToken) {
      params.set("pageToken", pageToken);
    }
    const data = await driveJson<{
      files?: DriveFileMeta[];
      nextPageToken?: string;
    }>(`${DRIVE_API_BASE}/files?${params.toString()}`, accessToken);
    if (data.files) {
      all.push(...data.files);
    }
    pageToken = data.nextPageToken;
  } while (pageToken);
  return all;
}

export async function downloadFile(
  accessToken: string,
  fileId: string,
): Promise<Uint8Array> {
  const response = await fetch(
    `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media`,
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
  );
  if (!response.ok) {
    throw new DriveApiError(
      response.status,
      `Drive download failed (${response.status})`,
    );
  }
  return new Uint8Array(await response.arrayBuffer());
}

export async function deleteFile(
  accessToken: string,
  fileId: string,
): Promise<void> {
  const response = await fetch(
    `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}`,
    {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
  );
  if (!response.ok && response.status !== 404) {
    throw new DriveApiError(
      response.status,
      `Drive delete failed (${response.status})`,
    );
  }
}

export async function getStartPageToken(
  accessToken: string,
): Promise<string> {
  const data = await driveJson<{ startPageToken?: string }>(
    `${DRIVE_API_BASE}/changes/startPageToken?spaces=drive`,
    accessToken,
  );
  if (!data.startPageToken) {
    throw new DriveApiError(500, "Drive changes.getStartPageToken returned empty token");
  }
  return data.startPageToken;
}

export async function listChanges(
  accessToken: string,
  pageToken: string,
): Promise<DriveChangesPage> {
  const params = new URLSearchParams({
    pageToken,
    spaces: "drive",
    includeItemsFromAllDrives: "false",
    fields:
      "nextPageToken,newStartPageToken,changes(fileId,removed,file(id,name,mimeType,parents,trashed,size,modifiedTime))",
    pageSize: "100",
  });
  const data = await driveJson<{
    changes?: DriveChangeEntry[];
    nextPageToken?: string;
    newStartPageToken?: string;
  }>(`${DRIVE_API_BASE}/changes?${params.toString()}`, accessToken);
  return {
    changes: data.changes ?? [],
    nextPageToken: data.nextPageToken,
    newStartPageToken: data.newStartPageToken,
  };
}

function isRetryableDriveError(err: unknown): boolean {
  if (!(err instanceof DriveApiError)) return false;
  if (err.status === 429 || err.status >= 500) return true;
  if (
    err.status === 403 &&
    /rate|limit|quota|userRateLimitExceeded/i.test(err.message)
  ) {
    return true;
  }
  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Production Google Drive SyncTransport with automatic 401 token refresh
 * retry and exponential backoff with jitter on 429 / 403 rate-limit / 5xx.
 */
export function createGoogleDriveTransport(
  getToken: (options?: { forceRefresh?: boolean }) => Promise<string>,
  options?: { maxRetries?: number; baseDelayMs?: number },
): SyncTransport {
  const maxRetries = options?.maxRetries ?? 3;
  const baseDelayMs = options?.baseDelayMs ?? 500;

  async function withRetry<T>(fn: (token: string) => Promise<T>): Promise<T> {
    let refreshedAfter401 = false;
    let attempt = 0;
    while (true) {
      const token = await getToken({ forceRefresh: refreshedAfter401 });
      try {
        return await fn(token);
      } catch (err) {
        if (err instanceof DriveApiError && err.status === 401 && !refreshedAfter401) {
          refreshedAfter401 = true;
          continue;
        }
        if (attempt < maxRetries && isRetryableDriveError(err)) {
          const jitter = Math.random() * 250;
          const delay = baseDelayMs * 2 ** attempt + jitter;
          attempt += 1;
          await sleep(delay);
          continue;
        }
        throw err;
      }
    }
  }

  return {
    getAccountInfo: () => withRetry((token) => getDriveAccountInfo(token)),
    findOrCreateFolder: (name, parentId) =>
      withRetry((token) => findOrCreateFolder(token, name, parentId)),
    generateFileId: () => withRetry((token) => generateFileId(token)),
    uploadFile: (input) =>
      withRetry((token) =>
        input.body.byteLength > RESUMABLE_UPLOAD_THRESHOLD_BYTES
          ? uploadFileResumable(token, input)
          : uploadFile(token, input),
      ),
    uploadResumableFile: (input) =>
      withRetry((token) => uploadFileResumable(token, input)),
    updateFile: (input) => withRetry((token) => updateFile(token, input)),
    getFileMeta: (fileId) => withRetry((token) => getFileMeta(token, fileId)),
    listFiles: (parentId) => withRetry((token) => listFiles(token, parentId)),
    downloadFile: (fileId) => withRetry((token) => downloadFile(token, fileId)),
    deleteFile: (fileId) => withRetry((token) => deleteFile(token, fileId)),
    getStartPageToken: () => withRetry((token) => getStartPageToken(token)),
    listChanges: (pageToken) =>
      withRetry((token) => listChanges(token, pageToken)),
  };
}
