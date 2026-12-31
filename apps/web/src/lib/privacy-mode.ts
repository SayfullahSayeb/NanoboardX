/**
 * Pure helpers for the "Hide content" privacy mode, kept DOM-free so the
 * plain Node harness covers them directly. The persisted value reuses the
 * zustand-persist envelope shape (`{"state":{"hidden":true},"version":0}`)
 * for consistency with the theme preference; the pre-paint script in
 * `index.html` does not need it because no content renders before React.
 */

/** localStorage key holding whether the workspace content is hidden. */
export const PRIVACY_STORAGE_KEY = "nanoboard-x-privacy-mode";

/**
 * Replace every visible character with `*` while keeping whitespace
 * (space, newline, carriage return, tab) intact. Mirrors Kagaz's privacy
 * mask, so masked titles and paragraphs keep their length and word shape.
 */
export function maskText(text: string): string {
  return Array.from(text, (char) =>
    char === " " || char === "\n" || char === "\r" || char === "\t"
      ? char
      : "*",
  ).join("");
}

/** Parse a raw stored envelope; missing, corrupt, or foreign data is visible. */
export function resolveStoredPrivacy(
  raw: string | null | undefined,
): boolean {
  if (typeof raw !== "string" || raw === "") return false;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return false;
    const state = (parsed as { state?: unknown }).state;
    if (typeof state !== "object" || state === null) return false;
    return (state as { hidden?: unknown }).hidden === true;
  } catch {
    return false;
  }
}

/** Serialize the value written to localStorage when privacy mode changes. */
export function serializePrivacyState(hidden: boolean): string {
  return JSON.stringify({ state: { hidden }, version: 0 });
}
