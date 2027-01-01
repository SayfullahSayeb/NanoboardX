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
  | "nanoboard-x-attachment"
  | "nanoboard-x-revocation"
  | "nanoboard-x-auto-backup";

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

export function peekNbxEnvelopeKeyVersion(bytes: Uint8Array): number | null {
  try {
    const parsed = JSON.parse(decoder.decode(bytes)) as Partial<NbxEncryptedEnvelope>;
    if (
      typeof parsed.keyVersion === "number" &&
      Number.isInteger(parsed.keyVersion) &&
      parsed.keyVersion >= 1
    ) {
      return parsed.keyVersion;
    }
    return null;
  } catch {
    return null;
  }
}

// Binary attachment envelope: 4-byte big-endian header length + UTF-8 JSON header + raw AES-GCM ciphertext
// Avoids 33% base64 bloat for large (>5 MB) binary attachments while still binding the header as AAD.
export interface NbxBinaryHeader {
  format: "nanoboard-x-attachment";
  version: 1;
  keyVersion: number;
  hmacId: string;
  iv: string;
}

export async function encryptNbxBinary(
  plaintext: Uint8Array,
  hmacId: string,
  keyVersion: number,
  key: CryptoKey,
): Promise<Uint8Array<ArrayBuffer>> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const header: NbxBinaryHeader = {
    format: "nanoboard-x-attachment",
    version: 1,
    keyVersion,
    hmacId,
    iv: bytesToBase64(iv),
  };
  const headerBytes = encoder.encode(JSON.stringify(header));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: toBufferSource(headerBytes) },
      key,
      toBufferSource(plaintext),
    ),
  );
  const out = new Uint8Array(4 + headerBytes.byteLength + ciphertext.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, headerBytes.byteLength, false);
  out.set(headerBytes, 4);
  out.set(ciphertext, 4 + headerBytes.byteLength);
  return out;
}

export function peekNbxBinaryHeader(bytes: Uint8Array): NbxBinaryHeader | null {
  if (bytes.byteLength < 8) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLen = view.getUint32(0, false);
  if (headerLen === 0 || 4 + headerLen >= bytes.byteLength) return null;
  try {
    const header = JSON.parse(
      decoder.decode(bytes.subarray(4, 4 + headerLen)),
    ) as NbxBinaryHeader;
    if (
      header.format === "nanoboard-x-attachment" &&
      header.version === 1 &&
      typeof header.keyVersion === "number" &&
      typeof header.hmacId === "string" &&
      typeof header.iv === "string"
    ) {
      return header;
    }
    return null;
  } catch {
    return null;
  }
}

export async function decryptNbxBinary(
  bytes: Uint8Array,
  expectedHmacId: string,
  resolveKey: (keyVersion: number) => Promise<CryptoKey | null> | CryptoKey | null,
): Promise<{ header: NbxBinaryHeader; plaintext: Uint8Array<ArrayBuffer> }> {
  if (bytes.byteLength < 8) {
    throw new Error("Invalid encrypted attachment: too short");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLen = view.getUint32(0, false);
  if (headerLen === 0 || 4 + headerLen >= bytes.byteLength) {
    throw new Error("Invalid encrypted attachment header length");
  }
  const headerBytes = bytes.subarray(4, 4 + headerLen);
  let header: NbxBinaryHeader;
  try {
    header = JSON.parse(decoder.decode(headerBytes)) as NbxBinaryHeader;
  } catch {
    throw new Error("Invalid encrypted attachment header JSON");
  }
  if (
    header.format !== "nanoboard-x-attachment" ||
    header.version !== 1 ||
    !Number.isInteger(header.keyVersion) ||
    header.keyVersion < 1 ||
    header.hmacId !== expectedHmacId
  ) {
    throw new Error("Attachment header validation failed");
  }
  const key = await resolveKey(header.keyVersion);
  if (!key) {
    throw new Error(`Missing workspace key for keyVersion ${header.keyVersion}`);
  }
  const iv = base64ToBytes(header.iv);
  if (iv.length !== IV_BYTES) {
    throw new Error("Invalid IV length in attachment header");
  }
  const ciphertext = bytes.subarray(4 + headerLen);
  const plaintext = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: toBufferSource(headerBytes) },
      key,
      toBufferSource(ciphertext),
    ),
  );
  return { header, plaintext };
}

// --- ECDH P-256 + HKDF + HMAC primitives for QR Pairing & Key Rotation ---

