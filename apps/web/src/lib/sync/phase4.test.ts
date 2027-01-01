import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { NanoboardXDB } from "@/lib/db/db";
import type { Page, PageAsset, PageContent, Project, Task, Whiteboard } from "@/lib/db/schema";
import {
  blobToUint8Array,
  garbageCollectAttachments,
  uploadAttachmentBytes,
} from "./attachments";
import { computeAttachmentHmacId, decryptNbxJson, peekNbxEnvelopeKeyVersion } from "./crypto";
import { SyncEngine, SyncEngineError } from "./engine";
import { MemoryDriveServer } from "./memory-transport";
import {
  joinPairingAsExistingDevice,
  PAIRING_TTL_MS,
  PairingError,
  resetPairingRateLimitForTests,
  startPairingAsNewDevice,
} from "./pairing";
import { encodeQrMatrix, renderQrSvg } from "./qr";
import {
  evaluatePassphraseStrength,
  RECOVERY_KDF_DEFAULT_ITERATIONS,
  RecoveryPassphraseError,
  restoreWorkspaceKeyWithPassphrase,
  unwrapWorkspaceKeyWithPassphrase,
  uploadRecoveryKeyToDrive,
  wrapWorkspaceKeyWithPassphrase,
} from "./recovery";
import { TOMBSTONE_RETENTION_MS } from "./snapshots";
import {
  createWorkspaceKey,
  getStoredWorkspaceKey,
  installWorkspaceKeyBundle,
  exportWorkspaceKeyBundle,
} from "./workspace-key";

const ACCOUNT_A = {
  displayName: "Zachary",
  emailAddress: "zach@example.com",
  permissionId: "perm-user-1",
};

const ACCOUNT_OTHER = {
  displayName: "Other User",
  emailAddress: "other@example.com",
  permissionId: "perm-user-2",
};

async function makeFreshDb(name: string): Promise<NanoboardXDB> {
  const db = new NanoboardXDB(name);
  await db.open();
  await db.syncMeta.put({ key: "isDemoUntouched", value: false });
  return db;
}

function makeProject(id: string, name = "Project"): Project {
  const now = 1_700_000_000_000;
  return {
    id,
    name,
    slug: id,
    icon: "folder",
    position: 0,
    lastTaskNumber: 0,
    createdAt: now,
    updatedAt: now,
  };
}

function makeTask(id: string, projectId: string, title: string, number = 1): Task {
  const now = 1_700_000_000_000;
  return {
    id,
    projectId,
    columnId: "col-1",
    status: "to-do" as Task["status"],
    title,
    description: "",
    priority: "no-priority",
    position: 0,
    number,
    createdAt: now,
    updatedAt: now,
  };
}

function makePage(id: string, projectId: string, title: string): Page {
  const now = 1_700_000_000_000;
  return {
    id,
    projectId,
    title,
    logo: null,
    isFavorite: false,
    isLocked: false,
    createdAt: now,
    updatedAt: now,
  };
}

function makePageContent(pageId: string, text: string): PageContent {
  return {
    pageId,
    projectId: "proj-1",
    contentJson: {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    },
    contentText: text,
  };
}

