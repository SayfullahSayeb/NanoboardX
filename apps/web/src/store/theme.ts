import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import {
  THEME_META_COLORS,
  THEME_STORAGE_KEY,
  isDarkResolvedTheme,
  parseTheme,
  resolveTheme,
  toggleTheme,
  type ResolvedTheme,
  type Theme,
} from "@/lib/theme-preference";

function systemPrefersDark(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

interface ThemeStore {
  theme: Theme;
  /** Live `prefers-color-scheme: dark` reading; only affects `system`. */
  systemDark: boolean;
  setTheme: (theme: Theme) => void;
  toggleTheme: () => void;
  setSystemDark: (systemDark: boolean) => void;
}

/**
 * Reflect the resolved palette on the document root: the `.dark` class drives
 * the Tailwind dark variant / whiteboard / color-scheme, while `data-theme`
 * selects the palette tokens in index.css. Also syncs the browser chrome
 * theme-color meta. Idempotent and safe to call on every change, after
 * rehydration, and when the OS color scheme flips under `system`.
 */
export function applyThemeClass(
  theme: Theme,
  systemDark: boolean = systemPrefersDark(),
): void {
  const resolved = resolveTheme(theme, systemDark);
  const root = document.documentElement;
  root.classList.toggle("dark", isDarkResolvedTheme(resolved));
  root.dataset.theme = resolved;
  const themeColor = document.querySelector('meta[name="theme-color"]');
  if (themeColor) {
    themeColor.setAttribute("content", THEME_META_COLORS[resolved]);
  }
}

/**
 * Theme preference persisted across reloads via the zustand-persist envelope
 * (`{"state":{"theme":...},"version":0}`). Fresh users default to light. Only
 * the preference is persisted; the OS scheme reading stays live in memory.
 * The pre-paint script in `index.html` applies the stored value before first
 * paint; `main.tsx` keeps the root attributes in sync at runtime.
 */
export const useThemeStore = create<ThemeStore>()(
  persist(
    (set, get) => ({
      theme: "light",
      systemDark: systemPrefersDark(),
      setTheme: (theme) => {
        const next = parseTheme(theme);
        set({ theme: next });
        applyThemeClass(next, get().systemDark);
      },
      toggleTheme: () => {
        const next = toggleTheme(get().theme, get().systemDark);
        set({ theme: next });
        applyThemeClass(next, get().systemDark);
      },
      setSystemDark: (systemDark) => {
        set({ systemDark });
        applyThemeClass(get().theme, systemDark);
      },
    }),
    {
      name: THEME_STORAGE_KEY,
      storage: createJSONStorage(() => localStorage),
      partialize: (state) => ({ theme: state.theme }),
      onRehydrateStorage: () => (state) => {
        applyThemeClass(
          parseTheme(state?.theme),
          state?.systemDark ?? systemPrefersDark(),
        );
      },
    },
  ),
);

/** The concrete palette currently painted (resolves `system` live). */
export function useResolvedTheme(): ResolvedTheme {
  const theme = useThemeStore((state) => state.theme);
  const systemDark = useThemeStore((state) => state.systemDark);
  return resolveTheme(theme, systemDark);
}

/** Whether the concrete palette currently painted is a dark one. */
export function useIsDarkTheme(): boolean {
  return isDarkResolvedTheme(useResolvedTheme());
}
