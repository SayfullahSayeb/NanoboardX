import { useCallback } from "react";
import { create } from "zustand";
import {
  maskText,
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
  /** Whether the workspace text is masked and editing is locked. */
  hidden: boolean;
  setHidden: (hidden: boolean) => void;
  toggle: () => void;
}

/**
 * "Hide content" privacy mode: like Kagaz, the workspace stays on screen and
 * navigable, but every piece of user text is rendered as asterisks and
 * editing is locked. Persisted so a reload while hidden never flashes
 * content; fresh users start visible.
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

if (typeof document !== "undefined") {
  applyPrivacyClass(usePrivacyStore.getState().hidden);
}

/** True while privacy mode is hiding content. */
export function usePrivacyHidden(): boolean {
  return usePrivacyStore((state) => state.hidden);
}

/**
 * Returns a `mask(text)` helper that replaces every character with `*`
 * (preserving whitespace) while privacy mode is on, and returns text
 * unchanged otherwise. Use it for every user-authored string.
 */
export function useMask(): (text: string) => string {
  const hidden = usePrivacyStore((state) => state.hidden);
  return useCallback(
    (text: string) => (hidden ? maskText(text) : text),
    [hidden],
  );
}
