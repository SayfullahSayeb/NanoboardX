/**
 * Local-only screen lock primitives.
 *
 * A 4-digit PIN gates the workspace per browser tab: the PIN itself is never
 * stored — only a random salt and a PBKDF2-SHA256 digest live in
 * localStorage, while a tiny sessionStorage flag records that the current
 * tab has been unlocked. Closing the tab (or choosing "Lock now") drops the
 * flag so the next visit asks for the PIN again. There is no recovery
 * server; forgetting the PIN means clearing site data or restoring a backup.
 *
 * Kept DOM-free (Web Crypto + Storage interfaces only) so the plain Node
 * harness covers every function directly.
 */

export const SCREEN_LOCK_STORAGE_KEY = "nanoboard-x-screen-lock";
export const SCREEN_LOCK_SESSION_KEY = "nanoboard-x-screen-lock-session";
export const PIN_LENGTH = 4;

/** PBKDF2-HMAC-SHA256 iterations for newly created records. */
export const DEFAULT_PBKDF2_ITERATIONS = 210_000;
const MIN_PBKDF2_ITERATIONS = 1_000;
const MAX_PBKDF2_ITERATIONS = 10_000_000;
const SALT_BYTES = 16;
const HASH_BYTES = 32;

export interface ScreenLockRecord {
  v: 1;
  saltB64: string;
  hashB64: string;
  iterations: number;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Web Crypto is missing (insecure context) so the lock cannot be used. */
export class ScreenLockUnavailableError extends Error {
  constructor() {
    super("Screen lock requires a secure context with Web Crypto support.");
    this.name = "ScreenLockUnavailableError";
  }
}

/** The browser refused to persist or remove the lock record. */
export class ScreenLockStorageError extends Error {
  constructor() {
    super("Screen lock settings could not be saved in this browser.");
    this.name = "ScreenLockStorageError";
  }
}

/** True for exactly four ASCII digits. */
export function isValidPin(value: string): boolean {
  return new RegExp(`^\\d{${PIN_LENGTH}}$`).test(value);
}

/** Keep only digits, capped at PIN_LENGTH; for controlled PIN inputs. */
export function sanitizePinInput(value: string): string {
  return value.replace(/\D/g, "").slice(0, PIN_LENGTH);
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) {
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return difference === 0;
}

function subtleCrypto(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new ScreenLockUnavailableError();
  return subtle;
}

/**
 * Derive the 256-bit PIN digest with PBKDF2-HMAC-SHA256. Throws
 * ScreenLockUnavailableError when Web Crypto is not available.
 */
export async function derivePinHash(
  pin: string,
  salt: Uint8Array,
  iterations: number,
): Promise<Uint8Array> {
  const subtle = subtleCrypto();
  const keyMaterial = await subtle.importKey(
    "raw",
    new TextEncoder().encode(pin),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const saltCopy = Uint8Array.from(salt);
  const bits = await subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: saltCopy,
      iterations,
    },
    keyMaterial,
    256,
  );
  return new Uint8Array(bits);
}

/** Generate a fresh random salt + digest record for a new PIN. */
export async function createScreenLockRecord(
  pin: string,
  options: { iterations?: number } = {},
): Promise<ScreenLockRecord> {
  if (!isValidPin(pin)) {
    throw new Error(`PIN must be exactly ${PIN_LENGTH} digits.`);
  }
  const iterations = options.iterations ?? DEFAULT_PBKDF2_ITERATIONS;
  const salt = new Uint8Array(SALT_BYTES);
  globalThis.crypto.getRandomValues(salt);
  const hash = await derivePinHash(pin, salt, iterations);
  return {
    v: 1,
    saltB64: bytesToBase64(salt),
    hashB64: bytesToBase64(hash),
    iterations,
  };
}

/** Constant-time check of a PIN against a stored record. */
export async function verifyScreenLockPin(
  record: ScreenLockRecord,
  pin: string,
): Promise<boolean> {
  if (!isValidPin(pin)) return false;
  let salt: Uint8Array;
  let expected: Uint8Array;
  try {
    salt = base64ToBytes(record.saltB64);
    expected = base64ToBytes(record.hashB64);
  } catch {
    return false;
  }
  if (salt.length !== SALT_BYTES || expected.length !== HASH_BYTES) {
    return false;
  }
  try {
    const actual = await derivePinHash(pin, salt, record.iterations);
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/** Validate a raw stored string as a well-formed lock record. */
export function parseScreenLockRecord(
  raw: string | null | undefined,
): ScreenLockRecord | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    if (
      record.v !== 1 ||
      typeof record.saltB64 !== "string" ||
      typeof record.hashB64 !== "string" ||
      typeof record.iterations !== "number"
    ) {
      return null;
    }
    if (
      !Number.isInteger(record.iterations) ||
      record.iterations < MIN_PBKDF2_ITERATIONS ||
      record.iterations > MAX_PBKDF2_ITERATIONS
    ) {
      return null;
    }
    const salt = base64ToBytes(record.saltB64);
    const hash = base64ToBytes(record.hashB64);
    if (salt.length !== SALT_BYTES || hash.length !== HASH_BYTES) return null;
    return {
      v: 1,
      saltB64: record.saltB64,
      hashB64: record.hashB64,
      iterations: record.iterations,
    };
  } catch {
    return null;
  }
}

export function getBrowserLocalStorage(): StorageLike | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function getBrowserSessionStorage(): StorageLike | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

export function readScreenLockRecord(
  storage: StorageLike | null = getBrowserLocalStorage(),
): ScreenLockRecord | null {
  if (!storage) return null;
  try {
    return parseScreenLockRecord(storage.getItem(SCREEN_LOCK_STORAGE_KEY));
  } catch {
    return null;
  }
}

export function writeScreenLockRecord(
  record: ScreenLockRecord,
  storage: StorageLike | null = getBrowserLocalStorage(),
): void {
  if (!storage) throw new ScreenLockStorageError();
  try {
    storage.setItem(SCREEN_LOCK_STORAGE_KEY, JSON.stringify(record));
  } catch {
    throw new ScreenLockStorageError();
  }
}

export function clearScreenLockRecord(
  storage: StorageLike | null = getBrowserLocalStorage(),
): void {
  if (!storage) throw new ScreenLockStorageError();
  try {
    storage.removeItem(SCREEN_LOCK_STORAGE_KEY);
  } catch {
    throw new ScreenLockStorageError();
  }
}

/** Whether this browser tab currently holds an unlocked session. */
export function readSessionUnlocked(
  storage: StorageLike | null = getBrowserSessionStorage(),
): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(SCREEN_LOCK_SESSION_KEY) === "1";
  } catch {
    return false;
  }
}

export function markSessionUnlocked(
  storage: StorageLike | null = getBrowserSessionStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(SCREEN_LOCK_SESSION_KEY, "1");
  } catch {
    // Session storage unavailable: unlocking still works for this page view,
    // it just won't survive a reload.
  }
}

export function clearSessionUnlocked(
  storage: StorageLike | null = getBrowserSessionStorage(),
): void {
  if (!storage) return;
  try {
    storage.removeItem(SCREEN_LOCK_SESSION_KEY);
  } catch {
    // Nothing else to clear.
  }
}
