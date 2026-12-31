/**
 * Pure theme-preference logic (parse / resolve / toggle / stored-envelope
 * resolve), kept DOM-free so the plain Node harness covers it directly.
 * Storage effects and root-attribute application live in `store/theme.ts`;
 * the pre-paint script in `index.html` duplicates the envelope parsing in
 * miniature because it runs before the bundle loads and cannot import from it.
 *
 * The palette set mirrors Kagaz: the two base modes (Light / Dark) plus the
 * Paper, Sepia, Forest, Rose, High contrast (light), High contrast (dark),
 * Grey, and Midnight schemes, with System following `prefers-color-scheme`
 * between Light and Dark.
 */

/** Concrete palettes that can be applied to the document root. */
export type ResolvedTheme =
  | "light"
  | "dark"
  | "paper"
  | "sepia"
  | "forest"
  | "rose"
  | "contrast"
  | "contrast-dark"
  | "grey"
  | "midnight";

/** User-selectable theme preferences. `system` resolves at runtime. */
export type Theme = "system" | ResolvedTheme;

/** zustand persist storage key for the theme store envelope. */
export const THEME_STORAGE_KEY = "nanoboard-x-theme";

/** Menu order: base modes first, then the named palettes (same order as Kagaz). */
export const THEME_VALUES: readonly Theme[] = [
  "system",
  "light",
  "paper",
  "sepia",
  "forest",
  "rose",
  "contrast",
  "contrast-dark",
  "dark",
  "grey",
  "midnight",
];

/** Palettes that use light-on-dark tokens and carry the `.dark` root class. */
const DARK_THEMES: ReadonlySet<ResolvedTheme> = new Set<ResolvedTheme>([
  "dark",
  "contrast-dark",
  "grey",
  "midnight",
]);

/** Browser chrome color (`<meta name="theme-color">`) per resolved palette. */
export const THEME_META_COLORS: Record<ResolvedTheme, string> = {
  light: "#ffffff",
  dark: "#0a0a0a",
  paper: "#fbfaf6",
  sepia: "#f3ebd7",
  forest: "#ebf8eb",
  rose: "#fff3f8",
  contrast: "#ffffff",
  "contrast-dark": "#000000",
  grey: "#1a1d23",
  midnight: "#060c1d",
};

export function isTheme(value: unknown): value is Theme {
  return (
    typeof value === "string" &&
    (THEME_VALUES as readonly string[]).includes(value)
  );
}

/** Allow-list parse: any known theme value, everything else fails closed to light. */
export function parseTheme(value: unknown): Theme {
  return isTheme(value) ? value : "light";
}

export function isDarkResolvedTheme(theme: ResolvedTheme): boolean {
  return DARK_THEMES.has(theme);
}

/**
 * Resolve a stored preference to the concrete palette to paint. `system`
 * follows the OS color scheme between the two base modes (Light / Dark),
 * matching how Kagaz resolves System.
 */
export function resolveTheme(
  theme: Theme,
  prefersDark: boolean,
): ResolvedTheme {
  if (theme === "system") return prefersDark ? "dark" : "light";
  return theme;
}

/** Whether a stored preference currently paints dark tokens. */
export function isThemeDark(theme: Theme, prefersDark = false): boolean {
  return isDarkResolvedTheme(resolveTheme(theme, prefersDark));
}

/**
 * Flip between the two base modes from whatever palette is active: a dark
 * palette switches to Light, a light palette (including System on a light OS)
 * switches to Dark.
 */
export function toggleTheme(theme: Theme, prefersDark = false): Theme {
  return isThemeDark(theme, prefersDark) ? "light" : "dark";
}

/**
 * Resolve the raw string from storage to the theme preference. Understands
 * the zustand persist envelope (`{"state":{"theme":...},"version":...}`) —
 * not a bare-string comparison — and fails closed to light on missing,
 * corrupt, or foreign values so bad data can never leave the app unstyled.
 */
export function resolveStoredTheme(raw: string | null | undefined): Theme {
  if (typeof raw !== "string" || raw === "") return "light";
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return "light";
    const state = (parsed as { state?: unknown }).state;
    if (typeof state !== "object" || state === null) return "light";
    return parseTheme((state as { theme?: unknown }).theme);
  } catch {
    return "light";
  }
}
