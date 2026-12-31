import { describe, expect, it } from "vitest";
import {
  maskText,
  PRIVACY_STORAGE_KEY,
  resolveStoredPrivacy,
  serializePrivacyState,
} from "./privacy-mode";

describe("privacy mode storage", () => {
  it("uses a dedicated localStorage key", () => {
    expect(PRIVACY_STORAGE_KEY).toBe("nanoboard-x-privacy-mode");
  });

  it("round-trips through the zustand-persist shaped envelope", () => {
    const hidden = serializePrivacyState(true);
    expect(JSON.parse(hidden)).toEqual({
      state: { hidden: true },
      version: 0,
    });
    expect(resolveStoredPrivacy(hidden)).toBe(true);
    expect(resolveStoredPrivacy(serializePrivacyState(false))).toBe(false);
  });

  it("fails closed to visible on missing, corrupt, or foreign data", () => {
    expect(resolveStoredPrivacy(null)).toBe(false);
    expect(resolveStoredPrivacy(undefined)).toBe(false);
    expect(resolveStoredPrivacy("")).toBe(false);
    expect(resolveStoredPrivacy("true")).toBe(false);
    expect(resolveStoredPrivacy("{not json")).toBe(false);
    expect(resolveStoredPrivacy('{"state":null}')).toBe(false);
    expect(resolveStoredPrivacy('{"state":{}}')).toBe(false);
    expect(resolveStoredPrivacy('{"state":{"hidden":"true"}}')).toBe(false);
    expect(resolveStoredPrivacy('{"state":{"hidden":1}}')).toBe(false);
    expect(resolveStoredPrivacy('{"hidden":true}')).toBe(false);
  });
});

describe("maskText", () => {
  it("replaces every character with an asterisk", () => {
    expect(maskText("Quarterly Roadmap")).toBe("********* *******");
    expect(maskText("Budget: $2,400")).toBe("******* ******");
  });

  it("keeps spaces, tabs and line breaks", () => {
    expect(maskText("two words")).toBe("*** *****");
    expect(maskText("a\tb\nc\r\nd")).toBe("*\t*\n*\r\n*");
  });

  it("handles empty text and astral characters", () => {
    expect(maskText("")).toBe("");
    expect(maskText("🚀 Launch")).toBe("* ******");
  });
});
