export interface EncryptedSyncEnvelope {
  v: 1;
  alg: "AES-256-GCM";
  iv: string;
  aad?: string;
  ct: string;
}

const KEY_BYTES = 32;
const IV_BYTES = 12;
// Phase 1 stores a device-local test key so encrypted Drive round-trips can be
// verified before Phase 2 introduces non-extractable IndexedDB keys, QR pairing,
// and recovery passphrases.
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
