import { describe, expect, it } from "vitest";
import {
  DEFAULT_PBKDF2_ITERATIONS,
  PIN_LENGTH,
  SCREEN_LOCK_SESSION_KEY,
  SCREEN_LOCK_STORAGE_KEY,
  ScreenLockStorageError,
  clearScreenLockRecord,
  clearSessionUnlocked,
  createScreenLockRecord,
  derivePinHash,
  isValidPin,
  markSessionUnlocked,
  parseScreenLockRecord,
  readScreenLockRecord,
  readSessionUnlocked,
  sanitizePinInput,
  verifyScreenLockPin,
  writeScreenLockRecord,
  type ScreenLockRecord,
  type StorageLike,
} from "./screen-lock";

function memoryStorage(): StorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

const TEST_ITERATIONS = 1_000;

describe("PIN validation and input helpers", () => {
  it("accepts exactly four ASCII digits", () => {
    expect(PIN_LENGTH).toBe(4);
    expect(isValidPin("0000")).toBe(true);
    expect(isValidPin("1234")).toBe(true);
    for (const value of ["", "123", "12345", "12a4", " 123", "١٢٣٤"]) {
      expect(isValidPin(value)).toBe(false);
    }
  });

  it("sanitizes controlled PIN input to digits capped at four", () => {
    expect(sanitizePinInput("12a3b4")).toBe("1234");
    expect(sanitizePinInput("12-34-56")).toBe("1234");
    expect(sanitizePinInput("abc")).toBe("");
    expect(sanitizePinInput("9")).toBe("9");
  });
});

describe("PBKDF2 screen-lock records", () => {
  it("rejects invalid PINs when creating a record", async () => {
    await expect(
      createScreenLockRecord("12", { iterations: TEST_ITERATIONS }),
    ).rejects.toThrow(/4 digits/);
    await expect(
      createScreenLockRecord("12a4", { iterations: TEST_ITERATIONS }),
    ).rejects.toThrow(/4 digits/);
  });

  it("creates salted records that verify the right PIN only", async () => {
    const record = await createScreenLockRecord("4821", {
      iterations: TEST_ITERATIONS,
    });
    expect(record.v).toBe(1);
    expect(record.iterations).toBe(TEST_ITERATIONS);
    expect(record.saltB64).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(record.hashB64).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(atob(record.saltB64)).toHaveLength(16);
    expect(atob(record.hashB64)).toHaveLength(32);

    expect(await verifyScreenLockPin(record, "4821")).toBe(true);
    expect(await verifyScreenLockPin(record, "4822")).toBe(false);
    expect(await verifyScreenLockPin(record, "482")).toBe(false);
    expect(await verifyScreenLockPin(record, "48210")).toBe(false);
  });

  it("salts every record so the same PIN yields different hashes", async () => {
    const first = await createScreenLockRecord("1111", {
      iterations: TEST_ITERATIONS,
    });
    const second = await createScreenLockRecord("1111", {
      iterations: TEST_ITERATIONS,
    });
    expect(first.saltB64).not.toBe(second.saltB64);
    expect(first.hashB64).not.toBe(second.hashB64);
    expect(await verifyScreenLockPin(second, "1111")).toBe(true);
  });

  it("uses a strong iteration count for new records by default", async () => {
    const record = await createScreenLockRecord("2468", {
      iterations: TEST_ITERATIONS,
    });
    expect(record.iterations).toBe(TEST_ITERATIONS);
    expect(DEFAULT_PBKDF2_ITERATIONS).toBeGreaterThanOrEqual(100_000);
    // Derivation is deterministic for the same salt/iterations/PIN.
    const salt = Uint8Array.from(atob(record.saltB64), (char) =>
      char.charCodeAt(0),
    );
    const derived = await derivePinHash(
      "2468",
      salt,
      TEST_ITERATIONS,
    );
    let binary = "";
    for (const byte of derived) binary += String.fromCharCode(byte);
    expect(btoa(binary)).toBe(record.hashB64);
  });

  it("rejects tampered or malformed records without throwing", async () => {
    const record = await createScreenLockRecord("1357", {
      iterations: TEST_ITERATIONS,
    });
    const tamperedHash = `${record.hashB64.slice(0, -4)}AAAA`;
    expect(
      await verifyScreenLockPin({ ...record, hashB64: tamperedHash }, "1357"),
    ).toBe(false);
    expect(
      await verifyScreenLockPin({ ...record, saltB64: "not base64!" }, "1357"),
    ).toBe(false);
  });

  it("parses valid records and rejects malformed ones", async () => {
    const record = await createScreenLockRecord("8642", {
      iterations: TEST_ITERATIONS,
    });
    const raw = JSON.stringify(record);
    expect(parseScreenLockRecord(raw)).toEqual(record);

    const invalid: Array<string | null | undefined> = [
      null,
      undefined,
      "",
      "   ",
      "{",
      "true",
      JSON.stringify({ ...record, v: 2 }),
      JSON.stringify({ ...record, v: "1" }),
      JSON.stringify({ ...record, iterations: 10 }),
      JSON.stringify({ ...record, iterations: 20_000_000 }),
      JSON.stringify({ ...record, iterations: 1_500.5 }),
      JSON.stringify({ ...record, iterations: "1000" }),
      JSON.stringify({ ...record, saltB64: "AAAA" }),
      JSON.stringify({ ...record, hashB64: btoa("too short") }),
      JSON.stringify({ ...record, saltB64: "!!!!" }),
      JSON.stringify({ ...record, hashB64: 123 }),
    ];
    for (const value of invalid) {
      expect(parseScreenLockRecord(value), String(value)).toBeNull();
    }
  });
});

