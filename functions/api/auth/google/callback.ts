import {
  AUTH_COOKIE_PATH,
  OAUTH_STATE_COOKIE,
  OAUTH_STATE_MAX_AGE_SEC,
  REFRESH_TOKEN_COOKIE,
  REFRESH_TOKEN_MAX_AGE_SEC,
  clearCookieHeader,
  decryptCookieValue,
  encryptCookieValue,
  isHttpsRequest,
  parseCookies,
  serializeCookie,
} from "../../../_lib/cookie";
import {
  isGoogleAuthConfigured,
  isOriginAllowed,
  jsonNoStore,
} from "../../../_lib/csrf";
import { timingSafeEqual } from "../../../_lib/pkce";
import type { PagesHandler } from "../../../_lib/types";
import type { OAuthStatePayload } from "./start";

export interface RefreshTokenCookiePayload {
  refresh_token: string;
  issued_at: number;
}

const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";

function redirectClearingState(location: string, secure: boolean): Response {
  const headers = new Headers();
  headers.set("Location", location);
  headers.set("Cache-Control", "no-store");
  headers.append("Set-Cookie", clearCookieHeader(OAUTH_STATE_COOKIE, secure, "Lax"));
  return new Response(null, { status: 302, headers });
}

export const onRequestGet: PagesHandler = async ({ request, env }) => {
  const secure = isHttpsRequest(request);

  if (!isGoogleAuthConfigured(env)) {
    return redirectClearingState("/?sync=error&reason=not_configured", secure);
  }

  const url = new URL(request.url);
  const requestOrigin = url.origin;
  if (!isOriginAllowed(requestOrigin, env)) {
    return jsonNoStore(
      {
        error: "forbidden_origin",
        message: "This origin is not allowed for Google OAuth.",
      },
      403,
    );
  }

  const oauthError = url.searchParams.get("error");
  if (oauthError) {
    const safeReason =
      oauthError === "access_denied" ? "access_denied" : "oauth_error";
    return redirectClearingState(`/?sync=error&reason=${safeReason}`, secure);
  }

  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const cookies = parseCookies(request.headers.get("Cookie"));
  const sealedState = cookies[OAUTH_STATE_COOKIE];

  if (!code || !state || !sealedState) {
    return redirectClearingState("/?sync=error&reason=invalid_state", secure);
  }

  let statePayload: OAuthStatePayload;
  try {
    const decrypted = await decryptCookieValue<OAuthStatePayload>(
      sealedState,
      OAUTH_STATE_COOKIE,
      env,
    );
    statePayload = decrypted.data;
  } catch {
    return redirectClearingState("/?sync=error&reason=invalid_state", secure);
  }

  const expectedRedirectUri = `${requestOrigin}/api/auth/google/callback`;
  const ageMs = Date.now() - statePayload.created_at;
  if (
    !statePayload.state ||
    !statePayload.code_verifier ||
    !timingSafeEqual(state, statePayload.state) ||
    statePayload.redirect_uri !== expectedRedirectUri ||
    ageMs < 0 ||
    ageMs > OAUTH_STATE_MAX_AGE_SEC * 1000
  ) {
    return redirectClearingState("/?sync=error&reason=invalid_state", secure);
  }

  let tokenResponse: Response;
  try {
    tokenResponse = await fetch(GOOGLE_TOKEN_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        client_id: env.GOOGLE_CLIENT_ID!.trim(),
        client_secret: env.GOOGLE_CLIENT_SECRET!.trim(),
        code,
        code_verifier: statePayload.code_verifier,
        grant_type: "authorization_code",
        redirect_uri: expectedRedirectUri,
      }),
    });
  } catch {
    return redirectClearingState("/?sync=error&reason=token_exchange_failed", secure);
  }

  if (!tokenResponse.ok) {
    return redirectClearingState("/?sync=error&reason=token_exchange_failed", secure);
  }

  let tokenBody: { refresh_token?: string };
  try {
    tokenBody = (await tokenResponse.json()) as { refresh_token?: string };
  } catch {
    return redirectClearingState("/?sync=error&reason=token_exchange_failed", secure);
  }

  if (!tokenBody.refresh_token) {
    return redirectClearingState("/?sync=error&reason=missing_refresh_token", secure);
  }

  const rtPayload: RefreshTokenCookiePayload = {
    refresh_token: tokenBody.refresh_token,
    issued_at: Date.now(),
  };

  let sealedRt: string;
  try {
    sealedRt = await encryptCookieValue(rtPayload, REFRESH_TOKEN_COOKIE, env);
  } catch {
    return redirectClearingState("/?sync=error&reason=server_config", secure);
  }

  const headers = new Headers();
  headers.set("Location", "/?sync=connected");
  headers.set("Cache-Control", "no-store");
  headers.append("Set-Cookie", clearCookieHeader(OAUTH_STATE_COOKIE, secure, "Lax"));
  headers.append(
    "Set-Cookie",
    serializeCookie(REFRESH_TOKEN_COOKIE, sealedRt, {
      path: AUTH_COOKIE_PATH,
      maxAge: REFRESH_TOKEN_MAX_AGE_SEC,
      httpOnly: true,
      secure,
      sameSite: "Strict",
    }),
  );

  return new Response(null, { status: 302, headers });
};
