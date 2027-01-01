import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { createTestDb } from "@/lib/db/test-db";
import { columnSlug, type Project, type Task } from "@/lib/db/schema";
import { createBackupDocument } from "@/lib/backup/create";
import {
  listLocalBackups,
  runDailyBackupIfDue,
  takeSafetyBackup,
} from "@/lib/backup/auto-backup";
import { getAutoBackupDb } from "@/lib/backup/auto-backup-store";
import { restoreBackupAsLocalChanges } from "@/lib/backup/restore-propagate";
import { SyncEngine } from "./engine";
import { MemoryDriveServer } from "./memory-transport";
import {
  exportWorkspaceKeyCode,
  importWorkspaceKeyFromCode,
} from "./workspace-key";

const ACCOUNT = {
  displayName: "Owner",
  emailAddress: "owner@example.com",
  permissionId: "perm_owner_backup",
};

const NOW = 1_700_000_000_000;

function project(id = "proj_1", name = "Work"): Project {
  return {
    id,
    name,
    slug: id === "proj_1" ? "WR" : "OT",
    icon: "folder",
    description: "",
    position: 0,
    lastTaskNumber: 1,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function task(id: string, title: string, number = 1, projectId = "proj_1"): Task {
  return {
    id,
    projectId,
    columnId: "col_todo",
    status: columnSlug("todo"),
    number,
    title,
    description: "",
    priority: "medium",
    position: number,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

async function syncedPair(server: MemoryDriveServer) {
  const dbA = createTestDb();
  const dbB = createTestDb();
  await Promise.all([dbA.open(), dbB.open()]);
  const engineA = new SyncEngine(dbA, server.createClient(ACCOUNT), { deviceName: "A" });
  const engineB = new SyncEngine(dbB, server.createClient(ACCOUNT), { deviceName: "B" });
  await engineA.syncOnce();
  const code = await exportWorkspaceKeyCode(dbA);
  await importWorkspaceKeyFromCode(dbB, code!);
  await engineB.syncOnce();
  return { dbA, dbB, engineA, engineB };
}

beforeEach(async () => {
  await getAutoBackupDb().delete();
  await getAutoBackupDb().open();
});

describe("automatic backups", () => {
  it("takes one daily backup, skips within 24h, and skips when unchanged", async () => {
    const db = createTestDb();
    await db.open();
    await db.projects.add(project());
    const first = await runDailyBackupIfDue({ database: db, nowMs: NOW });
    expect(first.created).not.toBeNull();
    const second = await runDailyBackupIfDue({ database: db, nowMs: NOW + 60_000 });
    expect(second.skipped).toBe("not-due");
    const third = await runDailyBackupIfDue({
      database: db,
      nowMs: NOW + 25 * 60 * 60 * 1000,
    });
    expect(third.skipped).toBe("unchanged");
    await db.projects.add(project("proj_2", "Other"));
    const fourth = await runDailyBackupIfDue({
      database: db,
      nowMs: NOW + 50 * 60 * 60 * 1000,
    });
    expect(fourth.created).not.toBeNull();
    expect((await listLocalBackups()).length).toBe(2);
    await db.delete();
  });

  it("keeps only the last 3 daily backups locally", async () => {
    const db = createTestDb();
    await db.open();
    for (let i = 0; i < 5; i++) {
      await db.projects.put(project("proj_1", `Work ${i}`));
      await runDailyBackupIfDue({
        database: db,
        nowMs: NOW + i * 25 * 60 * 60 * 1000,
      });
    }
    const daily = (await listLocalBackups()).filter((b) => b.kind === "daily");
    expect(daily.length).toBe(3);
    await db.delete();
  });
});

describe("restore propagates to other synced devices", () => {
  it("restores an accidental delete everywhere without conflict copies", async () => {
    const server = new MemoryDriveServer();
    const { dbA, dbB, engineA, engineB } = await syncedPair(server);

    await dbA.projects.add(project());
    await dbA.tasks.add(task("task_1", "Keep me", 1));
    await dbA.tasks.add(task("task_2", "Also keep", 2));
    await engineA.syncOnce();
    await engineB.syncOnce();

    const backup = await createBackupDocument(dbA);

    // Accidental delete on A syncs to B
    await dbA.tasks.delete("task_1");
    await dbA.tasks.add(task("task_3", "Added later", 3));
    await engineA.syncOnce();
    await engineB.syncOnce();
    expect(await dbB.tasks.get("task_1")).toBeUndefined();

    await restoreBackupAsLocalChanges(dbA, backup);
    expect((await dbA.tasks.get("task_1"))?.title).toBe("Keep me");
    expect(await dbA.tasks.get("task_3")).toBeUndefined();
    const safety = (await listLocalBackups()).filter((b) => b.kind === "before-restore");
    expect(safety.length).toBe(1);

    await engineA.syncOnce();
    await engineB.syncOnce();
    await engineA.syncOnce();

    for (const db of [dbA, dbB]) {
      expect((await db.tasks.get("task_1"))?.title).toBe("Keep me");
      expect((await db.tasks.get("task_2"))?.title).toBe("Also keep");
      expect(await db.tasks.get("task_3")).toBeUndefined();
      expect(await db.syncConflicts.count()).toBe(0);
    }
    await dbA.delete();
    await dbB.delete();
  });
});

describe("join choice: replace vs merge", () => {
  async function joiningDevice(server: MemoryDriveServer) {
    const dbA = createTestDb();
    await dbA.open();
    const engineA = new SyncEngine(dbA, server.createClient(ACCOUNT), { deviceName: "A" });
    await engineA.syncOnce();
    await dbA.projects.add(project());
    await dbA.tasks.add(task("task_a", "From other device", 1));
    await engineA.syncOnce();

    const dbB = createTestDb();
    await dbB.open();
    await dbB.projects.add(project("proj_2", "My own project"));
    await dbB.tasks.add(task("task_b", "My own task", 1, "proj_2"));
    await dbB.syncMeta.put({ key: "isDemoUntouched", value: false });
    const engineB = new SyncEngine(dbB, server.createClient(ACCOUNT), { deviceName: "B" });
    const code = await exportWorkspaceKeyCode(dbA);
    await importWorkspaceKeyFromCode(dbB, code!);
    return { dbA, dbB, engineA, engineB };
  }

  it("asks for a choice when the joining device has real data", async () => {
    const server = new MemoryDriveServer();
    const { dbA, dbB, engineB } = await joiningDevice(server);
    await expect(engineB.syncOnce()).rejects.toMatchObject({ code: "needs_join_choice" });
    await dbA.delete();
    await dbB.delete();
  });

  it("replace keeps a safety backup, loads the other device's data, and deletes nothing remotely", async () => {
    const server = new MemoryDriveServer();
    const { dbA, dbB, engineA, engineB } = await joiningDevice(server);
    await engineB.syncOnce({ joinMode: "replace" });
    await engineA.syncOnce();
    await engineB.syncOnce();

    expect(await dbB.tasks.get("task_b")).toBeUndefined();
    expect((await dbB.tasks.get("task_a"))?.title).toBe("From other device");
    expect((await dbA.tasks.get("task_a"))?.title).toBe("From other device");
    expect(await dbA.projects.get("proj_1")).toBeTruthy();
    expect(await dbA.tasks.get("task_b")).toBeUndefined();
    const safety = (await listLocalBackups()).filter((b) => b.kind === "before-replace");
    expect(safety.length).toBe(1);
    await dbA.delete();
    await dbB.delete();
  });

  it("merge keeps both devices' data", async () => {
    const server = new MemoryDriveServer();
    const { dbA, dbB, engineA, engineB } = await joiningDevice(server);
    await engineB.syncOnce({ joinMode: "merge" });
    await engineA.syncOnce();
    await engineB.syncOnce();
    for (const db of [dbA, dbB]) {
      expect(await db.tasks.get("task_a")).toBeTruthy();
      expect(await db.tasks.get("task_b")).toBeTruthy();
    }
    await dbA.delete();
    await dbB.delete();
  });

  it("safety backup helper stores a before-replace copy", async () => {
    const db = createTestDb();
    await db.open();
    await db.projects.add(project());
    expect(await takeSafetyBackup("before-replace", db)).not.toBeNull();
    await db.delete();
  });
});
