export interface EncryptedSyncEnvelope {
  v: 1;
  alg: "AES-256-GCM";
  iv: string;
  aad?: string;
  ct: string;
}

export type NbxFileFormat =
  | "nanoboard-x-workspace"
  | "nanoboard-x-device"
  | "nanoboard-x-sync-batch"
  | "nanoboard-x-snapshot"
  | "nanoboard-x-attachment";

export interface NbxEncryptedEnvelope {
  format: NbxFileFormat;
  version: 1;
  keyVersion: number;
  encryption: {
    algorithm: "AES-256-GCM";
    iv: string;
  };
  ciphertext: string;
}

const KEY_BYTES = 32;
const IV_BYTES = 12;
const ATTACHMENT_KEY_INFO = "nbx-attachment-id";
// Phase 1 stores a device-local test key so encrypted Drive round-trips can be
// verified independently of the Phase 3 workspace sync key.
const LOCAL_TEST_KEY_STORAGE = "nbx.sync.phase1.localTestKey";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

export function base64UrlToBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const normalized = base64url.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4;
  const padded = pad === 0 ? normalized : normalized + "=".repeat(4 - pad);
  return base64ToBytes(padded);
}

export function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

function toBufferSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(bytes);
}

export function generateWorkspaceKeyBytes(): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(KEY_BYTES));
}

export async function importWorkspaceKey(
  rawBytes: Uint8Array,
): Promise<CryptoKey> {
  if (rawBytes.length !== KEY_BYTES) {
    throw new Error(`Workspace key must be ${KEY_BYTES} bytes`);
  }
  return crypto.subtle.importKey(
    "raw",
    toBufferSource(rawBytes),
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/**
 * Derives the workspace-scoped attachment HMAC key (K_att) via HKDF-SHA256.
 * Per design Section 2, K_att is derived once from the initial WorkspaceKey
 * and carried forward across key rotations so attachment HMAC names stay stable.
 */
export async function deriveAttachmentKey(
  workspaceKeyRaw: Uint8Array,
): Promise<{ key: CryptoKey; raw: Uint8Array<ArrayBuffer> }> {
  if (workspaceKeyRaw.length !== KEY_BYTES) {
    throw new Error(`Workspace key must be ${KEY_BYTES} bytes`);
  }
  const hkdfBase = await crypto.subtle.importKey(
    "raw",
    toBufferSource(workspaceKeyRaw),
    "HKDF",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(32),
      info: toBufferSource(encoder.encode(ATTACHMENT_KEY_INFO)),
    },
    hkdfBase,
    256,
  );
  const raw = new Uint8Array(bits);
  const key = await importAttachmentHmacKey(raw);
  return { key, raw };
}

export async function importAttachmentHmacKey(
  rawBytes: Uint8Array,
): Promise<CryptoKey> {
  if (rawBytes.length !== KEY_BYTES) {
    throw new Error(`Attachment HMAC key must be ${KEY_BYTES} bytes`);
  }
  return crypto.subtle.importKey(
    "raw",
    toBufferSource(rawBytes),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export async function computeAttachmentHmacId(
  attachmentKey: CryptoKey,
  plaintext: Uint8Array,
): Promise<string> {
  const sig = await crypto.subtle.sign(
    "HMAC",
    attachmentKey,
    toBufferSource(plaintext),
  );
  return bytesToHex(new Uint8Array(sig));
}

export async function getOrCreateLocalTestKey(): Promise<CryptoKey> {
  const existing = window.localStorage.getItem(LOCAL_TEST_KEY_STORAGE);
  if (existing) {
    try {
      const raw = base64ToBytes(existing);
      if (raw.length === KEY_BYTES) {
        return await importWorkspaceKey(raw);
      }
    } catch {
      // Regenerate below if corrupted
    }
  }
  const fresh = generateWorkspaceKeyBytes();
  window.localStorage.setItem(LOCAL_TEST_KEY_STORAGE, bytesToBase64(fresh));
  return importWorkspaceKey(fresh);
}

export async function encryptBytes(
  plaintext: Uint8Array,
  key: CryptoKey,
  aad?: string,
): Promise<EncryptedSyncEnvelope> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const params: AesGcmParams = aad
    ? { name: "AES-GCM", iv, additionalData: toBufferSource(encoder.encode(aad)) }
    : { name: "AES-GCM", iv };

  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(params, key, toBufferSource(plaintext)),
  );

  const envelope: EncryptedSyncEnvelope = {
    v: 1,
    alg: "AES-256-GCM",
    iv: bytesToBase64(iv),
    ct: bytesToBase64(ciphertext),
  };
  if (aad !== undefined) {
    envelope.aad = aad;
  }
  return envelope;
}

export async function decryptBytes(
  envelope: EncryptedSyncEnvelope,
  key: CryptoKey,
  expectedAad?: string,
): Promise<Uint8Array> {
  if (
    !envelope ||
    envelope.v !== 1 ||
    envelope.alg !== "AES-256-GCM" ||
    typeof envelope.iv !== "string" ||
    typeof envelope.ct !== "string"
  ) {
    throw new Error("Invalid encrypted sync envelope");
  }
  if (expectedAad !== undefined && envelope.aad !== expectedAad) {
    throw new Error("Envelope AAD does not match expected target");
  }

  const iv = base64ToBytes(envelope.iv);
  if (iv.length !== IV_BYTES) {
    throw new Error("Invalid IV length in encrypted sync envelope");
  }
  const ciphertext = base64ToBytes(envelope.ct);
  const aadToUse = expectedAad ?? envelope.aad;
  const params: AesGcmParams =
    aadToUse !== undefined
      ? {
          name: "AES-GCM",
          iv,
          additionalData: toBufferSource(encoder.encode(aadToUse)),
        }
      : { name: "AES-GCM", iv };

  const plaintext = await crypto.subtle.decrypt(params, key, ciphertext);
  return new Uint8Array(plaintext);
}

export async function encryptJson(
  value: unknown,
  key: CryptoKey,
  aad?: string,
): Promise<Uint8Array> {
  const plaintext = encoder.encode(JSON.stringify(value));
  const envelope = await encryptBytes(plaintext, key, aad);
  return encoder.encode(JSON.stringify(envelope));
}

export async function decryptJson<T>(
  bytes: Uint8Array,
  key: CryptoKey,
  expectedAad?: string,
): Promise<T> {
  const envelope = JSON.parse(decoder.decode(bytes)) as EncryptedSyncEnvelope;
  const plaintext = await decryptBytes(envelope, key, expectedAad);
  return JSON.parse(decoder.decode(plaintext)) as T;
}

function canonicalNbxAad(
  format: NbxFileFormat,
  version: 1,
  keyVersion: number,
): Uint8Array<ArrayBuffer> {
  return toBufferSource(
    encoder.encode(JSON.stringify({ format, version, keyVersion })),
  );
}

/**
 * Encrypts a JSON payload into the design-spec .nbx envelope format, binding
 * the plaintext header (format, version, keyVersion) as AES-256-GCM AAD so
 * header tampering fails authentication.
 */
export async function encryptNbxJson(
  format: NbxFileFormat,
  keyVersion: number,
  payload: unknown,
  key: CryptoKey,
): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const aad = canonicalNbxAad(format, 1, keyVersion);
  const plaintext = toBufferSource(encoder.encode(JSON.stringify(payload)));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: aad },
      key,
      plaintext,
    ),
  );
  const envelope: NbxEncryptedEnvelope = {
    format,
    version: 1,
    keyVersion,
    encryption: {
      algorithm: "AES-256-GCM",
      iv: bytesToBase64(iv),
    },
    ciphertext: bytesToBase64(ciphertext),
  };
  return encoder.encode(JSON.stringify(envelope));
}

