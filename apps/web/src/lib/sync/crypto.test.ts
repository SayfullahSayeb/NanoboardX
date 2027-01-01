// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  decryptBytes,
  decryptJson,
  encryptBytes,
  encryptJson,
  generateWorkspaceKeyBytes,
  getOrCreateLocalTestKey,
  importWorkspaceKey,
} from "./crypto";

describe("sync crypto (AES-256-GCM)", () => {
  it("encrypts and decrypts arbitrary bytes with AAD", async () => {
    const key = await importWorkspaceKey(generateWorkspaceKeyBytes());
    const plaintext = new TextEncoder().encode("NanoboardX Phase 1 payload");
    const envelope = await encryptBytes(plaintext, key, "drive-file-123");

    expect(envelope.v).toBe(1);
    expect(envelope.alg).toBe("AES-256-GCM");
    expect(envelope.aad).toBe("drive-file-123");

    const decrypted = await decryptBytes(envelope, key, "drive-file-123");
    expect(new TextDecoder().decode(decrypted)).toBe(
      "NanoboardX Phase 1 payload",
    );
  });

  it("rejects mismatched AAD", async () => {
    const key = await importWorkspaceKey(generateWorkspaceKeyBytes());
    const envelope = await encryptBytes(
      new TextEncoder().encode("secret"),
      key,
      "file-A",
    );

    await expect(decryptBytes(envelope, key, "file-B")).rejects.toThrow();
  });

  it("rejects tampered ciphertext and wrong keys", async () => {
    const keyA = await importWorkspaceKey(generateWorkspaceKeyBytes());
    const keyB = await importWorkspaceKey(generateWorkspaceKeyBytes());
    const envelope = await encryptBytes(
      new TextEncoder().encode("hello"),
      keyA,
      "file-1",
    );

    await expect(decryptBytes(envelope, keyB, "file-1")).rejects.toThrow();

    const tampered = {
      ...envelope,
      ct: envelope.ct.slice(0, -2) + (envelope.ct.endsWith("AA") ? "BB" : "AA"),
    };
    await expect(decryptBytes(tampered, keyA, "file-1")).rejects.toThrow();
  });

  it("round-trips JSON payloads", async () => {
    const key = await importWorkspaceKey(generateWorkspaceKeyBytes());
    const payload = {
      kind: "nanoboardx-phase1-test",
      nonce: "abc-123",
      nested: { count: 42, ok: true },
    };

    const bytes = await encryptJson(payload, key, "id-99");
    const out = await decryptJson<typeof payload>(bytes, key, "id-99");
    expect(out).toEqual(payload);
  });

  it("persists and reuses the Phase 1 local test key", async () => {
    window.localStorage.clear();
    const key1 = await getOrCreateLocalTestKey();
    const key2 = await getOrCreateLocalTestKey();
    const bytes = await encryptJson({ ok: true }, key1, "aad-1");
    const decoded = await decryptJson<{ ok: boolean }>(bytes, key2, "aad-1");
    expect(decoded.ok).toBe(true);
  });
});
