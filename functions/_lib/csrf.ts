import type { GoogleAuthEnv } from "./types";

export const CSRF_HEADER_NAME = "X-NanoboardX";
export const CSRF_HEADER_VALUE = "1";

export function jsonNoStore(
  body: Record<string, unknown>,
  status = 200,
  extraHeaders?: HeadersInit,
): Response {
  const headers = new Headers(extraHeaders);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("Pragma", "no-cache");
  return new Response(JSON.stringify(body), { status, headers });
}

export function parseAllowedOrigins(raw?: string): Set<string> {
  const origins = new Set<string>();
  if (!raw) return origins;
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        origins.add(parsed.origin);
      }
    } catch {
      // Ignore malformed entries
    }
  }
  return origins;
}

export function isGoogleAuthConfigured(env: GoogleAuthEnv): boolean {
  return Boolean(
    env.GOOGLE_CLIENT_ID?.trim() &&
      env.GOOGLE_CLIENT_SECRET?.trim() &&
      env.COOKIE_ENC_KEY?.trim() &&
      parseAllowedOrigins(env.ALLOWED_ORIGINS).size > 0,
  );
}

export function isOriginAllowed(origin: string, env: GoogleAuthEnv): boolean {
  return parseAllowedOrigins(env.ALLOWED_ORIGINS).has(origin);
}

/**
 * Verifies CSRF protection for POST endpoints (/token, /disconnect):
 * 1. Custom header `X-NanoboardX: 1` must be present (blocks simple cross-site form posts).
 * 2. Deployment secrets + ALLOWED_ORIGINS must be configured (else 503 not_configured).
 * 3. `Origin` header must be present, in ALLOWED_ORIGINS, and match the request URL's origin.
 */
export function verifyPostCsrf(
  request: Request,
  env: GoogleAuthEnv,
): Response | null {
  if (request.headers.get(CSRF_HEADER_NAME) !== CSRF_HEADER_VALUE) {
    return jsonNoStore(
      {
        error: "missing_csrf_header",
        message: "Missing required CSRF header.",
      },
      403,
    );
  }

  if (!isGoogleAuthConfigured(env)) {
    return jsonNoStore(
      {
        error: "not_configured",
        message: "Google Drive sync is not configured on this deployment yet.",
      },
      503,
    );
  }

  const origin = request.headers.get("Origin");
  if (!origin || !isOriginAllowed(origin, env)) {
    return jsonNoStore(
      {
        error: "forbidden_origin",
        message: "Request origin is not allowed.",
      },
      403,
    );
  }

  let requestOrigin: string;
  try {
    requestOrigin = new URL(request.url).origin;
  } catch {
    return jsonNoStore({ error: "invalid_request" }, 400);
  }

  if (origin !== requestOrigin) {
    return jsonNoStore(
      {
        error: "origin_mismatch",
        message: "Request origin does not match target origin.",
      },
      403,
    );
  }

  return null;
}