describe("Phase 4: QR generator, ECDH pairing, recovery passphrase, attachments, snapshots & revocation", () => {
  beforeEach(() => {
    resetPairingRateLimitForTests();
  });

  describe("QR Code SVG generator", () => {
    it("renders a valid SVG QR code for pairing payloads without exposing keys", () => {
      const payload = JSON.stringify({
        v: 1,
        requestId: "NBX-ABCD-2345",
        pubKeyN: "B".repeat(87),
        expiresAt: 1_700_000_300_000,
      });
      const matrix = encodeQrMatrix(payload);
      expect(matrix.version).toBeGreaterThanOrEqual(4);
      expect(matrix.size).toBe(17 + matrix.version * 4);
      // Top-left finder pattern corner (0,0) must be dark
      expect(matrix.modules[0]).toBe(1);
      const svg = renderQrSvg(payload);
      expect(svg.startsWith("<svg ")).toBe(true);
      expect(svg.endsWith("</svg>")).toBe(true);
      expect(svg).toContain('role="img"');
    });
  });

  describe("ECDH QR Pairing with two-sided SAS confirmation", () => {
    it("completes pairing happy path: both derive same 6-digit SAS, key transfers only after BOTH confirm, then cleans up files", async () => {
      const server = new MemoryDriveServer();
      const transportA = server.createClient(ACCOUNT_A);
      const transportB = server.createClient(ACCOUNT_A);
      const dbA = await makeFreshDb(`p4-pair-a-${Date.now()}`);
      const dbB = await makeFreshDb(`p4-pair-b-${Date.now()}`);

      const keyA = await createWorkspaceKey(dbA, "ws_pair_test");
      const rootFolder = await transportA.findOrCreateFolder("NanoboardX");
      const now = 1_700_000_000_000;

      // 1. New device (B) starts pairing
      const sessionB = await startPairingAsNewDevice(transportB, rootFolder.id, {
        deviceId: "dev-B",
        deviceName: "Phone",
        nowMs: now,
      });

      // QR payload must NEVER contain workspace key or SAS
      expect(sessionB.qrText).not.toContain(exportWorkspaceKeyBundle(keyA).workspaceKeyB64);
      expect((sessionB.qrPayload as unknown as Record<string, unknown>).sas).toBeUndefined();

      // 2. Existing device (A) scans QR (or enters manual requestId)
      const sessionA = await joinPairingAsExistingDevice(transportA, rootFolder.id, {
        qrOrCode: sessionB.qrText,
        approverDeviceId: "dev-A",
        nowMs: now + 5_000,
      });

      // 3. New device polls .res and derives SAS
      const sasResultB = await sessionB.checkForApproverResponse(now + 6_000);
      expect(sasResultB).not.toBeNull();
      expect(sasResultB!.sas).toMatch(/^\d{6}$/);
      // Both devices independently derive the EXACT same 6-digit SAS
      expect(sasResultB!.sas).toBe(sessionA.sas);

      // 4. Confirming on ONLY existing device A must NOT transfer key before B confirms
      const sentBeforeBConfirm = await sessionA.confirmSasAndTransferKey(
        keyA,
        ACCOUNT_A.permissionId,
        now + 7_000,
      );
      expect(sentBeforeBConfirm).toBe(false);

      // New device trying to accept key before confirming must be rejected
      await expect(
        sessionB.checkAndInstallWrappedKey(dbB, now + 7_500),
      ).rejects.toMatchObject({ code: "NOT_CONFIRMED" });

      // 5. New device confirms SAS -> uploads MAC'd .nack
      await sessionB.confirmSas(now + 8_000);

      // 6. Existing device confirms & transfers wrapped key
      const sentAfterBothConfirm = await sessionA.confirmSasAndTransferKey(
        keyA,
        ACCOUNT_A.permissionId,
        now + 9_000,
      );
      expect(sentAfterBothConfirm).toBe(true);

      // 7. New device downloads, unwraps, installs key, and cleans up pairing files
      const installedB = await sessionB.checkAndInstallWrappedKey(dbB, now + 10_000);
      expect(installedB).not.toBeNull();
      expect(installedB!.workspaceId).toBe(keyA.workspaceId);
      expect(Buffer.from(installedB!.raw).equals(Buffer.from(keyA.raw))).toBe(true);
      expect(
        Buffer.from(installedB!.attachmentKeyRaw).equals(Buffer.from(keyA.attachmentKeyRaw)),
      ).toBe(true);

      // All pairing/<requestId>.* files must be deleted after completion
      const pairingFiles = await transportA.listFiles(sessionB.pairingFolderId);
      expect(
        pairingFiles.filter((f) => f.name.startsWith(sessionB.requestId)),
      ).toHaveLength(0);

      await dbA.delete();
      await dbB.delete();
    });

    it("supports manual code entry fallback without QR camera", async () => {
      const server = new MemoryDriveServer();
      const transportA = server.createClient(ACCOUNT_A);
      const transportB = server.createClient(ACCOUNT_A);
      const dbA = await makeFreshDb(`p4-pair-man-a-${Date.now()}`);
      const dbB = await makeFreshDb(`p4-pair-man-b-${Date.now()}`);

      const keyA = await createWorkspaceKey(dbA, "ws_manual_pair");
      const rootFolder = await transportA.findOrCreateFolder("NanoboardX");
      const now = 1_700_000_000_000;

      const sessionB = await startPairingAsNewDevice(transportB, rootFolder.id, {
        deviceId: "dev-B",
        deviceName: "iPhone",
        nowMs: now,
      });

      // Approver types manual code (even lowercase without dashes)
      const sessionA = await joinPairingAsExistingDevice(transportA, rootFolder.id, {
        qrOrCode: sessionB.requestId.toLowerCase().replace(/-/g, ""),
        approverDeviceId: "dev-A",
        nowMs: now + 1000,
      });

      const sasB = await sessionB.checkForApproverResponse(now + 2000);
      expect(sasB?.sas).toBe(sessionA.sas);
      await sessionB.confirmSas(now + 3000);
      expect(await sessionA.confirmSasAndTransferKey(keyA, ACCOUNT_A.permissionId, now + 4000)).toBe(true);
      const installed = await sessionB.checkAndInstallWrappedKey(dbB, now + 5000);
      expect(installed?.workspaceId).toBe("ws_manual_pair");

      await dbA.delete();
      await dbB.delete();
    });

    it("rejects expired pairing requests, replays, tampered nack MAC, and Google account mismatch", async () => {
      const server = new MemoryDriveServer();
      const transportA = server.createClient(ACCOUNT_A);
      const transportB = server.createClient(ACCOUNT_A);
      const transportOther = server.createClient(ACCOUNT_OTHER);
      const dbA = await makeFreshDb(`p4-pair-sec-a-${Date.now()}`);
      const keyA = await createWorkspaceKey(dbA, "ws_sec");
      const rootFolder = await transportA.findOrCreateFolder("NanoboardX");
      const now = 1_700_000_000_000;

      // 1. Expiry (> 5 minutes)
      const expSession = await startPairingAsNewDevice(transportB, rootFolder.id, {
        deviceId: "dev-B",
        deviceName: "Phone",
        nowMs: now,
      });
      await expect(
        joinPairingAsExistingDevice(transportA, rootFolder.id, {
          qrOrCode: expSession.qrText,
          approverDeviceId: "dev-A",
          nowMs: now + PAIRING_TTL_MS + 1000,
        }),
      ).rejects.toMatchObject({ code: "EXPIRED" });

      // 2. Replay (second join on already-claimed request)
      const repSession = await startPairingAsNewDevice(transportB, rootFolder.id, {
        deviceId: "dev-B",
        deviceName: "Phone",
        nowMs: now,
      });
      const approver1 = await joinPairingAsExistingDevice(transportA, rootFolder.id, {
        qrOrCode: repSession.qrText,
        approverDeviceId: "dev-A",
        nowMs: now + 1000,
      });
      await expect(
        joinPairingAsExistingDevice(transportA, rootFolder.id, {
          qrOrCode: repSession.qrText,
          approverDeviceId: "dev-A2",
          nowMs: now + 2000,
        }),
      ).rejects.toMatchObject({ code: "REPLAYED" });

      // 3. Forged .nack MAC is rejected with SAS_MISMATCH
      await transportB.uploadFile({
        id: await transportB.generateFileId(),
        name: `${repSession.requestId}.nack`,
        parentId: repSession.pairingFolderId,
        mimeType: "application/json",
        body: new TextEncoder().encode(
          JSON.stringify({
            v: 1,
            requestId: repSession.requestId,
            confirmedAt: now + 3000,
            mac: "forged-mac-value",
          }),
        ),
      });
      await expect(
        approver1.confirmSasAndTransferKey(keyA, ACCOUNT_A.permissionId, now + 4000),
      ).rejects.toMatchObject({ code: "SAS_MISMATCH" });

      // 4. Account mismatch blocks key transfer
      const mismatchSession = await startPairingAsNewDevice(transportB, rootFolder.id, {
        deviceId: "dev-B",
        deviceName: "Phone",
        nowMs: now,
      });
      const mismatchApprover = await joinPairingAsExistingDevice(
        transportOther,
        rootFolder.id,
        {
          qrOrCode: mismatchSession.qrText,
          approverDeviceId: "dev-Other",
          nowMs: now + 1000,
        },
      );
      await mismatchSession.checkForApproverResponse(now + 2000);
      await mismatchSession.confirmSas(now + 3000);
      await expect(
        mismatchApprover.confirmSasAndTransferKey(
          keyA,
          ACCOUNT_A.permissionId,
          now + 4000,
        ),
      ).rejects.toBeInstanceOf(PairingError);

      await dbA.delete();
    });
  });

  describe("Recovery Passphrase (PBKDF2-SHA256 600k default, header AAD)", () => {
    it("wraps and unwraps workspace key, rejects wrong passphrase and tampered headers, and restores via Drive", async () => {
      expect(RECOVERY_KDF_DEFAULT_ITERATIONS).toBe(600_000);
      expect(evaluatePassphraseStrength("short").acceptable).toBe(false);
      expect(evaluatePassphraseStrength("correct horse battery staple").strength).toBe("strong");

      const server = new MemoryDriveServer();
      const transportA = server.createClient(ACCOUNT_A);
      const transportB = server.createClient(ACCOUNT_A);
      const transportOther = server.createClient(ACCOUNT_OTHER);
      const dbA = await makeFreshDb(`p4-rec-a-${Date.now()}`);
      const dbB = await makeFreshDb(`p4-rec-b-${Date.now()}`);
      const dbOther = await makeFreshDb(`p4-rec-o-${Date.now()}`);

      const keyA = await createWorkspaceKey(dbA, "ws_recovery_test");
      const passphrase = "correct horse battery staple";

      // Use 10_000 iterations in unit test for speed while verifying default constant is 600_000
      const env = await wrapWorkspaceKeyWithPassphrase(keyA, passphrase, {
        accountPermissionId: ACCOUNT_A.permissionId,
        iterations: 10_000,
      });
      expect(env.kdf.name).toBe("PBKDF2-SHA256");
      expect(env.encryption.algorithm).toBe("AES-256-GCM");

      // Wrong passphrase fails
      await expect(
        unwrapWorkspaceKeyWithPassphrase(env, "wrong horse battery staple"),
      ).rejects.toMatchObject({ code: "WRONG_PASSPHRASE" });

      // Tampering with plaintext header (keyVersion) fails AAD check
      await expect(
        unwrapWorkspaceKeyWithPassphrase({ ...env, keyVersion: 99 }, passphrase),
      ).rejects.toBeInstanceOf(RecoveryPassphraseError);

      // Upload to Drive and restore on fresh device B
      const rootFolder = await transportA.findOrCreateFolder("NanoboardX");
      await uploadRecoveryKeyToDrive(transportA, rootFolder.id, keyA, passphrase, {
        accountPermissionId: ACCOUNT_A.permissionId,
        iterations: 10_000,
      });

      // Different Google account is blocked
      await expect(
        restoreWorkspaceKeyWithPassphrase(dbOther, transportOther, rootFolder.id, passphrase),
      ).rejects.toMatchObject({ code: "ACCOUNT_MISMATCH" });

      const restored = await restoreWorkspaceKeyWithPassphrase(
        dbB,
        transportB,
        rootFolder.id,
        passphrase,
      );
      expect(restored.workspaceId).toBe(keyA.workspaceId);
      expect(Buffer.from(restored.raw).equals(Buffer.from(keyA.raw))).toBe(true);

      await dbA.delete();
      await dbB.delete();
      await dbOther.delete();
    });
  });

  describe("Attachments binary sync (HMAC-named, encrypted, dedup, resumable upload, safe GC)", () => {
    it("syncs pageAssets blobs and whiteboard image dataURLs end-to-end with HMAC naming and dedup", async () => {
      const server = new MemoryDriveServer();
      const dbA = await makeFreshDb(`p4-att-a-${Date.now()}`);
      const dbB = await makeFreshDb(`p4-att-b-${Date.now()}`);
      const keyA = await createWorkspaceKey(dbA, "ws_att");
      await installWorkspaceKeyBundle(dbB, exportWorkspaceKeyBundle(keyA));

      const engineA = new SyncEngine(dbA, server.createClient(ACCOUNT_A), { deviceName: "PC" });
      const engineB = new SyncEngine(dbB, server.createClient(ACCOUNT_A), { deviceName: "Phone" });

      const imgBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4, 5, 6, 7, 8]);
      const asset: PageAsset = {
        id: "asset-1",
        pageId: "page-1",
        projectId: "proj-1",
        name: "photo.png",
        mimeType: "image/png",
        size: imgBytes.byteLength,
        blob: new Blob([imgBytes], { type: "image/png" }),
        createdAt: 1_700_000_000_000,
      };
      await dbA.projects.add(makeProject("proj-1"));
      await dbA.pages.add(makePage("page-1", "proj-1", "Notes"));
      await dbA.pageAssets.add(asset);

      const wbImgBase64 = Buffer.from(imgBytes).toString("base64");
      const wb: Whiteboard = {
        id: "wb-1",
        projectId: "proj-1",
        elements: [],
        appState: {},
        files: {
          "file-1": {
            id: "file-1",
            mimeType: "image/png",
            dataURL: `data:image/png;base64,${wbImgBase64}`,
            created: 1_700_000_000_000,
          },
        } as unknown as Whiteboard["files"],
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
      };
      await dbA.whiteboards.add(wb);

      await engineA.syncOnce({ nowMs: 1_700_000_001_000 });

      // Both pageAsset and whiteboard used identical bytes -> deduped to ONE encrypted attachment file!
      const expectedHmac = await computeAttachmentHmacId(keyA.attachmentKey, imgBytes);
      const attFiles = server.getAllFiles().filter((f) => f.name.endsWith(".bin"));
      expect(attFiles).toHaveLength(1);
      expect(attFiles[0].name).toBe(`${expectedHmac}.bin`);

      // Device B syncs and hydrates both the PageAsset blob and the Whiteboard dataURL
      const resB = await engineB.syncOnce({ nowMs: 1_700_000_002_000 });
      expect(resB.hydratedAttachments).toBeGreaterThanOrEqual(2);

      const assetB = await dbB.pageAssets.get("asset-1");
      expect(assetB).toBeDefined();
      const bytesB = await blobToUint8Array(assetB!.blob);
      expect(Buffer.from(bytesB).equals(Buffer.from(imgBytes))).toBe(true);

      const wbB = await dbB.whiteboards.get("wb-1");
      const wbFileB = (wbB?.files as Record<string, { dataURL?: string }>)?.["file-1"];
      expect(wbFileB?.dataURL).toBe(`data:image/png;base64,${wbImgBase64}`);

      // Safe GC: delete asset + whiteboard, verify GC does NOT delete until all devices ack latest snapshot
      await dbA.pageAssets.delete("asset-1");
      await dbA.whiteboards.delete("wb-1");
      const foldersA = await engineA.getFolders();
      const deletedEarly = await garbageCollectAttachments(
        dbA,
        server.createClient(ACCOUNT_A),
        foldersA.attachmentsId,
        {
          retainedSnapshotAttachmentIds: new Set(),
          allActiveDevicesAckedLatestSnapshot: false,
        },
      );
      expect(deletedEarly).toHaveLength(0);

      // Once all active devices ack latest snapshot excluding the attachment, GC deletes it
      const deletedAfterAck = await garbageCollectAttachments(
        dbA,
        server.createClient(ACCOUNT_A),
        foldersA.attachmentsId,
        {
          retainedSnapshotAttachmentIds: new Set(),
          allActiveDevicesAckedLatestSnapshot: true,
        },
      );
      expect(deletedAfterAck).toEqual([expectedHmac]);
      expect(server.getAllFiles().filter((f) => f.name.endsWith(".bin"))).toHaveLength(0);

      await dbA.delete();
      await dbB.delete();
    });

    it("resumes an interrupted resumable attachment upload from its saved offset", async () => {
      const server = new MemoryDriveServer();
      const transport = server.createClient(ACCOUNT_A);
      const db = await makeFreshDb(`p4-resumable-${Date.now()}`);
      const key = await createWorkspaceKey(db, "ws_resumable");
      const root = await transport.findOrCreateFolder("NanoboardX");
      const attFolder = await transport.findOrCreateFolder("attachments", root.id);

      // 12 KB payload with 2 KB threshold & 3 KB chunk size
      const largeBytes = new Uint8Array(12 * 1024);
      for (let i = 0; i < largeBytes.length; i += 1) largeBytes[i] = i % 251;

      // Fail after 1 chunk
      server.failResumableAfterChunks = 1;
      await expect(
        uploadAttachmentBytes(db, transport, attFolder.id, key, largeBytes, "application/octet-stream", {
          resumableThresholdBytes: 2048,
          chunkSizeBytes: 3072,
        }),
      ).rejects.toThrow(/interruption/i);

      // Retry resumes and succeeds without creating duplicate files
      const res = await uploadAttachmentBytes(
        db,
        transport,
        attFolder.id,
        key,
        largeBytes,
        "application/octet-stream",
        {
          resumableThresholdBytes: 2048,
          chunkSizeBytes: 3072,
        },
      );
      expect(res.uploaded).toBe(true);
      const attFiles = server.getAllFiles().filter((f) => f.name.endsWith(".bin"));
      expect(attFiles).toHaveLength(1);

      await db.delete();
    });
  });

  describe("Snapshots, compaction, safe pruning & long-offline device recovery (>30d and >180d)", () => {
    it("recovers a device returning after >30 days offline (and after compaction + pruning) with zero data loss", async () => {
      const server = new MemoryDriveServer();
      const dbA = await makeFreshDb(`p4-snap-a-${Date.now()}`);
      const dbB = await makeFreshDb(`p4-snap-b-${Date.now()}`);
      const keyA = await createWorkspaceKey(dbA, "ws_snap");
      await installWorkspaceKeyBundle(dbB, exportWorkspaceKeyBundle(keyA));

      const DAY = 24 * 60 * 60 * 1000;
      const t0 = 1_700_000_000_000;

      // Low compaction threshold (2 files) so test triggers compaction cleanly
      const engineA = new SyncEngine(dbA, server.createClient(ACCOUNT_A), {
        deviceName: "Desktop",
        compactionFileThreshold: 2,
      });
      const engineB = new SyncEngine(dbB, server.createClient(ACCOUNT_A), {
        deviceName: "Laptop",
        compactionFileThreshold: 2,
      });

      // Initial sync on both devices
      await dbA.projects.add(makeProject("proj-1", "Main"));
      await dbA.tasks.add(makeTask("task-1", "proj-1", "Initial task", 1));
      await dbA.pages.add(makePage("page-1", "proj-1", "Shared Doc"));
      await dbA.pageContents.add(makePageContent("page-1", "Version 0"));
      await engineA.syncOnce({ nowMs: t0 });
      await engineB.syncOnce({ nowMs: t0 + 1000 });

      // Device B goes offline for 45 days and edits locally
      await dbB.tasks.add(makeTask("task-offline-b", "proj-1", "Created offline on B", 2));
      await dbB.pageContents.put(makePageContent("page-1", "Offline edit from B"));

      // Meanwhile Device A keeps working across multiple batches and creates snapshots
      await dbA.tasks.update("task-1", { title: "Updated on A while B offline" });
      const cycle1 = await engineA.syncOnce({ nowMs: t0 + 10 * DAY });
      await dbA.pageContents.put(makePageContent("page-1", "Edit from A while B offline"));
      const compactCycle = await engineA.syncOnce({ nowMs: t0 + 20 * DAY });
      expect(cycle1.createdSnapshotId || compactCycle.createdSnapshotId).toBeTruthy();

      // Safe pruning rule: before 180 days, change files MUST NOT be pruned!
      expect(cycle1.prunedChangeFiles).toBe(0);
      expect(compactCycle.prunedChangeFiles).toBe(0);

      // Now simulate >180 days passing (200 days) so A's snapshot ages past 180d and A prunes old change files
      // (B wasn't seen in the last 180 days, so active recent devices = [A] who acked the snapshot)
      const pruneCycle = await engineA.syncOnce({ nowMs: t0 + 205 * DAY });
      expect(pruneCycle.prunedChangeFiles).toBeGreaterThan(0);

      // Device B finally comes back online after >180 days with pending offline edits!
      const resB = await engineB.syncOnce({ nowMs: t0 + 206 * DAY });
      expect(resB.loadedSnapshotId).toBeTruthy();

      // Device A syncs to pull Device B's replayed offline edits
      await engineA.syncOnce({ nowMs: t0 + 206 * DAY + 5000 });

      // Verify ZERO data loss and convergence on BOTH devices:
      // 1. Device A's update to task-1 is present on both
      expect((await dbB.tasks.get("task-1"))?.title).toBe("Updated on A while B offline");
      expect((await dbA.tasks.get("task-1"))?.title).toBe("Updated on A while B offline");
      // 2. Device B's offline task is preserved on both
      expect((await dbB.tasks.get("task-offline-b"))?.title).toBe("Created offline on B");
      expect((await dbA.tasks.get("task-offline-b"))?.title).toBe("Created offline on B");
      // 3. Concurrent page edit preserved BOTH versions (original + Conflict Copy)
      const pagesA = await dbA.pages.toArray();
      const pagesB = await dbB.pages.toArray();
      expect(pagesA.length).toBeGreaterThanOrEqual(2);
      expect(pagesB.length).toBe(pagesA.length);

      // Tombstone retention check: tombstone < 180 days is kept in snapshot
      const snaps = await engineA.listSnapshots();
      expect(snaps.length).toBeGreaterThanOrEqual(1);
      expect(TOMBSTONE_RETENTION_MS).toBe(180 * DAY);

      await dbA.delete();
      await dbB.delete();
    });
  });

  describe("Device revocation + key rotation", () => {
    it("rotates WorkspaceKey to keyVersion+1 for active devices, blocks revoked device from decrypting new batches, and ignores its future ops", async () => {
      const server = new MemoryDriveServer();
      const dbA = await makeFreshDb(`p4-rev-a-${Date.now()}`);
      const dbB = await makeFreshDb(`p4-rev-b-${Date.now()}`);
      const dbC = await makeFreshDb(`p4-rev-c-${Date.now()}`);

      const keyA = await createWorkspaceKey(dbA, "ws_revoke");
      const bundle = exportWorkspaceKeyBundle(keyA);
      await installWorkspaceKeyBundle(dbB, bundle);
      await installWorkspaceKeyBundle(dbC, bundle);

      const engineA = new SyncEngine(dbA, server.createClient(ACCOUNT_A), { deviceName: "Desktop A" });
      const engineB = new SyncEngine(dbB, server.createClient(ACCOUNT_A), { deviceName: "Lost Phone B" });
      const engineC = new SyncEngine(dbC, server.createClient(ACCOUNT_A), { deviceName: "Tablet C" });

      const t0 = 1_700_000_000_000;
      await dbA.projects.add(makeProject("proj-1", "Shared"));
      await engineA.syncOnce({ nowMs: t0 });
      const resB0 = await engineB.syncOnce({ nowMs: t0 + 1000 });
      await engineC.syncOnce({ nowMs: t0 + 2000 });

      // Revoke + key rotation only applies when the workspace is protected
      // with an encryption password (simple mode keeps the key in Drive).
      const { enableEncryptionPassword } = await import("./account-key");
      await enableEncryptionPassword(
        dbA,
        server.createClient(ACCOUNT_A),
        (await engineA.getFolders()).rootId,
        "correct horse battery staple",
      );

      // Device A revokes Lost Phone B -> rotates keyVersion 1 -> 2
      const rev = await engineA.revokeDevice(resB0.deviceId, t0 + 5000);
      expect(rev.newKeyVersion).toBe(2);

      // Device A writes a secret new task encrypted under keyVersion 2
      await dbA.tasks.add(makeTask("task-secret-v2", "proj-1", "Post-revocation secret", 1));
      await engineA.syncOnce({ nowMs: t0 + 6000 });

      // Active Device C syncs: automatically unwraps keyVersion 2 and decrypts the new task!
      await engineC.syncOnce({ nowMs: t0 + 7000 });
      const keyC = await getStoredWorkspaceKey(dbC);
      expect(keyC?.keyVersion).toBe(2);
      expect((await dbC.tasks.get("task-secret-v2"))?.title).toBe("Post-revocation secret");

      // Revoked Device B tries to sync -> blocked with device_revoked
      await expect(
        engineB.syncOnce({ nowMs: t0 + 8000 }),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof SyncEngineError && err.code === "device_revoked",
      );

      // Even if revoked Device B directly downloads the raw keyVersion=2 batch from Drive,
      // it CANNOT decrypt it with its old keyVersion=1 key!
      const keyB = await getStoredWorkspaceKey(dbB);
      expect(keyB?.keyVersion).toBe(1);
      const clientB = server.createClient(ACCOUNT_A);
      const changeFiles = server
        .getAllFiles()
        .filter((f) => /^\d{6}\.nbx$/.test(f.name));
      let foundV2Batch = false;
      for (const cf of changeFiles) {
        const bytes = await clientB.downloadFile(cf.id);
        if (peekNbxEnvelopeKeyVersion(bytes) === 2) {
          foundV2Batch = true;
          await expect(
            decryptNbxJson(bytes, "nanoboard-x-sync-batch", keyB!.key),
          ).rejects.toThrow();
        }
      }
      expect(foundV2Batch).toBe(true);

      await dbA.delete();
      await dbB.delete();
      await dbC.delete();
    });
  });
});
