import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { createTestDb } from "@/lib/db/test-db";
import { createPage, savePageContent, updatePageTitle } from "@/lib/db/pages";
import { columnSlug, type Project, type Task } from "@/lib/db/schema";
import { SyncEngine } from "./engine";
import { MemoryDriveServer } from "./memory-transport";
import { threeWayMergePageContent } from "./page-content-merge";
import {
  isEmptyPageContent,
  isPageContentMeaningfullyEqual,
} from "./page-content-normalize";
import {
  computeAdaptivePollIntervalMs,
  SYNC_ACTIVE_POLL_MS,
  SYNC_DEBOUNCE_MS,
  SYNC_DEEP_IDLE_POLL_MS,
  SYNC_IDLE_POLL_MS,
  SYNC_MAX_DEBOUNCE_WAIT_MS,
} from "./runtime";
import {
  exportWorkspaceKeyCode,
  importWorkspaceKeyFromCode,
} from "./workspace-key";

const ACCOUNT_A = {
  displayName: "Owner",
  emailAddress: "owner@example.com",
  permissionId: "perm_owner_v2",
};

function makeProject(overrides: Partial<Project> = {}): Project {
  const now = 1_700_000_000_000;
  return {
    id: "proj_1",
    name: "Work",
    slug: "WR",
    icon: "folder",
    description: "",
    position: 0,
    lastTaskNumber: 3,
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
    columnId: "col_todo",
    status: columnSlug("todo"),
    number: 4,
    title: "Task",
    description: "",
    priority: "medium",
    position: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

async function setupTwoSyncedDevices(server: MemoryDriveServer) {
  const dbA = createTestDb();
  const dbB = createTestDb();
  await Promise.all([dbA.open(), dbB.open()]);

  const engineA = new SyncEngine(dbA, server.createClient(ACCOUNT_A), {
    deviceName: "Chrome A",
  });
  const engineB = new SyncEngine(dbB, server.createClient(ACCOUNT_A), {
    deviceName: "Chrome B",
  });

  await engineA.syncOnce();
  const keyCode = await exportWorkspaceKeyCode(dbA);
  expect(keyCode).toBeTruthy();
  await importWorkspaceKeyFromCode(dbB, keyCode!);
  await engineB.syncOnce();
  return { dbA, dbB, engineA, engineB };
}

describe("Sync v2: false-conflict elimination, 3-way page merge & low-latency polling", () => {
  it("normalizes TipTap UniqueID attrs and trailing empty paragraphs without creating outbox ops", async () => {
    const db = createTestDb();
    await db.open();

    await db.projects.add(makeProject());
    const pageId = await createPage(db, "proj_1", { title: "" });
    const outboxAfterCreate = await db.syncOutbox.count();
    const beforeRow = await db.pageContents.get(pageId);

    // TipTap UniqueID adds random id attributes + trailing empty paragraph on mount
    await savePageContent(db, pageId, {
      type: "doc",
      content: [
        { type: "paragraph", attrs: { id: "cuid_random_1", textAlign: null } },
        { type: "paragraph", attrs: { id: "cuid_random_2" } },
      ],
    });

    // Middleware put directly with UniqueID attrs should also be a no-op
    await db.pageContents.put({
      pageId,
      projectId: "proj_1",
      contentJson: {
        type: "doc",
        content: [{ type: "paragraph", attrs: { id: "cuid_random_3" } }],
      },
      contentText: "",
    });

    const outboxAfterNormalize = await db.syncOutbox.count();
    const afterRow = await db.pageContents.get(pageId);
    expect(outboxAfterNormalize).toBe(outboxAfterCreate);
    expect(afterRow?._rev).toBe(beforeRow?._rev);

    expect(
      isPageContentMeaningfullyEqual(
        { type: "doc", content: [{ type: "paragraph" }] },
        {
          type: "doc",
          content: [
            { type: "paragraph", attrs: { id: "abc" } },
            { type: "paragraph" },
          ],
        },
      ),
    ).toBe(true);
    expect(
      isEmptyPageContent({
        type: "doc",
        content: [{ type: "paragraph", attrs: { id: "xyz" } }],
      }),
    ).toBe(true);

    await db.delete();
  });

  it("produces zero conflicts on create-page -> sync -> open on B -> edit title & body -> sync loop", async () => {
    const server = new MemoryDriveServer();
    const { dbA, dbB, engineA, engineB } = await setupTwoSyncedDevices(server);

    await dbA.projects.add(makeProject());
    const pageId = await createPage(dbA, "proj_1", { title: "" });
    await engineA.syncOnce();
    await engineB.syncOnce();

    // Device B opens the new Untitled page (TipTap adds UniqueID attrs)
    await savePageContent(dbB, pageId, {
      type: "doc",
      content: [{ type: "paragraph", attrs: { id: "b_mount_id" } }],
    });
    expect(
      await dbB.syncOutbox.where("status").equals("pending").count(),
    ).toBe(0);

    // Device A names it "Hii" and types body text across multiple autosaves
    await updatePageTitle(dbA, pageId, "Hii");
    await savePageContent(dbA, pageId, {
      type: "doc",
      content: [
        {
          type: "paragraph",
          attrs: { id: "a_p1" },
          content: [{ type: "text", text: "Hello" }],
        },
      ],
    });
    await savePageContent(dbA, pageId, {
      type: "doc",
      content: [
        {
          type: "paragraph",
          attrs: { id: "a_p1" },
          content: [{ type: "text", text: "Hello from A" }],
        },
      ],
    });

    await engineA.syncOnce();
    await engineB.syncOnce();

    // Device B edits the page after receiving A's changes
    await savePageContent(dbB, pageId, {
      type: "doc",
      content: [
        {
          type: "paragraph",
          attrs: { id: "b_p1" },
          content: [{ type: "text", text: "Hello from A and B" }],
        },
      ],
    });

    await engineB.syncOnce();
    await engineA.syncOnce();

    expect(await dbA.pages.count()).toBe(1);
    expect(await dbB.pages.count()).toBe(1);
    expect((await dbA.pages.get(pageId))?.title).toBe("Hii");
    expect((await dbB.pages.get(pageId))?.title).toBe("Hii");
    expect((await dbA.pageContents.get(pageId))?.contentText).toBe(
      "Hello from A and B",
    );
    expect((await dbB.pageContents.get(pageId))?.contentText).toBe(
      "Hello from A and B",
    );
    expect(await dbA.syncConflicts.count()).toBe(0);
    expect(await dbB.syncConflicts.count()).toBe(0);

    await dbA.delete();
    await dbB.delete();
  });

  it("auto-merges disjoint offline edits to different paragraphs via 3-way block merge with zero conflicts", async () => {
    const server = new MemoryDriveServer();
    const { dbA, dbB, engineA, engineB } = await setupTwoSyncedDevices(server);

    await dbA.projects.add(makeProject());
    const pageId = await createPage(dbA, "proj_1", {
      title: "Meeting Notes",
      contentJson: {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "Intro" }] },
          { type: "paragraph", content: [{ type: "text", text: "Agenda" }] },
        ],
      },
    });
    await engineA.syncOnce();
    await engineB.syncOnce();

    // Offline: A edits paragraph 1; B edits paragraph 2
    await savePageContent(dbA, pageId, {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "Intro updated by A" }],
        },
        { type: "paragraph", content: [{ type: "text", text: "Agenda" }] },
      ],
    });
    await savePageContent(dbB, pageId, {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "Intro" }] },
        {
          type: "paragraph",
          content: [{ type: "text", text: "Agenda updated by B" }],
        },
      ],
    });

    await engineA.syncOnce();
    await engineB.syncOnce();
    await engineA.syncOnce();

    expect(await dbA.pages.count()).toBe(1);
    expect(await dbB.pages.count()).toBe(1);
    expect((await dbA.pageContents.get(pageId))?.contentText).toBe(
      "Intro updated by A\nAgenda updated by B",
    );
    expect((await dbB.pageContents.get(pageId))?.contentText).toBe(
      "Intro updated by A\nAgenda updated by B",
    );
    expect(await dbA.syncConflicts.count()).toBe(0);
    expect(await dbB.syncConflicts.count()).toBe(0);

    await dbA.delete();
    await dbB.delete();
  });

  it("creates at most ONE conflict copy when a remote device makes multiple sequential offline edits to the same block", async () => {
    const server = new MemoryDriveServer();
    const { dbA, dbB, engineA, engineB } = await setupTwoSyncedDevices(server);

    await dbA.projects.add(makeProject());
    const pageId = await createPage(dbA, "proj_1", {
      title: "Spec",
      contentJson: {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "Original" }] },
        ],
      },
    });
    await engineA.syncOnce();
    await engineB.syncOnce();

    // Device A makes 3 sequential offline edits to the same paragraph
    await savePageContent(dbA, pageId, {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "A edit 1" }] },
      ],
    });
    await savePageContent(dbA, pageId, {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "A edit 2" }] },
      ],
    });
    await savePageContent(dbA, pageId, {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "A edit 3" }] },
      ],
    });

    await new Promise((r) => setTimeout(r, 5));
    // Device B concurrently edits the same paragraph
    await savePageContent(dbB, pageId, {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "B edit" }] },
      ],
    });

    await engineA.syncOnce();
    await engineB.syncOnce();
    await engineA.syncOnce();

    // Exactly 2 pages total (original + 1 conflict copy), NOT 4!
    expect(await dbA.pages.count()).toBe(2);
    expect(await dbB.pages.count()).toBe(2);
    expect(await dbA.syncConflicts.count()).toBe(1);
    expect(await dbB.syncConflicts.count()).toBe(1);

    const copyB = (await dbB.pages.toArray()).find((p) => p.id !== pageId)!;
    expect((await dbB.pageContents.get(pageId))?.contentText).toBe("B edit");
    expect((await dbB.pageContents.get(copyB.id))?.contentText).toBe(
      "A edit 3",
    );

    await dbA.delete();
    await dbB.delete();
  });

  it("merges projects.lastTaskNumber as max() and remaps colliding task numbers silently", async () => {
    const server = new MemoryDriveServer();
    const { dbA, dbB, engineA, engineB } = await setupTwoSyncedDevices(server);

    await dbA.projects.add(makeProject({ lastTaskNumber: 3 }));
    await engineA.syncOnce();
    await engineB.syncOnce();

    // Both devices create task #4 offline and bump lastTaskNumber to 4
    await dbA.tasks.add(makeTask({ id: "task_a4", number: 4, title: "From A" }));
    await dbA.projects.update("proj_1", { lastTaskNumber: 4 });
    await new Promise((r) => setTimeout(r, 5));
    await dbB.tasks.add(makeTask({ id: "task_b4", number: 4, title: "From B" }));
    await dbB.projects.update("proj_1", { lastTaskNumber: 4 });

    await engineA.syncOnce();
    await engineB.syncOnce();
    await engineA.syncOnce();

    const projA = await dbA.projects.get("proj_1");
    const projB = await dbB.projects.get("proj_1");
    expect(projA?.lastTaskNumber).toBe(5);
    expect(projB?.lastTaskNumber).toBe(5);

    const numsA = (await dbA.tasks.toArray()).map((t) => t.number).sort();
    const numsB = (await dbB.tasks.toArray()).map((t) => t.number).sort();
    expect(numsA).toEqual([4, 5]);
    expect(numsB).toEqual([4, 5]);

    // Zero user-visible conflicts for lastTaskNumber or task_number_remap!
    expect(await dbA.syncConflicts.count()).toBe(0);
    expect(await dbB.syncConflicts.count()).toBe(0);

    await dbA.delete();
    await dbB.delete();
  });

  it("fastPoll makes a single lightweight changes.list call when idle and syncs edits quickly", async () => {
    const server = new MemoryDriveServer();
    const { dbA, dbB, engineA } = await setupTwoSyncedDevices(server);

    let listChangesCalls = 0;
    let otherCalls = 0;
    const rawTransport = server.createClient(ACCOUNT_A);
    const countedTransport = new Proxy(rawTransport, {
      get(target, prop, receiver) {
        const val = Reflect.get(target, prop, receiver);
        if (typeof val !== "function") return val;
        return (...args: unknown[]) => {
          if (prop === "listChanges") listChangesCalls += 1;
          else otherCalls += 1;
          return (val as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });

    const fastEngineB = new SyncEngine(dbB, countedTransport, {
      deviceName: "Chrome B Fast",
    });
    // Bootstrap once
    await fastEngineB.syncOnce();

    // Reset counters and run an idle fastPoll
    listChangesCalls = 0;
    otherCalls = 0;
    const idleRes = await fastEngineB.syncOnce({ fastPoll: true });
    expect(idleRes.pulledFiles).toBe(0);
    expect(idleRes.pushedBatches).toBe(0);
    expect(listChangesCalls).toBe(1);
    expect(otherCalls).toBe(0);

    // Measure end-to-end sync latency (edit on A -> push -> fastPoll on B)
    await dbA.projects.add(makeProject());
    const tStart = performance.now();
    const pageId = await createPage(dbA, "proj_1", { title: "Fast Page" });
    await engineA.syncOnce({ fastPoll: true });
    await fastEngineB.syncOnce({ fastPoll: true });
    const elapsedMs = performance.now() - tStart;

    expect((await dbB.pages.get(pageId))?.title).toBe("Fast Page");
    expect(elapsedMs).toBeLessThan(2000);

    await dbA.delete();
    await dbB.delete();
  });

  it("uses low-latency debounce and adaptive polling intervals", () => {
    expect(SYNC_DEBOUNCE_MS).toBe(850);
    expect(SYNC_MAX_DEBOUNCE_WAIT_MS).toBe(3_000);
    expect(SYNC_ACTIVE_POLL_MS).toBe(5_000);
    expect(SYNC_IDLE_POLL_MS).toBe(15_000);
    expect(SYNC_DEEP_IDLE_POLL_MS).toBe(30_000);

    expect(computeAdaptivePollIntervalMs(0)).toBe(5_000);
    expect(computeAdaptivePollIntervalMs(30_000)).toBe(5_000);
    expect(computeAdaptivePollIntervalMs(60_000)).toBe(15_000);
    expect(computeAdaptivePollIntervalMs(120_000)).toBe(15_000);
    expect(computeAdaptivePollIntervalMs(180_000)).toBe(30_000);
  });

  it("threeWayMergePageContent returns null on overlapping edits to the same block", () => {
    const base = {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "Hi" }] }],
    };
    const local = {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "Hi A" }] }],
    };
    const remote = {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "Hi B" }] }],
    };
    expect(threeWayMergePageContent(base, local, remote)).toBeNull();
  });
});
