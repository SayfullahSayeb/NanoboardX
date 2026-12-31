import { describe, expect, it } from "vitest";
import {
  THEME_META_COLORS,
  THEME_STORAGE_KEY,
  THEME_VALUES,
  isDarkResolvedTheme,
  isTheme,
  isThemeDark,
  parseTheme,
  resolveStoredTheme,
  resolveTheme,
  toggleTheme,
  type ResolvedTheme,
} from "./theme-preference";

const DARK_THEMES: ResolvedTheme[] = [
  "dark",
  "contrast-dark",
  "grey",
  "midnight",
];
const LIGHT_THEMES: ResolvedTheme[] = [
  "light",
  "paper",
  "sepia",
  "forest",
  "rose",
  "contrast",
];

describe("theme preference", () => {
  it("exposes the full Kagaz palette list in menu order", () => {
    expect(THEME_VALUES).toEqual([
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
    ]);
    expect(new Set(THEME_VALUES).size).toBe(11);
    expect(THEME_STORAGE_KEY).toBe("nanoboard-x-theme");
  });

  it("accepts only known theme values and fails closed to light", () => {
    for (const theme of THEME_VALUES) {
      expect(isTheme(theme)).toBe(true);
      expect(parseTheme(theme)).toBe(theme);
    }
    for (const value of ["", "dark ", "DARK", "ocean", null, undefined, 42]) {
      expect(isTheme(value)).toBe(false);
      expect(parseTheme(value)).toBe("light");
    }
  });

  it("classifies the dark palettes that carry the .dark class", () => {
    for (const theme of DARK_THEMES) {
      expect(isDarkResolvedTheme(theme)).toBe(true);
    }
    for (const theme of LIGHT_THEMES) {
      expect(isDarkResolvedTheme(theme)).toBe(false);
    }
  });

  it("resolves system to the base mode matching the OS scheme", () => {
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
    for (const theme of [...DARK_THEMES, ...LIGHT_THEMES] as const) {
      expect(resolveTheme(theme, true)).toBe(theme);
      expect(resolveTheme(theme, false)).toBe(theme);
    }
  });

  it("reports dark-ness from the resolved palette", () => {
    expect(isThemeDark("system", true)).toBe(true);
    expect(isThemeDark("system", false)).toBe(false);
    expect(isThemeDark("midnight")).toBe(true);
    expect(isThemeDark("grey", true)).toBe(true);
    expect(isThemeDark("sepia", true)).toBe(false);
  });

  it("toggles between the two base modes from any palette", () => {
    expect(toggleTheme("dark")).toBe("light");
    expect(toggleTheme("midnight")).toBe("light");
    expect(toggleTheme("contrast-dark")).toBe("light");
    expect(toggleTheme("light")).toBe("dark");
    expect(toggleTheme("paper")).toBe("dark");
    expect(toggleTheme("rose", true)).toBe("dark");
    // System follows the live OS reading on the way through toggle.
    expect(toggleTheme("system", true)).toBe("light");
    expect(toggleTheme("system", false)).toBe("dark");
  });

  it("parses the zustand persist envelope and rejects everything else", () => {
    const envelope = (theme: unknown) =>
      JSON.stringify({ state: { theme }, version: 0 });
    for (const theme of THEME_VALUES) {
      expect(resolveStoredTheme(envelope(theme))).toBe(theme);
    }
    expect(resolveStoredTheme(envelope("bogus"))).toBe("light");
    expect(resolveStoredTheme(envelope(null))).toBe("light");
    expect(resolveStoredTheme('{"state":{"theme":"dark"}')).toBe("light");
    expect(resolveStoredTheme(JSON.stringify({ state: null }))).toBe("light");
    expect(resolveStoredTheme(JSON.stringify({ theme: "dark" }))).toBe("light");
    expect(resolveStoredTheme("dark")).toBe("light");
    expect(resolveStoredTheme('"dark"')).toBe("light");
    expect(resolveStoredTheme("")).toBe("light");
    expect(resolveStoredTheme(null)).toBe("light");
    expect(resolveStoredTheme(undefined)).toBe("light");
  });

  it("defines a browser chrome color for every resolved palette", () => {
    for (const theme of [...LIGHT_THEMES, ...DARK_THEMES]) {
      expect(THEME_META_COLORS[theme]).toMatch(/^#[0-9a-f]{6}$/);
    }
  });
});