export async function decryptNbxJson<T>(
  bytes: Uint8Array,
  expectedFormat: NbxFileFormat,
  key: CryptoKey,
): Promise<{ header: Pick<NbxEncryptedEnvelope, "format" | "version" | "keyVersion">; payload: T }> {
  let envelope: NbxEncryptedEnvelope;
  try {
    envelope = JSON.parse(decoder.decode(bytes)) as NbxEncryptedEnvelope;
  } catch {
    throw new Error("Invalid .nbx file: not valid JSON");
  }
  if (
    !envelope ||
    envelope.format !== expectedFormat ||
    envelope.version !== 1 ||
    typeof envelope.keyVersion !== "number" ||
    !Number.isInteger(envelope.keyVersion) ||
    envelope.keyVersion < 1 ||
    envelope.encryption?.algorithm !== "AES-256-GCM" ||
    typeof envelope.encryption.iv !== "string" ||
    typeof envelope.ciphertext !== "string"
  ) {
    throw new Error(`Invalid .nbx envelope for format "${expectedFormat}"`);
  }

  const iv = base64ToBytes(envelope.encryption.iv);
  if (iv.length !== IV_BYTES) {
    throw new Error("Invalid IV length in .nbx envelope");
  }
  const ciphertext = base64ToBytes(envelope.ciphertext);
  const aad = canonicalNbxAad(envelope.format, 1, envelope.keyVersion);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv, additionalData: aad },
    key,
    ciphertext,
  );
  const payload = JSON.parse(decoder.decode(plaintext)) as T;
  return {
    header: {
      format: envelope.format,
      version: envelope.version,
      keyVersion: envelope.keyVersion,
    },
    payload,
  };
}
