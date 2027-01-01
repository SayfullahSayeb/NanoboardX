import {
  AUTH_COOKIE_PATH,
  OAUTH_STATE_COOKIE,
  OAUTH_STATE_MAX_AGE_SEC,
  encryptCookieValue,
  isHttpsRequest,
  serializeCookie,
} from "../../../_lib/cookie";
import {
  isGoogleAuthConfigured,
  isOriginAllowed,
  jsonNoStore,
} from "../../../_lib/csrf";
import {
  computeCodeChallenge,
  generateRandomBase64Url,
} from "../../../_lib/pkce";
import type { PagesHandler } from "../../../_lib/types";

export interface OAuthStatePayload {
  state: string;
  code_verifier: string;
  redirect_uri: string;
  created_at: number;
}

const GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";

export const onRequestGet: PagesHandler = async ({ request, env }) => {
  if (!isGoogleAuthConfigured(env)) {
    return new Response(null, {
      status: 302,
      headers: {
        Location: "/?sync=error&reason=not_configured",
        "Cache-Control": "no-store",
      },
    });
  }

  const requestOrigin = new URL(request.url).origin;
  if (!isOriginAllowed(requestOrigin, env)) {
    return jsonNoStore(
      {
        error: "forbidden_origin",
        message: "This origin is not allowed for Google OAuth.",
      },
      403,
    );
  }

  const state = generateRandomBase64Url(32);
  const codeVerifier = generateRandomBase64Url(32);
  const codeChallenge = await computeCodeChallenge(codeVerifier);
  const redirectUri = `${requestOrigin}/api/auth/google/callback`;

  const statePayload: OAuthStatePayload = {
    state,
    code_verifier: codeVerifier,
    redirect_uri: redirectUri,
    created_at: Date.now(),
  };

  let sealedState: string;
  try {
    sealedState = await encryptCookieValue(
      statePayload,
      OAUTH_STATE_COOKIE,
      env,
    );
  } catch {
    return new Response(null, {
      status: 302,
      headers: {
        Location: "/?sync=error&reason=server_config",
        "Cache-Control": "no-store",
      },
    });
  }

  // prompt=consent is required because NanoboardX stores no server-side token database:
  // each device needs Google to issue a fresh refresh_token when connecting, including
  // when a user reconnects after clearing cookies or pairing an additional device.
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID!.trim(),
    redirect_uri: redirectUri,
    response_type: "code",
    scope: DRIVE_FILE_SCOPE,
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });

  const cookie = serializeCookie(OAUTH_STATE_COOKIE, sealedState, {
    path: AUTH_COOKIE_PATH,
    maxAge: OAUTH_STATE_MAX_AGE_SEC,
    httpOnly: true,
    secure: isHttpsRequest(request),
    sameSite: "Lax",
  });

  const headers = new Headers();
  headers.set("Location", `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`);
  headers.set("Set-Cookie", cookie);
  headers.set("Cache-Control", "no-store");

  return new Response(null, { status: 302, headers });
};