describe("screen-lock storage and per-tab session flag", () => {
  it("persists and clears the lock record", async () => {
    const storage = memoryStorage();
    expect(readScreenLockRecord(storage)).toBeNull();

    const record = await createScreenLockRecord("9753", {
      iterations: TEST_ITERATIONS,
    });
    writeScreenLockRecord(record, storage);
    expect(storage.map.has(SCREEN_LOCK_STORAGE_KEY)).toBe(true);
    expect(readScreenLockRecord(storage)).toEqual(record);

    clearScreenLockRecord(storage);
    expect(storage.map.has(SCREEN_LOCK_STORAGE_KEY)).toBe(false);
    expect(readScreenLockRecord(storage)).toBeNull();
  });

  it("treats corrupt or missing storage as unlocked", () => {
    const storage = memoryStorage();
    storage.map.set(SCREEN_LOCK_STORAGE_KEY, "{bad");
    expect(readScreenLockRecord(storage)).toBeNull();
    expect(readScreenLockRecord(null)).toBeNull();
  });

  it("tracks the per-tab unlocked flag in session storage", () => {
    const session = memoryStorage();
    expect(readSessionUnlocked(session)).toBe(false);
    markSessionUnlocked(session);
    expect(session.map.get(SCREEN_LOCK_SESSION_KEY)).toBe("1");
    expect(readSessionUnlocked(session)).toBe(true);
    clearSessionUnlocked(session);
    expect(readSessionUnlocked(session)).toBe(false);
    expect(readSessionUnlocked(null)).toBe(false);
  });

  it("surfaces storage failures instead of silently claiming success", () => {
    const failing: StorageLike = {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => {
        throw new Error("quota");
      },
    };
    const record: ScreenLockRecord = {
      v: 1,
      saltB64: "AAAAAAAAAAAAAAAAAAAAAA==",
      hashB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      iterations: TEST_ITERATIONS,
    };
    expect(() => writeScreenLockRecord(record, failing)).toThrow(
      ScreenLockStorageError,
    );
    expect(() => clearScreenLockRecord(failing)).toThrow(
      ScreenLockStorageError,
    );
    expect(() => writeScreenLockRecord(record, null)).toThrow(
      ScreenLockStorageError,
    );
    expect(() => clearScreenLockRecord(null)).toThrow(ScreenLockStorageError);
  });

  it("falls back to the browser stores when no storage is passed", () => {
    // Node has no window, so the browser-store helpers resolve to null and
    // read helpers fail closed.
    expect(readScreenLockRecord()).toBeNull();
    expect(readSessionUnlocked()).toBe(false);
  });
});
