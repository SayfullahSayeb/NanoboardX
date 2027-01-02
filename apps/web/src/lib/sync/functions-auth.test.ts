import { describe, expect, it } from "vitest";
import {
  OAUTH_STATE_COOKIE,
  REFRESH_TOKEN_COOKIE,
  decryptCookieValue,
  encryptCookieValue,
  parseCookies,
  serializeCookie,
} from "../../../../../functions/_lib/cookie";
import {
  CSRF_HEADER_NAME,
  CSRF_HEADER_VALUE,
  isGoogleAuthConfigured,
  isOriginAllowed,
  verifyPostCsrf,
} from "../../../../../functions/_lib/csrf";
import {
  computeCodeChallenge,
  generateRandomBase64Url,
  timingSafeEqual,
} from "../../../../../functions/_lib/pkce";
import type { GoogleAuthEnv } from "../../../../../functions/_lib/types";

function makeRandomBase64Key(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function makeEnv(overrides: Partial<GoogleAuthEnv> = {}): GoogleAuthEnv {
  return {
    GOOGLE_CLIENT_ID: "test-client-id.apps.googleusercontent.com",
    GOOGLE_CLIENT_SECRET: "test-client-secret",
    COOKIE_ENC_KEY: makeRandomBase64Key(),
    ALLOWED_ORIGINS: "https://nanoboardx.pages.dev,http://localhost:8788",
    ...overrides,
  };
}

describe("Pages Functions cookie encryption & rotation", () => {
  it("encrypts and decrypts payloads with versioned kid", async () => {
    const env = makeEnv({ COOKIE_ENC_KEY_ID: "k2" });
    const sealed = await encryptCookieValue(
      { refresh_token: "1//fake-rt", issued_at: 12345 },
      REFRESH_TOKEN_COOKIE,
      env,
    );
    expect(sealed.startsWith("k2.")).toBe(true);
    expect(sealed).not.toContain("fake-rt");

    const res = await decryptCookieValue<{
      refresh_token: string;
      issued_at: number;
    }>(sealed, REFRESH_TOKEN_COOKIE, env);
    expect(res.kid).toBe("k2");
    expect(res.usedPrevKey).toBe(false);
    expect(res.data.refresh_token).toBe("1//fake-rt");
  });

  it("supports zero-downtime key rotation via COOKIE_ENC_KEY_PREV", async () => {
    const oldKey = makeRandomBase64Key();
    const newKey = makeRandomBase64Key();
    const oldEnv = makeEnv({ COOKIE_ENC_KEY: oldKey, COOKIE_ENC_KEY_ID: "k1" });
    const sealed = await encryptCookieValue(
      { refresh_token: "1//rotated" },
      REFRESH_TOKEN_COOKIE,
      oldEnv,
    );

    const rotatedEnv = makeEnv({
      COOKIE_ENC_KEY: newKey,
      COOKIE_ENC_KEY_ID: "k2",
      COOKIE_ENC_KEY_PREV: oldKey,
      COOKIE_ENC_KEY_PREV_ID: "k1",
    });

    const res = await decryptCookieValue<{ refresh_token: string }>(
      sealed,
      REFRESH_TOKEN_COOKIE,
      rotatedEnv,
    );
    expect(res.usedPrevKey).toBe(true);
    expect(res.data.refresh_token).toBe("1//rotated");
  });

  it("prevents cross-cookie replay via AAD binding", async () => {
    const env = makeEnv();
    const sealedState = await encryptCookieValue(
      { state: "abc" },
      OAUTH_STATE_COOKIE,
      env,
    );
    await expect(
      decryptCookieValue(sealedState, REFRESH_TOKEN_COOKIE, env),
    ).rejects.toThrow();
  });

  it("parses and serializes cookie headers cleanly", () => {
    const header = serializeCookie(REFRESH_TOKEN_COOKIE, "k1.iv.ct", {
      path: "/api/auth/google",
      maxAge: 3600,
      httpOnly: true,
      secure: true,
      sameSite: "Strict",
    });
    expect(header).toContain("nbx_gdrive_rt=k1.iv.ct");
    expect(header).toContain("HttpOnly");
    expect(header).toContain("Secure");
    expect(header).toContain("SameSite=Strict");
    expect(header).toContain("Path=/api/auth/google");

    const parsed = parseCookies("foo=bar; nbx_gdrive_rt=k1.iv.ct; other=1=2");
    expect(parsed.foo).toBe("bar");
    expect(parsed[REFRESH_TOKEN_COOKIE]).toBe("k1.iv.ct");
    expect(parsed.other).toBe("1=2");
  });
});

describe("PKCE & state helpers", () => {
  it("matches RFC 7636 S256 test vector", async () => {
    // RFC 7636 Appendix B
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const expected = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
    expect(await computeCodeChallenge(verifier)).toBe(expected);
  });

  it("generates URL-safe random tokens and compares in constant time", () => {
    const a = generateRandomBase64Url(32);
    const b = generateRandomBase64Url(32);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
    expect(timingSafeEqual(a, a)).toBe(true);
    expect(timingSafeEqual(a, b)).toBe(false);
    expect(timingSafeEqual("short", "longer")).toBe(false);
  });
});

describe("CSRF & origin allowlist checks", () => {
  it("rejects missing custom CSRF header with 403", async () => {
    const env = makeEnv();
    const req = new Request(
      "https://nanoboardx.pages.dev/app/api/auth/google/token",
      {
        method: "POST",
        headers: { Origin: "https://nanoboardx.pages.dev" },
      },
    );
    const res = verifyPostCsrf(req, env);
    expect(res?.status).toBe(403);
  });

  it("returns 503 not_configured when secrets are missing", async () => {
    const env: GoogleAuthEnv = {};
    expect(isGoogleAuthConfigured(env)).toBe(false);
    const req = new Request(
      "https://nanoboardx.pages.dev/app/api/auth/google/token",
      {
        method: "POST",
        headers: {
          Origin: "https://nanoboardx.pages.dev",
          [CSRF_HEADER_NAME]: CSRF_HEADER_VALUE,
        },
      },
    );
    const res = verifyPostCsrf(req, env);
    expect(res?.status).toBe(503);
    const body = (await res?.json()) as { error: string };
    expect(body.error).toBe("not_configured");
  });

  it("rejects disallowed Origin and origin mismatch with 403", () => {
    const env = makeEnv();
    expect(isOriginAllowed("https://nanoboardx.pages.dev", env)).toBe(true);
    expect(isOriginAllowed("https://evil.example", env)).toBe(false);

    const badOriginReq = new Request(
      "https://nanoboardx.pages.dev/app/api/auth/google/token",
      {
        method: "POST",
        headers: {
          Origin: "https://evil.example",
          [CSRF_HEADER_NAME]: CSRF_HEADER_VALUE,
        },
      },
    );
    expect(verifyPostCsrf(badOriginReq, env)?.status).toBe(403);

    const mismatchReq = new Request(
      "https://nanoboardx.pages.dev/app/api/auth/google/token",
      {
        method: "POST",
        headers: {
          Origin: "http://localhost:8788",
          [CSRF_HEADER_NAME]: CSRF_HEADER_VALUE,
        },
      },
    );
    expect(verifyPostCsrf(mismatchReq, env)?.status).toBe(403);
  });

  it("allows valid POST with matching allowed Origin and CSRF header", () => {
    const env = makeEnv();
    const okReq = new Request(
      "https://nanoboardx.pages.dev/app/api/auth/google/token",
      {
        method: "POST",
        headers: {
          Origin: "https://nanoboardx.pages.dev",
          [CSRF_HEADER_NAME]: CSRF_HEADER_VALUE,
        },
      },
    );
    expect(verifyPostCsrf(okReq, env)).toBeNull();
  });
});
