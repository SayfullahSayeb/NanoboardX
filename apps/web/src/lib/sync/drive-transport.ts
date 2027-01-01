const DRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3";
const FOLDER_MIME_TYPE = "application/vnd.google-apps.folder";
export const WORKSPACE_FOLDER_NAME = "NanoboardX";

export interface DriveAccountInfo {
  displayName: string | null;
  emailAddress: string | null;
  permissionId: string | null;
}

export interface DriveFileMeta {
  id: string;
  name: string;
  size?: string;
  modifiedTime?: string;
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
    fields: "files(id,name,modifiedTime)",
    pageSize: "5",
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
    `${DRIVE_API_BASE}/files?fields=id,name,modifiedTime`,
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
    `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,name,size,modifiedTime`,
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
      `${DRIVE_API_BASE}/files/${encodeURIComponent(input.id)}?fields=id,name,size,modifiedTime`,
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

export async function listFiles(
  accessToken: string,
  parentId: string,
): Promise<DriveFileMeta[]> {
  const params = new URLSearchParams({
    q: `'${escapeDriveQueryLiteral(parentId)}' in parents and trashed=false`,
    spaces: "drive",
    fields: "files(id,name,size,modifiedTime)",
    orderBy: "modifiedTime desc",
    pageSize: "50",
  });
  const data = await driveJson<{ files?: DriveFileMeta[] }>(
    `${DRIVE_API_BASE}/files?${params.toString()}`,
    accessToken,
  );
  return data.files ?? [];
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