export async function generateEcdhKeyPair(
  extractable = false,
): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    extractable,
    ["deriveBits"],
  );
}

export async function exportEcdhPublicKey(publicKey: CryptoKey): Promise<string> {
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", publicKey));
  return bytesToBase64Url(raw);
}

export async function importEcdhPublicKey(
  encoded: string,
): Promise<CryptoKey> {
  const raw = base64UrlToBytes(encoded);
  return crypto.subtle.importKey(
    "raw",
    toBufferSource(raw),
    { name: "ECDH", namedCurve: "P-256" },
    true,
    [],
  );
}

export async function deriveEcdhSharedBits(
  privateKey: CryptoKey,
  peerPublicKey: CryptoKey,
): Promise<Uint8Array<ArrayBuffer>> {
  const bits = await crypto.subtle.deriveBits(
    { name: "ECDH", public: peerPublicKey },
    privateKey,
    256,
  );
  return new Uint8Array(bits);
}

export async function hkdfDeriveBytes(
  secret: Uint8Array,
  info: string,
  lengthBytes: number,
  salt?: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const baseKey = await crypto.subtle.importKey(
    "raw",
    toBufferSource(secret),
    "HKDF",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: salt ? toBufferSource(salt) : new Uint8Array(32),
      info: toBufferSource(encoder.encode(info)),
    },
    baseKey,
    lengthBytes * 8,
  );
  return new Uint8Array(bits);
}

export async function hmacSha256(
  rawKey: Uint8Array,
  message: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    toBufferSource(rawKey),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    toBufferSource(encoder.encode(message)),
  );
  return bytesToBase64Url(new Uint8Array(sig));
}

export async function verifyHmacSha256(
  rawKey: Uint8Array,
  message: string,
  expectedBase64Url: string,
): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    "raw",
    toBufferSource(rawKey),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  try {
    const sig = base64UrlToBytes(expectedBase64Url);
    return await crypto.subtle.verify(
      "HMAC",
      key,
      toBufferSource(sig),
      toBufferSource(encoder.encode(message)),
    );
  } catch {
    return false;
  }
}

export interface EcdhWrappedPayload {
  ephemeralPubKey: string;
  iv: string;
  ciphertext: string;
}

/**
 * Encrypts a JSON payload to a recipient's P-256 ECDH public key using an
 * ephemeral sender keypair + HKDF-SHA256 + AES-256-GCM.
 */
export async function wrapJsonForEcdhRecipient(
  recipientPubKeyEncoded: string,
  payload: unknown,
  aad: string,
): Promise<EcdhWrappedPayload> {
  const recipientPub = await importEcdhPublicKey(recipientPubKeyEncoded);
  const eph = await generateEcdhKeyPair(false);
  const ephPubEncoded = await exportEcdhPublicKey(eph.publicKey);
  const shared = await deriveEcdhSharedBits(eph.privateKey, recipientPub);
  const wrapKeyBytes = await hkdfDeriveBytes(
    shared,
    `nbx-device-wrap|${ephPubEncoded}|${recipientPubKeyEncoded}|${aad}`,
    32,
  );
  const wrapKey = await importWorkspaceKey(wrapKeyBytes);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: toBufferSource(encoder.encode(aad)) },
      wrapKey,
      toBufferSource(encoder.encode(JSON.stringify(payload))),
    ),
  );
  return {
    ephemeralPubKey: ephPubEncoded,
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(ct),
  };
}

export async function unwrapJsonFromEcdhSender<T>(
  recipientPrivateKey: CryptoKey,
  recipientPubKeyEncoded: string,
  wrapped: EcdhWrappedPayload,
  aad: string,
): Promise<T> {
  const senderPub = await importEcdhPublicKey(wrapped.ephemeralPubKey);
  const shared = await deriveEcdhSharedBits(recipientPrivateKey, senderPub);
  const wrapKeyBytes = await hkdfDeriveBytes(
    shared,
    `nbx-device-wrap|${wrapped.ephemeralPubKey}|${recipientPubKeyEncoded}|${aad}`,
    32,
  );
  const wrapKey = await importWorkspaceKey(wrapKeyBytes);
  const iv = base64ToBytes(wrapped.iv);
  const ct = base64ToBytes(wrapped.ciphertext);
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv, additionalData: toBufferSource(encoder.encode(aad)) },
    wrapKey,
    toBufferSource(ct),
  );
  return JSON.parse(decoder.decode(pt)) as T;
}
