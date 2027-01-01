import Dexie from "dexie";
import { describe, expect, it } from "vitest";
import { applyBackupDocument } from "@/lib/backup/apply";
import { createBackupDocument } from "@/lib/backup/create";
import { NanoboardXDB } from "@/lib/db/db";
import { SYNCED_TABLES, columnSlug } from "@/lib/db/schema";
import { resetToSeed, seedDatabase } from "@/lib/db/seed";
import {
  buildTestContents,
  createTestDb,
  makePageAsset,
  makeTask,
  makeWhiteboard,
  makeWhiteboardPreview,
  seedTestDb,
  TEST_NOW,
} from "@/lib/db/test-db";
import {
  getIsDemoUntouched,
  getOrInitDeviceId,
  getPendingOutboxCount,
  runWithSyncOrigin,
  withRemoteOrigin,
} from "./middleware";

describe("Phase 2: Dexie v10 schema, DBCore outbox middleware & migration", () => {
  it("migrates a v9 database to v10, backfilling _hlc/_rev/_fieldHlc without altering user data or flooding outbox", async () => {
    const dbName = `nanoboard-x-v9-to-v10-${Date.now()}-${Math.random()}`;
    const v9 = new Dexie(dbName);
    v9.version(9).stores({
      projects: "&id, slug, position",
      columns: "&id, projectId, [projectId+position]",
      tasks:
        "&id, projectId, columnId, status, dueDate, parentId, [projectId+columnId+position], &[projectId+number]",
      labels: "&id, projectId, &[projectId+name]",
      taskLabels: "&[taskId+labelId], taskId, labelId",
      taskResources: "&id, taskId",
      stickies: "&id, position, createdAt, updatedAt",
      whiteboards: "&id, projectId, &[projectId]",
      whiteboardPreviews: "&projectId, updatedAt",
      pages: "&id, projectId, [projectId+updatedAt]",
      pageContents: "&pageId, projectId",
      pageAssets: "&id, pageId, projectId",
    });

    await v9.open();
    const contents = buildTestContents(TEST_NOW);
    await v9.table("projects").bulkAdd(contents.projects);
    await v9.table("columns").bulkAdd(contents.columns);
    await v9.table("tasks").bulkAdd(contents.tasks);
    await v9.table("labels").bulkAdd(contents.labels);
    await v9.table("taskLabels").bulkAdd(contents.taskLabels);
    await v9.table("taskResources").bulkAdd(contents.taskResources);
    await v9.table("stickies").bulkAdd(contents.stickies);
    await v9.table("whiteboards").bulkAdd(contents.whiteboards);
    await v9.table("whiteboardPreviews").bulkAdd(contents.whiteboardPreviews);
    await v9.table("pages").bulkAdd(contents.pages);
    await v9.table("pageContents").bulkAdd(contents.pageContents);
    await v9.table("pageAssets").bulkAdd(contents.pageAssets);
    await v9.close();

    const v10 = new NanoboardXDB(dbName);
    await v10.open();

    expect(v10.verno).toBe(10);
    // Outbox is empty after migration
    expect(await v10.syncOutbox.count()).toBe(0);

    // syncMeta initialized with deviceId and isDemoUntouched: false
    const deviceId = (await v10.syncMeta.get("deviceId"))?.value;
    expect(typeof deviceId).toBe("string");
    expect((deviceId as string).startsWith("dev_")).toBe(true);
    expect(await getIsDemoUntouched(v10)).toBe(false);

    // All 11 synced tables preserved rows and received _hlc, _rev: 1, _fieldHlc
    for (const tableName of SYNCED_TABLES) {
      const rows = (await v10.table(tableName).toArray()) as Record<
        string,
        unknown
      >[];
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        expect(typeof row._hlc).toBe("string");
        expect(row._rev).toBe(1);
        expect(typeof row._fieldHlc).toBe("object");
      }
    }

    // User-visible fields intact
    const task1 = await v10.tasks.get("task-1");
    expect(task1?.title).toBe("Test task");
    expect(task1?.number).toBe(1);

    // whiteboardPreviews is local-only and was not stamped
    const preview = (await v10.whiteboardPreviews.get("project-1")) as unknown as Record<
      string,
      unknown
    >;
    expect(preview.dataUrl).toBeDefined();
    expect("_hlc" in preview).toBe(false);

    // Unique index &[projectId+number] still enforced after upgrade
    await expect(
      v10.tasks.add(makeTask({ id: "dup-num", number: 1 })),
    ).rejects.toThrow();

    await v10.close();
    await Dexie.delete(dbName);
  });

  it("captures add, put (patch + unset), update, delete, bulk ops, and clear into syncOutbox + syncTombstones", async () => {
    const db = createTestDb();
    await db.open();

    // 1. add
    const t1 = makeTask({ id: "t-1", number: 1, title: "Initial" });
    await db.tasks.add(t1);

    let outbox = await db.syncOutbox.toArray();
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({
      table: "tasks",
      entityId: "t-1",
      opType: "put",
      baseRev: 0,
      status: "pending",
      schemaVersion: 10,
    });
    expect(outbox[0]?.fields?.title).toBe("Initial");

    // 2. update (Dexie reads + puts -> middleware records field-level patch)
    await db.tasks.update("t-1", { title: "Renamed", archivedAt: 1_800_000_000_000 });
    outbox = await db.syncOutbox.toArray();
    expect(outbox).toHaveLength(2);
    expect(outbox[1]).toMatchObject({
      table: "tasks",
      entityId: "t-1",
      opType: "patch",
      baseRev: 1,
      fields: { title: "Renamed", archivedAt: 1_800_000_000_000 },
    });

    // 3. unset optional field via put
    const stored = (await db.tasks.get("t-1"))!;
    const { archivedAt: _removed, ...restored } = stored;
    void _removed;
    await db.tasks.put(restored);
    outbox = await db.syncOutbox.toArray();
    expect(outbox).toHaveLength(3);
    expect(outbox[2]).toMatchObject({
      table: "tasks",
      entityId: "t-1",
      opType: "patch",
      baseRev: 2,
      unsetFields: ["archivedAt"],
    });

    // 4. bulkAdd on compound-key table (taskLabels)
    await db.taskLabels.bulkAdd([
      { taskId: "t-1", labelId: "lbl-a" },
      { taskId: "t-1", labelId: "lbl-b" },
    ]);
    outbox = await db.syncOutbox.toArray();
    expect(outbox).toHaveLength(5);
    expect(outbox[3]?.entityId).toBe(JSON.stringify(["t-1", "lbl-a"]));
    expect(outbox[4]?.entityId).toBe(JSON.stringify(["t-1", "lbl-b"]));
    expect(outbox[3]?.seq).toBe(outbox[4]?.seq);
    expect(outbox[3]?.opIndex).toBe(0);
    expect(outbox[4]?.opIndex).toBe(1);

    // 5. delete records op + tombstone
    await db.tasks.delete("t-1");
    outbox = await db.syncOutbox.toArray();
    expect(outbox).toHaveLength(6);
    expect(outbox[5]).toMatchObject({
      table: "tasks",
      entityId: "t-1",
      opType: "delete",
      baseRev: 3,
    });
    const tomb = await db.syncTombstones.get(["tasks", "t-1"]);
    expect(tomb).toMatchObject({ table: "tasks", entityId: "t-1" });

    // 6. clear() (deleteRange) records delete ops + tombstones for remaining rows
    await db.taskLabels.clear();
    outbox = await db.syncOutbox.toArray();
    expect(outbox).toHaveLength(8);
    expect(outbox[6]?.opType).toBe("delete");
    expect(outbox[7]?.opType).toBe("delete");
    expect(await db.syncTombstones.where("table").equals("taskLabels").count()).toBe(2);

    // 7. whiteboardPreviews (local-only cache) is NEVER recorded in syncOutbox
    const beforePreviewCount = await db.syncOutbox.count();
    await db.whiteboardPreviews.put(makeWhiteboardPreview({ projectId: "p-1" }));
    expect(await db.syncOutbox.count()).toBe(beforePreviewCount);

    await db.close();
  });

  it("rolls back syncOutbox and syncTombstones atomically when a transaction aborts", async () => {
    const db = createTestDb();
    await db.open();

    await db.tasks.add(makeTask({ id: "t-existing", number: 1 }));
    expect(await getPendingOutboxCount(db)).toBe(1);

    // Explicit multi-table transaction that fails mid-flight
    await expect(
      db.transaction("rw", [db.tasks, db.stickies], async () => {
        await db.stickies.add({
          id: "s-1",
          contentHtml: "<p>hello</p>",
          backgroundColor: "peach",
          position: 0,
          createdAt: TEST_NOW,
          updatedAt: TEST_NOW,
        });
        // Trigger unique constraint failure on &[projectId+number]
        await db.tasks.add(makeTask({ id: "t-dup", number: 1 }));
      }),
    ).rejects.toThrow();

    // Neither the sticky nor any new outbox entry should exist
    expect(await db.stickies.count()).toBe(0);
    expect(await getPendingOutboxCount(db)).toBe(1);

    await db.close();
  });

  it("omits raw binary blobs on pageAssets and appState/dataURLs on whiteboards in outbox payloads", async () => {
    const db = createTestDb();
    await db.open();

    await db.pageAssets.add(makePageAsset({ id: "asset-1" }));
    await db.whiteboards.add(makeWhiteboard({ id: "wb-1" }));

    const outbox = await db.syncOutbox.toArray();
    expect(outbox).toHaveLength(2);

    const assetOp = outbox.find((o) => o.table === "pageAssets")!;
    expect(assetOp.fields?.blob).toBeUndefined();
    expect(assetOp.fields?.blobOmitted).toBe(true);
    expect(assetOp.fields?.name).toBe("diagram.png");
    expect(assetOp.fields?.mimeType).toBe("image/png");

    const wbOp = outbox.find((o) => o.table === "whiteboards")!;
    expect(wbOp.fields?.appState).toBeUndefined();
    const filesMeta = wbOp.fields?.files as Record<string, Record<string, unknown>>;
    expect(filesMeta?.["file-1"]?.dataURL).toBeUndefined();
    expect(filesMeta?.["file-1"]?.dataOmitted).toBe(true);

    await db.close();
  });

  it("suppresses outbox recording for remote-origin writes via withRemoteOrigin and runWithSyncOrigin", async () => {
    const db = createTestDb();
    await db.open();

    await withRemoteOrigin(db, [db.tasks], async () => {
      await db.tasks.put({
        ...makeTask({ id: "remote-1", number: 10 }),
        _hlc: "1798804800000:0005:dev_remote",
        _rev: 4,
      });
    });

    await runWithSyncOrigin(db, "remote", async () => {
      await db.tasks.put({
        ...makeTask({ id: "remote-2", number: 11, status: columnSlug("to-do") }),
        _hlc: "1798804800001:0000:dev_remote",
        _rev: 2,
      });
    });

    expect(await db.tasks.count()).toBe(2);
    expect(await db.syncOutbox.count()).toBe(0);

    const stored = await db.tasks.get("remote-1");
    expect(stored?._hlc).toBe("1798804800000:0005:dev_remote");
    expect(stored?._rev).toBe(4);

    await db.close();
  });

  it("keeps outbox empty on seedDatabase and resetToSeed, and clears isDemoUntouched on first user edit", async () => {
    const db = createTestDb();
    await db.open();

    await seedDatabase(db);
    expect(await db.projects.count()).toBeGreaterThan(0);
    expect(await db.syncOutbox.count()).toBe(0);
    expect(await getIsDemoUntouched(db)).toBe(true);

    // First user edit flips isDemoUntouched to false and records outbox op
    const firstProject = (await db.projects.toArray())[0]!;
    await db.projects.update(firstProject.id, { name: "My Real Workspace" });
    expect(await getIsDemoUntouched(db)).toBe(false);
    expect(await getPendingOutboxCount(db)).toBe(1);

    // resetToSeed clears outbox/tombstones and marks demo untouched again
    await resetToSeed(db, { storage: null });
    expect(await db.syncOutbox.count()).toBe(0);
    expect(await db.syncTombstones.count()).toBe(0);
    expect(await getIsDemoUntouched(db)).toBe(true);

    await db.close();
  });

  it("strips sync metadata from exported backups and emits a single restore op on applyBackupDocument", async () => {
    const source = createTestDb();
    await seedTestDb(source);
    const deviceId = await getOrInitDeviceId(source);
    expect(deviceId.startsWith("dev_")).toBe(true);

    const doc = await createBackupDocument(source);
    // Exported backup contains no sync tables and no _hlc/_rev/_fieldHlc fields
    expect("syncOutbox" in doc.tables).toBe(false);
    for (const task of doc.tables.tasks) {
      expect("_hlc" in task).toBe(false);
      expect("_rev" in task).toBe(false);
      expect("_fieldHlc" in task).toBe(false);
    }

    const target = createTestDb();
    await target.open();
    await target.tasks.add(makeTask({ id: "pre-restore", number: 99 }));
    expect(await getPendingOutboxCount(target)).toBe(1);

    await applyBackupDocument(target, doc, { storage: null });

    // Stale outbox ops cleared; exactly one "restore" marker op emitted
    const outbox = await target.syncOutbox.toArray();
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({
      table: "*",
      entityId: "*",
      opType: "restore",
      status: "pending",
    });
    expect(await getIsDemoUntouched(target)).toBe(false);

    await source.close();
    await target.close();
  });
});
