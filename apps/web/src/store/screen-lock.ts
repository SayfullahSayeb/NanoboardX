import { create } from "zustand";
import {
  clearScreenLockRecord,
  clearSessionUnlocked,
  createScreenLockRecord,
  isValidPin,
  markSessionUnlocked,
  readScreenLockRecord,
  readSessionUnlocked,
  verifyScreenLockPin,
  writeScreenLockRecord,
} from "@/lib/screen-lock";

interface ScreenLockStore {
  /** Whether a PIN record exists in this browser. */
  enabled: boolean;
  /** Whether the app must show the lock screen right now. */
  locked: boolean;
  /** Create a record for `pin` and unlock the current tab. */
  enable: (pin: string) => Promise<void>;
  /** Verify `pin`, then remove the lock. Returns false on a wrong PIN. */
  disable: (pin: string) => Promise<boolean>;
  /** Verify the current PIN and replace it. Returns false on a wrong PIN. */
  changePin: (currentPin: string, newPin: string) => Promise<boolean>;
  /** Verify a PIN without changing lock state (settings dialog checks). */
  checkPin: (pin: string) => Promise<boolean>;
  /** Drop this tab's unlock flag so the lock screen shows immediately. */
  lockNow: () => void;
  /** Verify `pin` and unlock the current tab. Returns false on a wrong PIN. */
  unlock: (pin: string) => Promise<boolean>;
  /** Re-read storage (cross-tab `storage` events). */
  syncFromStorage: () => void;
}

function initialState(): Pick<ScreenLockStore, "enabled" | "locked"> {
  const enabled = readScreenLockRecord() !== null;
  return { enabled, locked: enabled && !readSessionUnlocked() };
}

/**
 * Local-only screen lock state. Initialised synchronously from storage so a
 * locked tab renders the lock screen on its very first React render — the
 * workspace underneath is never painted before the PIN is entered.
 */
export const useScreenLockStore = create<ScreenLockStore>()((set, get) => ({
  ...initialState(),
  enable: async (pin) => {
    if (!isValidPin(pin)) {
      throw new Error("PIN must be exactly 4 digits.");
    }
    const record = await createScreenLockRecord(pin);
    writeScreenLockRecord(record);
    markSessionUnlocked();
    set({ enabled: true, locked: false });
  },
  disable: async (pin) => {
    const record = readScreenLockRecord();
    if (!record) {
      clearSessionUnlocked();
      set({ enabled: false, locked: false });
      return true;
    }
    const valid = await verifyScreenLockPin(record, pin);
    if (!valid) return false;
    clearScreenLockRecord();
    clearSessionUnlocked();
    set({ enabled: false, locked: false });
    return true;
  },
  changePin: async (currentPin, newPin) => {
    if (!isValidPin(newPin)) return false;
    const record = readScreenLockRecord();
    if (record && !(await verifyScreenLockPin(record, currentPin))) {
      return false;
    }
    const next = await createScreenLockRecord(newPin);
    writeScreenLockRecord(next);
    markSessionUnlocked();
    set({ enabled: true, locked: false });
    return true;
  },
  checkPin: async (pin) => {
    const record = readScreenLockRecord();
    if (!record) return false;
    return verifyScreenLockPin(record, pin);
  },
  lockNow: () => {
    if (!get().enabled) return;
    clearSessionUnlocked();
    set({ locked: true });
  },
  unlock: async (pin) => {
    const record = readScreenLockRecord();
    if (!record) {
      set({ enabled: false, locked: false });
      return true;
    }
    const valid = await verifyScreenLockPin(record, pin);
    if (!valid) return false;
    markSessionUnlocked();
    set({ locked: false });
    return true;
  },
  syncFromStorage: () => {
    const enabled = readScreenLockRecord() !== null;
    if (!enabled) {
      set({ enabled: false, locked: false });
      return;
    }
    set({ enabled: true, locked: !readSessionUnlocked() });
  },
}));
