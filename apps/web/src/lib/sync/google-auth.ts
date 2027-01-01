export type SyncAuthErrorCode =
  | "not_configured"
  | "no_session"
  | "invalid_grant"
  | "invalid_cookie"
  | "forbidden_origin"
  | "upstream_error"
  | "network"
  | "unknown";

export class SyncAuthError extends Error {
  readonly code: SyncAuthErrorCode;

  constructor(code: SyncAuthErrorCode, message?: string) {
    super(message ?? code);
    this.name = "SyncAuthError";
    this.code = code;
  }
}

interface CachedAccessToken {
  accessToken: string;
  expiresAt: number;
}

const CSRF_HEADER_NAME = "X-NanoboardX";
const CSRF_HEADER_VALUE = "1";
const EXPIRY_BUFFER_MS = 60_000;

let cachedToken: CachedAccessToken | null = null;
let inFlightTokenRequest: Promise<string> | null = null;

export function connectGoogleDrive(): void {
  window.location.assign("/api/auth/google/start");
}

export function clearCachedAccessToken(): void {
  cachedToken = null;
}

async function fetchFreshAccessToken(): Promise<string> {
  let response: Response;
  try {
    response = await fetch("/api/auth/google/token", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        [CSRF_HEADER_NAME]: CSRF_HEADER_VALUE,
      },
    });
  } catch {
    throw new SyncAuthError("network", "Could not reach /api/auth/google/token");
  }

  const contentType = response.headers.get("Content-Type") ?? "";
  if (response.status === 404 || !contentType.includes("application/json")) {
    throw new SyncAuthError(
      "not_configured",
      "Sync backend endpoints are not available on this host.",
    );
  }

  let body: {
    access_token?: string;
    expires_in?: number;
    error?: string;
    reason?: string;
    message?: string;
  };
  try {
    body = (await response.json()) as typeof body;
  } catch {
    throw new SyncAuthError("unknown", "Invalid JSON from token endpoint.");
  }

  if (!response.ok) {
    const detail = body.reason ?? body.message ?? body.error;
    if (response.status === 503 && body.error === "not_configured") {
      throw new SyncAuthError("not_configured", detail);
    }
    if (response.status === 401) {
      cachedToken = null;
      if (body.error === "invalid_grant") {
        throw new SyncAuthError("invalid_grant", detail);
      }
      if (body.error === "invalid_cookie") {
        throw new SyncAuthError("invalid_cookie", detail);
      }
      throw new SyncAuthError("no_session", detail);
    }
    if (response.status === 403) {
      throw new SyncAuthError("forbidden_origin", detail);
    }
    if (response.status >= 500) {
      throw new SyncAuthError("upstream_error", detail);
    }
    throw new SyncAuthError("unknown", detail);
  }

  if (!body.access_token) {
    throw new SyncAuthError("unknown", "Token endpoint returned no access token.");
  }

  const expiresInSec =
    typeof body.expires_in === "number" && body.expires_in > 0
      ? body.expires_in
      : 3600;
  cachedToken = {
    accessToken: body.access_token,
    expiresAt: Date.now() + expiresInSec * 1000,
  };
  return body.access_token;
}

export async function getAccessToken(options?: {
  forceRefresh?: boolean;
}): Promise<string> {
  if (
    !options?.forceRefresh &&
    cachedToken &&
    Date.now() < cachedToken.expiresAt - EXPIRY_BUFFER_MS
  ) {
    return cachedToken.accessToken;
  }

  if (!inFlightTokenRequest) {
    inFlightTokenRequest = fetchFreshAccessToken().finally(() => {
      inFlightTokenRequest = null;
    });
  }
  return inFlightTokenRequest;
}

export async function disconnectGoogleDrive(): Promise<{
  disconnected: boolean;
  revoked: boolean;
}> {
  cachedToken = null;
  let response: Response;
  try {
    response = await fetch("/api/auth/google/disconnect", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        [CSRF_HEADER_NAME]: CSRF_HEADER_VALUE,
      },
    });
  } catch {
    throw new SyncAuthError(
      "network",
      "Could not reach /api/auth/google/disconnect",
    );
  }

  const contentType = response.headers.get("Content-Type") ?? "";
  if (response.status === 404 || !contentType.includes("application/json")) {
    throw new SyncAuthError("not_configured", "Sync backend is not available.");
  }

  const body = (await response.json()) as {
    disconnected?: boolean;
    revoked?: boolean;
    error?: string;
    message?: string;
  };
  if (!response.ok) {
    if (response.status === 503 && body.error === "not_configured") {
      throw new SyncAuthError("not_configured", body.message);
    }
    throw new SyncAuthError("unknown", body.message ?? body.error);
  }

  return {
    disconnected: Boolean(body.disconnected),
    revoked: Boolean(body.revoked),
  };
}
