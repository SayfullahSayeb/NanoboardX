export interface GoogleAuthEnv {
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Base64-encoded 32-byte key for AES-256-GCM cookie encryption. */
  COOKIE_ENC_KEY?: string;
  /** Optional key ID label for rotation (defaults to "k1"). */
  COOKIE_ENC_KEY_ID?: string;
  /** Optional previous 32-byte base64 key accepted during zero-downtime rotation. */
  COOKIE_ENC_KEY_PREV?: string;
  /** Optional key ID label for the previous key (defaults to "k0"). */
  COOKIE_ENC_KEY_PREV_ID?: string;
  /** Comma-separated allowlist of origins, e.g. "https://nanoboardx.pages.dev". */
  ALLOWED_ORIGINS?: string;
}

export interface PagesEventContext<Env = GoogleAuthEnv> {
  request: Request;
  env: Env;
  params: Record<string, string | string[]>;
  next: (input?: Request | string, init?: RequestInit) => Promise<Response>;
  waitUntil: (promise: Promise<unknown>) => void;
}

export type PagesHandler<Env = GoogleAuthEnv> = (
  context: PagesEventContext<Env>,
) => Response | Promise<Response>;
