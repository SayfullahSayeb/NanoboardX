import { create } from "zustand";
import {
  PRIVACY_STORAGE_KEY,
  resolveStoredPrivacy,
  serializePrivacyState,
} from "@/lib/privacy-mode";

function readInitialHidden(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return resolveStoredPrivacy(
      window.localStorage.getItem(PRIVACY_STORAGE_KEY),
    );
  } catch {
    return false;
  }
}

/** Mirror the hidden state on the root element (useful for CSS hooks/tests). */
export function applyPrivacyClass(hidden: boolean): void {
  document.documentElement.classList.toggle("privacy-hidden", hidden);
}

function persistHidden(hidden: boolean): void {
  try {
    window.localStorage.setItem(
      PRIVACY_STORAGE_KEY,
      serializePrivacyState(hidden),
    );
  } catch {
    // Storage unavailable (private mode / restricted context): keep the
    // in-memory state so the eye toggle still works for this tab.
  }
}

interface PrivacyStore {
  /** Whether the full-screen privacy curtain hides the workspace. */
  hidden: boolean;
  setHidden: (hidden: boolean) => void;
  toggle: () => void;
}

/**
 * "Hide content" privacy mode: one click replaces the workspace with an
 * opaque curtain until the eye control is clicked again. Persisted so a
 * reload while hidden never flashes content; fresh users start visible.
 */
export const usePrivacyStore = create<PrivacyStore>()((set, get) => ({
  hidden: readInitialHidden(),
  setHidden: (hidden) => {
    set({ hidden });
    persistHidden(hidden);
    applyPrivacyClass(hidden);
  },
  toggle: () => {
    get().setHidden(!get().hidden);
  },
}));
