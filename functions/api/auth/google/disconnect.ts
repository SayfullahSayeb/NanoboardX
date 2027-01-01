import {
  REFRESH_TOKEN_COOKIE,
  clearCookieHeader,
  decryptCookieValue,
  isHttpsRequest,
  parseCookies,
} from "../../../_lib/cookie";
import { jsonNoStore, verifyPostCsrf } from "../../../_lib/csrf";
import type { PagesHandler } from "../../../_lib/types";
import type { RefreshTokenCookiePayload } from "./callback";

const GOOGLE_REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";

export const onRequestPost: PagesHandler = async ({ request, env }) => {
  const csrfError = verifyPostCsrf(request, env);
  if (csrfError) return csrfError;

  const secure = isHttpsRequest(request);
  const cookies = parseCookies(request.headers.get("Cookie"));
  const sealedRt = cookies[REFRESH_TOKEN_COOKIE];

  let revoked = false;
  if (sealedRt) {
    try {
      const decrypted = await decryptCookieValue<RefreshTokenCookiePayload>(
        sealedRt,
        REFRESH_TOKEN_COOKIE,
        env,
      );
      if (decrypted.data?.refresh_token) {
        const revokeRes = await fetch(GOOGLE_REVOKE_ENDPOINT, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            token: decrypted.data.refresh_token,
          }),
        });
        revoked = revokeRes.ok;
      }
    } catch {
      // Best-effort revocation; always clear the local session cookie.
    }
  }

  return jsonNoStore(
    { disconnected: true, revoked },
    200,
    {
      "Set-Cookie": clearCookieHeader(REFRESH_TOKEN_COOKIE, secure, "Strict"),
    },
  );
};
