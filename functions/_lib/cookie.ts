import type { GoogleAuthEnv } from "./types";

export const OAUTH_STATE_COOKIE = "nbx_oauth_state";
export const REFRESH_TOKEN_COOKIE = "nbx_gdrive_rt";
export const AUTH_COOKIE_PATH = "/api/auth/google";
export const OAUTH_STATE_MAX_AGE_SEC = 600; // 10 minutes
export const REFRESH_TOKEN_MAX_AGE_SEC = 15_552_000; // 180 days

const IV_BYTES = 12;
const KEY_BYTES = 32;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function base64UrlToBytes(input: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) {
    throw new Error("Invalid base64url encoding");
  }
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function decodeBase64Key(rawKey: string): Uint8Array<ArrayBuffer> {
  const normalized = rawKey.trim().replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  if (bytes.length !== KEY_BYTES) {
    throw new Error(`COOKIE_ENC_KEY must decode to ${KEY_BYTES} bytes`);
  }
  return bytes;
}

async function importAesKey(
  rawKey: string,
  usage: "encrypt" | "decrypt",
): Promise<CryptoKey> {
  const keyBytes = decodeBase64Key(rawKey);
  return crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}

export async function encryptCookieValue(
  payload: unknown,
  cookieName: string,
  env: GoogleAuthEnv,
): Promise<string> {
  if (!env.COOKIE_ENC_KEY) {
    throw new Error("COOKIE_ENC_KEY is not configured");
  }
  const kid = (env.COOKIE_ENC_KEY_ID || "k1").trim();
  const key = await importAesKey(env.COOKIE_ENC_KEY, "encrypt");
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const plaintext = encoder.encode(JSON.stringify(payload));
  const additionalData = encoder.encode(`${cookieName}:${kid}`);

  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData },
      key,
      plaintext,
    ),
  );

  return `${kid}.${bytesToBase64Url(iv)}.${bytesToBase64Url(ciphertext)}`;
}

export async function decryptCookieValue<T>(
  rawValue: string,
  cookieName: string,
  env: GoogleAuthEnv,
): Promise<{ data: T; kid: string; usedPrevKey: boolean }> {
  const parts = rawValue.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new Error("Malformed encrypted cookie");
  }
  const [kid, ivB64, ctB64] = parts;
  const iv = base64UrlToBytes(ivB64);
  if (iv.length !== IV_BYTES) {
    throw new Error("Invalid IV length");
  }
  const ciphertext = base64UrlToBytes(ctB64);
  const additionalData = encoder.encode(`${cookieName}:${kid}`);

  const candidates: Array<{ raw: string; expectedKid: string; isPrev: boolean }> = [];
  if (env.COOKIE_ENC_KEY) {
    candidates.push({
      raw: env.COOKIE_ENC_KEY,
      expectedKid: (env.COOKIE_ENC_KEY_ID || "k1").trim(),
      isPrev: false,
    });
  }
  if (env.COOKIE_ENC_KEY_PREV) {
    candidates.push({
      raw: env.COOKIE_ENC_KEY_PREV,
      expectedKid: (env.COOKIE_ENC_KEY_PREV_ID || "k0").trim(),
      isPrev: true,
    });
  }
  if (candidates.length === 0) {
    throw new Error("COOKIE_ENC_KEY is not configured");
  }

  // Try matching kid first, then fallback keys (supports rotation even if kid labels were omitted).
  candidates.sort((a, b) => {
    const aMatch = a.expectedKid === kid ? 0 : 1;
    const bMatch = b.expectedKid === kid ? 0 : 1;
    return aMatch - bMatch;
  });

  for (const candidate of candidates) {
    try {
      const key = await importAesKey(candidate.raw, "decrypt");
      const plainBuffer = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv, additionalData },
        key,
        ciphertext,
      );
      const data = JSON.parse(decoder.decode(plainBuffer)) as T;
      return { data, kid, usedPrevKey: candidate.isPrev };
    } catch {
      // Try next candidate key
    }
  }

  throw new Error("Unable to decrypt cookie");
}

export function parseCookies(cookieHeader: string | null): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;

  for (const pair of cookieHeader.split(";")) {
    const idx = pair.indexOf("=");
    if (idx <= 0) continue;
    const name = pair.slice(0, idx).trim();
    const value = pair.slice(idx + 1).trim();
    if (name) {
      result[name] = value;
    }
  }
  return result;
}

export interface CookieOptions {
  path?: string;
  maxAge?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
}

export function serializeCookie(
  name: string,
  value: string,
  options: CookieOptions = {},
): string {
  const segments = [`${name}=${value}`];
  if (options.path) segments.push(`Path=${options.path}`);
  if (typeof options.maxAge === "number") {
    segments.push(`Max-Age=${Math.max(0, Math.floor(options.maxAge))}`);
  }
  if (options.httpOnly !== false) segments.push("HttpOnly");
  if (options.secure) segments.push("Secure");
  if (options.sameSite) segments.push(`SameSite=${options.sameSite}`);
  return segments.join("; ");
}

export function clearCookieHeader(
  name: string,
  secure: boolean,
  sameSite: "Strict" | "Lax" = "Strict",
): string {
  return serializeCookie(name, "", {
    path: AUTH_COOKIE_PATH,
    maxAge: 0,
    httpOnly: true,
    secure,
    sameSite,
  });
}

/**
 * Always sets Secure on HTTPS deployments (Cloudflare Pages production & preview).
 * Omits Secure only on plain HTTP (e.g. local `wrangler pages dev` on http://localhost:8788)
 * so local end-to-end testing works over loopback HTTP.
 */
export function isHttpsRequest(request: Request): boolean {
  try {
    return new URL(request.url).protocol === "https:";
  } catch {
    return true;
  }
}
