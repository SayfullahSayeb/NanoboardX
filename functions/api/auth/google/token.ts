import {
  AUTH_COOKIE_PATH,
  REFRESH_TOKEN_COOKIE,
  REFRESH_TOKEN_MAX_AGE_SEC,
  clearCookieHeader,
  decryptCookieValue,
  encryptCookieValue,
  isHttpsRequest,
  parseCookies,
  serializeCookie,
} from "../../../_lib/cookie";
import { jsonNoStore, verifyPostCsrf } from "../../../_lib/csrf";
import type { PagesHandler } from "../../../_lib/types";
import type { RefreshTokenCookiePayload } from "./callback";

const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";

export const onRequestPost: PagesHandler = async ({ request, env }) => {
  const csrfError = verifyPostCsrf(request, env);
  if (csrfError) return csrfError;

  const secure = isHttpsRequest(request);
  const cookies = parseCookies(request.headers.get("Cookie"));
  const sealedRt = cookies[REFRESH_TOKEN_COOKIE];

  if (!sealedRt) {
    return jsonNoStore({ error: "no_session" }, 401);
  }

  let refreshToken: string;
  let usedPrevKey = false;
  try {
    const decrypted = await decryptCookieValue<RefreshTokenCookiePayload>(
      sealedRt,
      REFRESH_TOKEN_COOKIE,
      env,
    );
    if (!decrypted.data?.refresh_token) {
      throw new Error("Empty refresh token");
    }
    refreshToken = decrypted.data.refresh_token;
    usedPrevKey = decrypted.usedPrevKey;
  } catch {
    return jsonNoStore(
      {
        error: "invalid_cookie",
        reason: "Stored Google session is unreadable. Please reconnect.",
      },
      401,
      { "Set-Cookie": clearCookieHeader(REFRESH_TOKEN_COOKIE, secure, "Strict") },
    );
  }

  let googleRes: Response;
  try {
    googleRes = await fetch(GOOGLE_TOKEN_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        client_id: env.GOOGLE_CLIENT_ID!.trim(),
        client_secret: env.GOOGLE_CLIENT_SECRET!.trim(),
        refresh_token: refreshToken,
        grant_type: "refresh_token",
      }),
    });
  } catch {
    return jsonNoStore(
      { error: "upstream_unreachable", reason: "Could not reach Google OAuth." },
      502,
    );
  }

  let googleBody: {
    access_token?: string;
    expires_in?: number;
    token_type?: string;
    refresh_token?: string;
    error?: string;
  };
  try {
    googleBody = (await googleRes.json()) as typeof googleBody;
  } catch {
    return jsonNoStore({ error: "upstream_error" }, 502);
  }

  if (!googleRes.ok || !googleBody.access_token) {
    if (googleBody.error === "invalid_grant") {
      return jsonNoStore(
        {
          error: "invalid_grant",
          reason: "Google session expired or was revoked. Please reconnect.",
        },
        401,
        {
          "Set-Cookie": clearCookieHeader(REFRESH_TOKEN_COOKIE, secure, "Strict"),
        },
      );
    }
    return jsonNoStore(
      {
        error: "upstream_error",
        reason: "Google could not refresh the access token.",
      },
      502,
    );
  }

  const headers = new Headers();
  // Re-seal cookie if Google rotated the refresh token or if decrypted with COOKIE_ENC_KEY_PREV.
  const nextRefreshToken = googleBody.refresh_token || refreshToken;
  if (googleBody.refresh_token || usedPrevKey) {
    try {
      const resealed = await encryptCookieValue(
        { refresh_token: nextRefreshToken, issued_at: Date.now() },
        REFRESH_TOKEN_COOKIE,
        env,
      );
      headers.set(
        "Set-Cookie",
        serializeCookie(REFRESH_TOKEN_COOKIE, resealed, {
          path: AUTH_COOKIE_PATH,
          maxAge: REFRESH_TOKEN_MAX_AGE_SEC,
          httpOnly: true,
          secure,
          sameSite: "Strict",
        }),
      );
    } catch {
      // Non-fatal: still return the freshly minted access token
    }
  }

  return jsonNoStore(
    {
      access_token: googleBody.access_token,
      expires_in: typeof googleBody.expires_in === "number" ? googleBody.expires_in : 3600,
      token_type: googleBody.token_type || "Bearer",
    },
    200,
    headers,
  );
};
