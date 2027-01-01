import { describe, expect, it } from "vitest";
import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import { createTestDb } from "@/lib/db/test-db";
import { seedDatabase } from "@/lib/db/seed";
import {
  columnSlug,
  stripSyncMetadata,
  type Column,
  type Label,
  type Page,
  type PageContent,
  type Project,
  type Task,
  type Whiteboard,
} from "@/lib/db/schema";
import {
  computeAttachmentHmacId,
  decryptNbxJson,
  deriveAttachmentKey,
  encryptNbxJson,
  generateWorkspaceKeyBytes,
  importWorkspaceKey,
} from "./crypto";
import { SyncEngine, SyncEngineError } from "./engine";
import { MemoryDriveServer } from "./memory-transport";
import { reconcileExcalidrawElements } from "./merge";
import {
  exportWorkspaceKeyCode,
  formatSyncKeyForExport,
  importWorkspaceKeyFromCode,
  parseSyncKeyFromImport,
} from "./workspace-key";

const ACCOUNT_A = {
  displayName: "Owner",
  emailAddress: "owner@example.com",
  permissionId: "perm_owner_001",
};

const ACCOUNT_OTHER = {
  displayName: "Other",
  emailAddress: "other@example.com",
  permissionId: "perm_other_999",
};

function makeProject(overrides: Partial<Project> = {}): Project {
  const now = 1_700_000_000_000;
  return {
    id: "proj_1",
    name: "Alpha",
    slug: "AL",
    icon: "Layout",
    position: 0,
    lastTaskNumber: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeColumn(overrides: Partial<Column> = {}): Column {
  const now = 1_700_000_000_000;
  return {
    id: "col_1",
    projectId: "proj_1",
    name: "To Do",
    slug: columnSlug("to-do"),
    position: 0,
    isFinal: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeTask(overrides: Partial<Task> = {}): Task {
  const now = 1_700_000_000_000;
  return {
    id: "task_1",
    projectId: "proj_1",
    columnId: "col_1",
    status: columnSlug("to-do"),
    title: "Initial task",
    description: "Initial desc",
    position: 0,
    number: 1,
    priority: "medium",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeElement(
  id: string,
  version: number,
  versionNonce: number,
  extra: Record<string, unknown> = {},
): ExcalidrawElement {
  return {
    id,
    type: "rectangle",
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    angle: 0,
    strokeColor: "#000",
    backgroundColor: "transparent",
    fillStyle: "solid",
    strokeWidth: 1,
    strokeStyle: "solid",
    roughness: 1,
    opacity: 100,
    groupIds: [],
    frameId: null,
    roundness: null,
    seed: 1,
    version,
    versionNonce,
    isDeleted: false,
    boundElements: null,
    updated: 1_700_000_000_000 + version,
    link: null,
    locked: false,
    ...extra,
  } as unknown as ExcalidrawElement;
}

async function setupTwoSyncedDevices(server: MemoryDriveServer) {
  const dbA = createTestDb();
  const dbB = createTestDb();
  await Promise.all([dbA.open(), dbB.open()]);

  const engineA = new SyncEngine(dbA, server.createClient(ACCOUNT_A), {
    deviceName: "Device A",
  });
  const engineB = new SyncEngine(dbB, server.createClient(ACCOUNT_A), {
    deviceName: "Device B",
  });

  // Device A initializes workspace on Drive
  await engineA.syncOnce();
  const keyCode = await exportWorkspaceKeyCode(dbA);
  expect(keyCode).toBeTruthy();

  // Device B imports the workspace key and joins
  await importWorkspaceKeyFromCode(dbB, keyCode!);
  await engineB.syncOnce();

  return { dbA, dbB, engineA, engineB, keyCode: keyCode! };
}

describe("Phase 3 crypto envelopes & HMAC attachment naming", () => {
  it("encrypts/decrypts .nbx envelopes and rejects tampered plaintext headers", async () => {
    const raw = generateWorkspaceKeyBytes();
    const key = await importWorkspaceKey(raw);
    const bytes = await encryptNbxJson(
      "nanoboard-x-sync-batch",
      1,
      { hello: "world", seq: 7 },
      key,
    );

    const { header, payload } = await decryptNbxJson<{
      hello: string;
      seq: number;
    }>(bytes, "nanoboard-x-sync-batch", key);
    expect(header).toEqual({
      format: "nanoboard-x-sync-batch",
      version: 1,
      keyVersion: 1,
    });
    expect(payload).toEqual({ hello: "world", seq: 7 });

    // Tamper keyVersion in plaintext header -> AAD mismatch must fail decryption
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Record<
      string,
      unknown
    >;
    parsed.keyVersion = 2;
    const tampered = new TextEncoder().encode(JSON.stringify(parsed));
    await expect(
      decryptNbxJson(tampered, "nanoboard-x-sync-batch", key),
    ).rejects.toThrow();
  });

  it("derives workspace-keyed HMAC attachment IDs that resist unkeyed guessing", async () => {
    const key1 = generateWorkspaceKeyBytes();
    const key2 = generateWorkspaceKeyBytes();
    const att1 = await deriveAttachmentKey(key1);
    const att2 = await deriveAttachmentKey(key2);
    const content = new TextEncoder().encode("secret-photo-bytes");

    const id1a = await computeAttachmentHmacId(att1.key, content);
    const id1b = await computeAttachmentHmacId(att1.key, content);
    const id2 = await computeAttachmentHmacId(att2.key, content);

    expect(id1a).toMatch(/^[0-9a-f]{64}$/);
    expect(id1a).toBe(id1b);
    expect(id1a).not.toBe(id2);
  });

  it("formats and validates interim export/import sync key codes", () => {
    const raw = generateWorkspaceKeyBytes();
    const code = formatSyncKeyForExport(raw);
    expect(code.startsWith("nbx1_")).toBe(true);
    const decoded = parseSyncKeyFromImport(`  ${code}  `);
    expect(Array.from(decoded)).toEqual(Array.from(raw));

    expect(() => parseSyncKeyFromImport("invalid_key")).toThrow();
    expect(() => parseSyncKeyFromImport("nbx1_short")).toThrow();
  });
});

describe("Phase 3 multi-device SyncEngine convergence", () => {
  it("merges concurrent offline edits to same task (disjoint fields + same-field conflict)", async () => {
    const server = new MemoryDriveServer();
    const { dbA, dbB, engineA, engineB } = await setupTwoSyncedDevices(server);

    await dbA.projects.add(makeProject());
    await dbA.columns.add(makeColumn());
    await dbA.tasks.add(makeTask());
    await engineA.syncOnce();
    await engineB.syncOnce();

    // Concurrent offline edits:
    // A edits title (t1) and priority (high)
    // B edits title (t2, later) and description ("Updated by B")
    await dbA.tasks.update("task_1", {
      title: "Title from A",
      priority: "high",
    });
    await new Promise((r) => setTimeout(r, 5));
    await dbB.tasks.update("task_1", {
      title: "Title from B",
      description: "Updated by B",
    });

    await engineA.syncOnce();
    await engineB.syncOnce();
    await engineA.syncOnce();

    const taskA = stripSyncMetadata((await dbA.tasks.get("task_1"))!);
    const taskB = stripSyncMetadata((await dbB.tasks.get("task_1"))!);

    expect(taskA).toEqual(taskB);
    // Disjoint fields both preserved!
    expect(taskA.priority).toBe("high");
    expect(taskA.description).toBe("Updated by B");
    // Later HLC wins title silently (LWW fields do not create user-visible conflicts)
    expect(taskA.title).toBe("Title from B");

    const conflictsA = await dbA.syncConflicts.toArray();
    const conflictsB = await dbB.syncConflicts.toArray();
    expect(conflictsA.some((c) => c.kind === "field_conflict")).toBe(false);
    expect(conflictsB.some((c) => c.kind === "field_conflict")).toBe(false);
  });

  it("handles delete vs edit without silent data loss (edit wins & resurrects)", async () => {
    const server = new MemoryDriveServer();
    const { dbA, dbB, engineA, engineB } = await setupTwoSyncedDevices(server);

    await dbA.projects.add(makeProject());
    await dbA.columns.add(makeColumn());
    await dbA.tasks.add(makeTask({ id: "task_del", title: "Original" }));
    await engineA.syncOnce();
    await engineB.syncOnce();

    // Offline: Device A deletes task_del; Device B edits task_del
    await dbA.tasks.delete("task_del");
    await new Promise((r) => setTimeout(r, 5));
    await dbB.tasks.update("task_del", { title: "Edited offline by B" });

    await engineA.syncOnce();
    await engineB.syncOnce();
    await engineA.syncOnce();

    const taskA = await dbA.tasks.get("task_del");
    const taskB = await dbB.tasks.get("task_del");
    expect(taskA?.title).toBe("Edited offline by B");
    expect(taskB?.title).toBe("Edited offline by B");

    const conflictsA = await dbA.syncConflicts.toArray();
    const conflictsB = await dbB.syncConflicts.toArray();
    expect(conflictsA.some((c) => c.kind === "delete_vs_edit")).toBe(true);
    expect(conflictsB.some((c) => c.kind === "delete_vs_edit")).toBe(true);
  });

  it("resolves concurrent task number collisions (&[projectId+number]) deterministically", async () => {
    const server = new MemoryDriveServer();
    const { dbA, dbB, engineA, engineB } = await setupTwoSyncedDevices(server);

    await dbA.projects.add(makeProject({ lastTaskNumber: 1 }));
    await dbA.columns.add(makeColumn());
    await dbA.tasks.add(makeTask({ id: "task_1", number: 1 }));
    await engineA.syncOnce();
    await engineB.syncOnce();

    // Both devices offline create task #2
    await dbA.tasks.add(
      makeTask({ id: "task_from_a", number: 2, title: "A task" }),
    );
    await new Promise((r) => setTimeout(r, 5));
    await dbB.tasks.add(
      makeTask({ id: "task_from_b", number: 2, title: "B task" }),
    );

    await engineA.syncOnce();
    await engineB.syncOnce();
    await engineA.syncOnce();

    const tasksA = (await dbA.tasks.orderBy("id").toArray()).map(
      stripSyncMetadata,
    );
    const tasksB = (await dbB.tasks.orderBy("id").toArray()).map(
      stripSyncMetadata,
    );

    expect(tasksA).toEqual(tasksB);
    expect(tasksA.find((t) => t.id === "task_from_a")?.number).toBe(2);
    expect(tasksA.find((t) => t.id === "task_from_b")?.number).toBe(3);
    expect((await dbA.projects.get("proj_1"))?.lastTaskNumber).toBe(3);
    expect((await dbB.projects.get("proj_1"))?.lastTaskNumber).toBe(3);
  });

  it("deduplicates concurrent same-name labels (&[projectId+name]) and re-points taskLabels", async () => {
    const server = new MemoryDriveServer();
    const { dbA, dbB, engineA, engineB } = await setupTwoSyncedDevices(server);

    await dbA.projects.add(makeProject());
    await dbA.columns.add(makeColumn());
    await dbA.tasks.add(makeTask({ id: "task_1", number: 1 }));
    await dbA.tasks.add(makeTask({ id: "task_2", number: 2 }));
    await engineA.syncOnce();
    await engineB.syncOnce();

    const now = 1_700_000_001_000;
    const labelA: Label = {
      id: "lbl_aaa",
      projectId: "proj_1",
      name: "Bug",
      color: "red",
      createdAt: now,
      updatedAt: now,
    };
    const labelB: Label = {
      id: "lbl_zzz",
      projectId: "proj_1",
      name: "Bug",
      color: "orange",
      createdAt: now,
      updatedAt: now,
    };

    await dbA.labels.add(labelA);
    await dbA.taskLabels.add({ taskId: "task_1", labelId: "lbl_aaa" });

    await dbB.labels.add(labelB);
    await dbB.taskLabels.add({ taskId: "task_2", labelId: "lbl_zzz" });

    await engineA.syncOnce();
    await engineB.syncOnce();
    await engineA.syncOnce();

    const labelsA = await dbA.labels.toArray();
    const labelsB = await dbB.labels.toArray();
    expect(labelsA).toHaveLength(1);
    expect(labelsB).toHaveLength(1);
    expect(labelsA[0].id).toBe("lbl_aaa");
    expect(labelsB[0].id).toBe("lbl_aaa");

    const joinsA = (await dbA.taskLabels.toArray())
      .map((j) => `${j.taskId}:${j.labelId}`)
      .sort();
    const joinsB = (await dbB.taskLabels.toArray())
      .map((j) => `${j.taskId}:${j.labelId}`)
      .sort();
    expect(joinsA).toEqual(["task_1:lbl_aaa", "task_2:lbl_aaa"]);
    expect(joinsB).toEqual(["task_1:lbl_aaa", "task_2:lbl_aaa"]);
  });

  it("creates identical deterministic Conflict Copy on concurrent TipTap page edits", async () => {
    const server = new MemoryDriveServer();
    const { dbA, dbB, engineA, engineB } = await setupTwoSyncedDevices(server);

    const now = 1_700_000_000_000;
    const page: Page = {
      id: "page_1",
      projectId: "proj_1",
      title: "Architecture Notes",
      logo: null,
      isFavorite: false,
      isLocked: false,
      createdAt: now,
      updatedAt: now,
    };
    const content: PageContent = {
      pageId: "page_1",
      projectId: "proj_1",
      contentJson: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Base" }] }] },
      contentText: "Base",
    };

    await dbA.projects.add(makeProject());
    await dbA.pages.add(page);
    await dbA.pageContents.add(content);
    await engineA.syncOnce();
    await engineB.syncOnce();

    // Concurrent offline edits to page_1 content
    await dbA.pageContents.update("page_1", {
      contentJson: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Draft from A" }] }] },
      contentText: "Draft from A",
    });
    await new Promise((r) => setTimeout(r, 5));
    await dbB.pageContents.update("page_1", {
      contentJson: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Draft from B" }] }] },
      contentText: "Draft from B",
    });

    await engineA.syncOnce();
    await engineB.syncOnce();
    await engineA.syncOnce();

    const pagesA = (await dbA.pages.orderBy("id").toArray()).map(
      stripSyncMetadata,
    );
    const pagesB = (await dbB.pages.orderBy("id").toArray()).map(
      stripSyncMetadata,
    );
    expect(pagesA).toHaveLength(2);
    expect(pagesA).toEqual(pagesB);

    const copyPage = pagesA.find((p) => p.id !== "page_1")!;
    expect(copyPage.title).toContain("Conflict copy - Architecture Notes");

    const origContentA = await dbA.pageContents.get("page_1");
    const copyContentA = await dbA.pageContents.get(copyPage.id);
    const origContentB = await dbB.pageContents.get("page_1");
    const copyContentB = await dbB.pageContents.get(copyPage.id);

    // Higher HLC (Device B) keeps original slot; Device A's draft is preserved in conflict copy
    expect(origContentA?.contentText).toBe("Draft from B");
    expect(origContentB?.contentText).toBe("Draft from B");
    expect(copyContentA?.contentText).toBe("Draft from A");
    expect(copyContentB?.contentText).toBe("Draft from A");

    expect(
      (await dbA.syncConflicts.toArray()).some(
        (c) => c.kind === "page_conflict_copy",
      ),
    ).toBe(true);
    expect(
      (await dbB.syncConflicts.toArray()).some(
        (c) => c.kind === "page_conflict_copy",
      ),
    ).toBe(true);
  });

  it("reconciles concurrent whiteboard element edits while keeping isDeleted tombstones and local appState", async () => {
    const server = new MemoryDriveServer();
    const { dbA, dbB, engineA, engineB } = await setupTwoSyncedDevices(server);

    const now = 1_700_000_000_000;
    const baseBoard: Whiteboard = {
      id: "wb_1",
      projectId: "proj_1",
      elements: [makeElement("el_0", 1, 100), makeElement("el_shared", 1, 200)],
      appState: { scrollX: 10, scrollY: 20 },
      files: {},
      createdAt: now,
      updatedAt: now,
    };

    await dbA.projects.add(makeProject());
    await dbA.whiteboards.add(baseBoard);
    await engineA.syncOnce();
    await engineB.syncOnce();

    // Give Device B its own local appState
    await dbB.whiteboards.update("wb_1", {
      appState: { scrollX: 999, scrollY: 888 },
    });

    // Offline concurrent element edits:
    // Device A deletes el_0 (isDeleted: true, v2) and adds el_from_a
    await dbA.whiteboards.update("wb_1", {
      elements: [
        makeElement("el_0", 2, 101, { isDeleted: true }),
        makeElement("el_shared", 2, 500, { x: 42 }),
        makeElement("el_from_a", 1, 300),
      ],
      appState: { scrollX: 111, scrollY: 222 },
      updatedAt: now + 10,
    });

    // Device B adds el_from_b and updates el_shared with same version (2) but lower versionNonce (50 < 500)
    await dbB.whiteboards.update("wb_1", {
      elements: [
        makeElement("el_0", 1, 100),
        makeElement("el_shared", 2, 50, { x: 77 }),
        makeElement("el_from_b", 1, 400),
      ],
      appState: { scrollX: 999, scrollY: 888 },
      updatedAt: now + 20,
    });

    await engineA.syncOnce();
    await engineB.syncOnce();
    await engineA.syncOnce();

    const wbA = (await dbA.whiteboards.get("wb_1"))!;
    const wbB = (await dbB.whiteboards.get("wb_1"))!;

    expect(wbA.elements).toEqual(wbB.elements);
    expect(wbA.elements.find((e) => e.id === "el_0")?.isDeleted).toBe(true);
    expect(wbA.elements.find((e) => e.id === "el_from_a")).toBeTruthy();
    expect(wbA.elements.find((e) => e.id === "el_from_b")).toBeTruthy();
    // Tie-breaker: lower versionNonce (50 < 500) wins -> x === 77
    expect(wbA.elements.find((e) => e.id === "el_shared")?.x).toBe(77);
    // appState stays strictly local-only
    expect(wbA.appState).toEqual({ scrollX: 111, scrollY: 222 });
    expect(wbB.appState).toEqual({ scrollX: 999, scrollY: 888 });

    // Unit-check reconcileExcalidrawElements commutativity
    const r1 = reconcileExcalidrawElements(wbA.elements, wbB.elements);
    const r2 = reconcileExcalidrawElements(wbB.elements, wbA.elements);
    expect(r1).toEqual(r2);
  });

  it("recovers cleanly from interrupted upload retry without creating duplicate Drive files (409 idempotency)", async () => {
    const server = new MemoryDriveServer();
    const { dbA, dbB, engineA, engineB } = await setupTwoSyncedDevices(server);

    await dbA.projects.add(makeProject());
    await dbA.columns.add(makeColumn());
    await dbA.tasks.add(makeTask({ id: "task_retry", title: "Retry safe" }));

    // Simulate network drop AFTER Drive already persisted the upload!
    server.failNextUploadAfterCreateCount = 1;
    await expect(engineA.syncOnce()).rejects.toThrow(/timeout/i);

    const filesAfterFailure = server.getAllFiles();
    const changeFilesAfterFail = filesAfterFailure.filter((f) =>
      f.name.endsWith(".nbx") && /^\d{6}\.nbx$/.test(f.name),
    );
    expect(changeFilesAfterFail).toHaveLength(1);

    // Retry sync: must reuse the exact same pre-generated fileId (409 = already done)
    const retryRes = await engineA.syncOnce();
    expect(retryRes.pushedBatches).toBe(1);

    const changeFilesAfterRetry = server
      .getAllFiles()
      .filter((f) => /^\d{6}\.nbx$/.test(f.name));
    expect(changeFilesAfterRetry).toHaveLength(1);
    expect(changeFilesAfterRetry[0].id).toBe(changeFilesAfterFail[0].id);

    // Device B pulls cleanly
    await engineB.syncOnce();
    expect((await dbB.tasks.get("task_retry"))?.title).toBe("Retry safe");
  });

  it("deduplicates duplicate ops and handles out-of-order file arrival + expired pageToken fallback", async () => {
    const server = new MemoryDriveServer();
    const { dbA, dbB, engineA, engineB } = await setupTwoSyncedDevices(server);

    await dbA.projects.add(makeProject());
    await dbA.columns.add(makeColumn());
    await dbA.tasks.add(makeTask({ id: "t_1", number: 1, title: "First" }));
    await engineA.syncOnce(); // uploads 000001.nbx

    await dbA.tasks.add(makeTask({ id: "t_2", number: 2, title: "Second" }));
    await engineA.syncOnce(); // uploads 000002.nbx

    // Simulate out-of-order arrival: pretend B already saw seq 2 in its cursor
    const devAId = (await dbA.syncMeta.get("deviceId"))?.value as string;
    await dbB.syncRemoteCursors.put({
      deviceId: devAId,
      lastSeq: 0,
      seenSeqs: [2],
      updatedAt: Date.now(),
    });

    // Also expire B's pageToken so changes.list returns 410 and falls back to files.list
    server.expireOldPageTokens();

    const pullRes = await engineB.syncOnce();
    // Should still download and apply 000001.nbx (seq 1) and advance lastSeq to 2!
    expect(pullRes.pulledFiles).toBe(1);
    expect((await dbB.tasks.get("t_1"))?.title).toBe("First");
    const cursor = await dbB.syncRemoteCursors.get(devAId);
    expect(cursor?.lastSeq).toBe(2);
    expect(cursor?.seenSeqs).toEqual([]);

    // Re-running with forceFullList skips already-applied files cleanly
    const secondPull = await engineB.syncOnce({ forceFullList: true });
    expect(secondPull.pulledFiles).toBe(0);
    expect(secondPull.appliedOps).toBe(0);
  });

  it("handles a device returning after >30 days offline with pending local changes (3 devices)", async () => {
    const server = new MemoryDriveServer();
    const { dbA, dbB, engineA, engineB, keyCode } =
      await setupTwoSyncedDevices(server);

    const dbC = createTestDb();
    await dbC.open();
    const engineC = new SyncEngine(dbC, server.createClient(ACCOUNT_A), {
      deviceName: "Device C",
    });
    await importWorkspaceKeyFromCode(dbC, keyCode);
    await engineC.syncOnce();

    const baseTime = 1_700_000_000_000;
    const fortyFiveDaysMs = 45 * 24 * 60 * 60 * 1000;

    await dbA.projects.add(makeProject());
    await dbA.columns.add(makeColumn());
    await dbA.tasks.add(makeTask({ id: "t_base", number: 1, title: "Day 0" }));
    await engineA.syncOnce({ nowMs: baseTime });
    await engineB.syncOnce({ nowMs: baseTime });
    await engineC.syncOnce({ nowMs: baseTime });

    // Device B goes offline for 45 days and makes local edits while offline
    await dbB.tasks.add(
      makeTask({ id: "t_b_offline", number: 2, title: "Created offline on B" }),
    );
    await dbB.tasks.update("t_base", { description: "Edited offline by B" });

    // Meanwhile Device A and Device C keep editing over 45 days
    await dbA.tasks.update("t_base", { title: "Updated by A on Day 20" });
    await engineA.syncOnce({ nowMs: baseTime + 20 * 86_400_000 });
    await engineC.syncOnce({ nowMs: baseTime + 20 * 86_400_000 });

    await dbC.tasks.add(
      makeTask({ id: "t_c_day40", number: 2, title: "Created by C on Day 40" }),
    );
    await engineC.syncOnce({ nowMs: baseTime + 40 * 86_400_000 });
    await engineA.syncOnce({ nowMs: baseTime + 40 * 86_400_000 });

    // Simulate expired pageToken after 45 days offline
    server.expireOldPageTokens();

    // Device B returns on Day 45: pulls first, merges, pushes its pending outbox
    const returnTime = baseTime + fortyFiveDaysMs;
    await engineB.syncOnce({ nowMs: returnTime });
    await engineA.syncOnce({ nowMs: returnTime + 1000 });
    await engineC.syncOnce({ nowMs: returnTime + 2000 });
    await engineB.syncOnce({ nowMs: returnTime + 3000 });

    const tasksA = (await dbA.tasks.orderBy("id").toArray()).map(
      stripSyncMetadata,
    );
    const tasksB = (await dbB.tasks.orderBy("id").toArray()).map(
      stripSyncMetadata,
    );
    const tasksC = (await dbC.tasks.orderBy("id").toArray()).map(
      stripSyncMetadata,
    );

    expect(tasksA).toEqual(tasksB);
    expect(tasksB).toEqual(tasksC);
    expect(tasksA).toHaveLength(3);
    // Both A's title edit and B's offline description edit survived!
    const baseTask = tasksA.find((t) => t.id === "t_base")!;
    expect(baseTask.title).toBe("Updated by A on Day 20");
    expect(baseTask.description).toBe("Edited offline by B");
    // Both offline-created tasks survived with unique numbers!
    expect(tasksA.find((t) => t.id === "t_b_offline")).toBeTruthy();
    expect(tasksA.find((t) => t.id === "t_c_day40")).toBeTruthy();
    const nums = new Set(tasksA.map((t) => t.number));
    expect(nums.size).toBe(3);
  });

  it("blocks sync when a different Google account connects (permissionId mismatch)", async () => {
    const server = new MemoryDriveServer();
    const { keyCode } = await setupTwoSyncedDevices(server);

    const dbWrong = createTestDb();
    await dbWrong.open();
    await importWorkspaceKeyFromCode(dbWrong, keyCode);
    const engineWrong = new SyncEngine(
      dbWrong,
      server.createClient(ACCOUNT_OTHER),
    );

    await expect(engineWrong.syncOnce()).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SyncEngineError && err.code === "account_mismatch",
    );
  });

  it("replaces demo-untouched local DB cleanly without leaking demo seed into Drive", async () => {
    const server = new MemoryDriveServer();
    const dbA = createTestDb();
    await dbA.open();
    await dbA.projects.add(makeProject({ id: "real_proj", name: "Real Work" }));

    const engineA = new SyncEngine(dbA, server.createClient(ACCOUNT_A));
    await engineA.syncOnce();
    const keyCode = (await exportWorkspaceKeyCode(dbA))!;

    // Device B is a fresh install seeded with demo workspace (isDemoUntouched = true)
    const dbB = createTestDb();
    await dbB.open();
    await seedDatabase(dbB);
    expect((await dbB.projects.count()) > 0).toBe(true);

    await importWorkspaceKeyFromCode(dbB, keyCode);
    const engineB = new SyncEngine(dbB, server.createClient(ACCOUNT_A));
    await engineB.syncOnce();
    await engineA.syncOnce();

    // Neither Device B nor Device A has any demo seed projects — only Real Work!
    const projsB = await dbB.projects.toArray();
    const projsA = await dbA.projects.toArray();
    expect(projsB.map((p) => p.id)).toEqual(["real_proj"]);
    expect(projsA.map((p) => p.id)).toEqual(["real_proj"]);
  });

  it("prompts for joinMode when joining device already has user-created local data", async () => {
    const server = new MemoryDriveServer();
    const dbA = createTestDb();
    await dbA.open();
    await dbA.projects.add(makeProject({ id: "proj_a", name: "From A", slug: "FA" }));
    const engineA = new SyncEngine(dbA, server.createClient(ACCOUNT_A));
    await engineA.syncOnce();
    const keyCode = (await exportWorkspaceKeyCode(dbA))!;

    const dbB = createTestDb();
    await dbB.open();
    await dbB.projects.add(makeProject({ id: "proj_b", name: "From B", slug: "FB" }));
    await importWorkspaceKeyFromCode(dbB, keyCode);
    const engineB = new SyncEngine(dbB, server.createClient(ACCOUNT_A));

    await expect(engineB.syncOnce()).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SyncEngineError && err.code === "needs_join_choice",
    );

    // Choose merge -> both projects survive on both devices!
    await engineB.syncOnce({ joinMode: "merge" });
    await engineA.syncOnce();

    expect((await dbA.projects.orderBy("id").toArray()).map((p) => p.id)).toEqual([
      "proj_a",
      "proj_b",
    ]);
    expect((await dbB.projects.orderBy("id").toArray()).map((p) => p.id)).toEqual([
      "proj_a",
      "proj_b",
    ]);
  });
});
