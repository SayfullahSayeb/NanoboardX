import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { createTestDb } from "@/lib/db/test-db";
import { columnSlug, type Project, type Task } from "@/lib/db/schema";
import type { NanoboardXDB } from "@/lib/db/db";
import { getAutoBackupDb } from "@/lib/backup/auto-backup-store";
import {
  disableEncryptionPassword,
  enableEncryptionPassword,
  readDriveKeyState,
  unlockWithEncryptionPassword,
} from "./account-key";
import { SyncEngine, SyncEngineError } from "./engine";
import { MemoryDriveServer } from "./memory-transport";
import type { SyncTransport } from "./drive-transport";
import { uploadRecoveryKeyToDrive } from "./recovery";
import { getStoredWorkspaceKey } from "./workspace-key";

const ACCOUNT = {
  displayName: "Owner",
  emailAddress: "owner@example.com",
  permissionId: "perm_owner_account",
};
const NOW = 1_700_000_000_000;
const PASSWORD = "correct horse battery staple";

function project(id = "proj_1", name = "Work"): Project {
  return {
    id,
    name,
    slug: "WR",
    icon: "folder",
    description: "",
    position: 0,
    lastTaskNumber: 1,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function task(id: string, title: string, projectId = "proj_1"): Task {
  return {
    id,
    projectId,
    columnId: "col_todo",
    status: columnSlug("todo"),
    number: 1,
    title,
    description: "",
    priority: "medium",
    position: 1,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

async function keyFileNames(transport: SyncTransport, engine: SyncEngine) {
  const folders = await engine.getFolders();
  const state = await readDriveKeyState(transport, folders.rootId);
  return {
    state,
    plain: state.plainKeyFiles.length,
    recovery: state.recoveryFiles.length,
  };
}

async function deviceA(server: MemoryDriveServer) {
  const dbA = createTestDb();
  await dbA.open();
  const transportA = server.createClient(ACCOUNT);
  const engineA = new SyncEngine(dbA, transportA, { deviceName: "A" });
  await engineA.syncOnce();
  await dbA.projects.add(project());
  await dbA.tasks.add(task("task_a", "From device A"));
  await engineA.syncOnce();
  return { dbA, engineA, transportA };
}

/** Simulates a fresh device (or one whose site data was cleared). */
async function freshDeviceB(server: MemoryDriveServer, realData = false) {
  const dbB = createTestDb();
  await dbB.open();
  if (realData) {
    await dbB.projects.add(project("proj_b", "B project"));
    await dbB.tasks.add(task("task_b", "Made on B", "proj_b"));
    await dbB.syncMeta.put({ key: "isDemoUntouched", value: false });
  }
  const transportB = server.createClient(ACCOUNT);
  const engineB = new SyncEngine(dbB, transportB, { deviceName: "B" });
  return { dbB, engineB, transportB };
}

async function codeOf(err: unknown): Promise<string | undefined> {
  return err instanceof SyncEngineError ? err.code : undefined;
}

beforeEach(async () => {
  await getAutoBackupDb().delete();
  await getAutoBackupDb().open();
});

describe("account restore without pairing (simple mode)", () => {
  it("stores the plain key in Drive and a fresh device loads everything with no pairing", async () => {
    const server = new MemoryDriveServer();
    const { dbA, engineA, transportA } = await deviceA(server);
    const files = await keyFileNames(transportA, engineA);
    expect(files.state.mode).toBe("simple");
    expect(files.plain).toBe(1);

    const { dbB, engineB } = await freshDeviceB(server);
    await engineB.syncOnce();
    expect(await getStoredWorkspaceKey(dbB)).not.toBeNull();
    expect((await dbB.tasks.get("task_a"))?.title).toBe("From device A");
    expect(await dbB.projects.get("proj_1")).toBeTruthy();

    // B keeps syncing both ways afterwards
    await dbB.tasks.add({ ...task("task_b2", "Made on B later"), number: 2 });
    await engineB.syncOnce();
    await engineA.syncOnce();
    expect(await dbA.tasks.get("task_b2")).toBeTruthy();
    await dbA.delete();
    await dbB.delete();
  });

  it("a fresh device with real data still gets the replace-or-merge choice", async () => {
    const server = new MemoryDriveServer();
    const { dbA } = await deviceA(server);
    const { dbB, engineB } = await freshDeviceB(server, true);
    let code: string | undefined;
    try {
      await engineB.syncOnce();
    } catch (err) {
      code = await codeOf(err);
    }
    expect(code).toBe("needs_join_choice");
    await engineB.syncOnce({ joinMode: "replace" });
    await engineB.syncOnce();
    expect(await dbB.tasks.get("task_b")).toBeUndefined();
    expect(await dbB.tasks.get("task_a")).toBeTruthy();
    expect(await dbA.tasks.get("task_a")).toBeTruthy();
    await dbA.delete();
    await dbB.delete();
  });

  it("merge after automatic key import keeps both", async () => {
    const server = new MemoryDriveServer();
    const { dbA, engineA } = await deviceA(server);
    const { dbB, engineB } = await freshDeviceB(server, true);
    await expect(engineB.syncOnce()).rejects.toMatchObject({
      code: "needs_join_choice",
    });
    await engineB.syncOnce({ joinMode: "merge" });
    await engineA.syncOnce();
    await engineB.syncOnce();
    for (const db of [dbA, dbB] as NanoboardXDB[]) {
      expect(await db.tasks.get("task_a")).toBeTruthy();
      expect(await db.tasks.get("task_b")).toBeTruthy();
    }
    await dbA.delete();
    await dbB.delete();
  });

  it("removing a device in simple mode does not rotate the key and keeps the plain key file", async () => {
    const server = new MemoryDriveServer();
    const { dbA, engineA, transportA } = await deviceA(server);

    const before = await getStoredWorkspaceKey(dbA);
    await engineA.revokeDevice("dev_other");
    await engineA.syncOnce();
    const after = await getStoredWorkspaceKey(dbA);
    // simple mode removal does not rotate
    expect(after?.keyVersion).toBe(before?.keyVersion);
    const folders = await engineA.getFolders();
    const state = await readDriveKeyState(transportA, folders.rootId);
    expect(state.plainKeyFiles.length).toBe(1);
    await dbA.delete();
  });
});

describe("password mode", () => {
  it("turning on deletes the plain key; a new device must enter the password", async () => {
    const server = new MemoryDriveServer();
    const { dbA, engineA, transportA } = await deviceA(server);
    const folders = await engineA.getFolders();
    await enableEncryptionPassword(dbA, transportA, folders.rootId, PASSWORD, {
      accountPermissionId: ACCOUNT.permissionId,
    });
    let files = await keyFileNames(transportA, engineA);
    expect(files.state.mode).toBe("password");
    expect(files.plain).toBe(0);
    expect(files.recovery).toBe(1);

    await engineA.syncOnce();
    files = await keyFileNames(transportA, engineA);
    expect(files.plain).toBe(0);

    const { dbB, engineB, transportB } = await freshDeviceB(server);
    await expect(engineB.syncOnce()).rejects.toMatchObject({
      code: "needs_password",
    });
    expect(await getStoredWorkspaceKey(dbB)).toBeNull();

    await expect(
      unlockWithEncryptionPassword(dbB, transportB, folders.rootId, "wrong password here"),
    ).rejects.toBeTruthy();
    expect(await getStoredWorkspaceKey(dbB)).toBeNull();

    await unlockWithEncryptionPassword(dbB, transportB, folders.rootId, PASSWORD);
    await engineB.syncOnce();
    expect((await dbB.tasks.get("task_a"))?.title).toBe("From device A");
    files = await keyFileNames(transportA, engineA);
    expect(files.plain).toBe(0);
    await dbA.delete();
    await dbB.delete();
  });

  it("turning password off uploads the plain key again, and changing it re-wraps", async () => {
    const server = new MemoryDriveServer();
    const { dbA, engineA, transportA } = await deviceA(server);
    const folders = await engineA.getFolders();
    await enableEncryptionPassword(dbA, transportA, folders.rootId, PASSWORD);
    const newPassword = "another long password 42";
    await enableEncryptionPassword(dbA, transportA, folders.rootId, newPassword);

    const { dbB, engineB, transportB } = await freshDeviceB(server);
    await expect(
      unlockWithEncryptionPassword(dbB, transportB, folders.rootId, PASSWORD),
    ).rejects.toBeTruthy();
    await unlockWithEncryptionPassword(dbB, transportB, folders.rootId, newPassword);
    await engineB.syncOnce();
    expect(await dbB.tasks.get("task_a")).toBeTruthy();

    await disableEncryptionPassword(dbA, transportA, folders.rootId);
    const files = await keyFileNames(transportA, engineA);
    expect(files.state.mode).toBe("simple");
    expect(files.plain).toBe(1);
    expect(files.recovery).toBe(0);

    const { dbB: dbC, engineB: engineC } = await freshDeviceB(server);
    await engineC.syncOnce();
    expect(await dbC.tasks.get("task_a")).toBeTruthy();
    await dbA.delete();
    await dbB.delete();
  });
});

describe("existing workspace migration", () => {
  async function stripModeFlag(transport: SyncTransport, engine: SyncEngine) {
    const folders = await engine.getFolders();
    const state = await readDriveKeyState(transport, folders.rootId);
    for (const f of [...state.modeFiles, ...state.plainKeyFiles]) {
      await transport.deleteFile(f.id);
    }
    return folders;
  }

  it("without a recovery passphrase, the paired device uploads the plain key", async () => {
    const server = new MemoryDriveServer();
    const { dbA, engineA, transportA } = await deviceA(server);
    const folders = await stripModeFlag(transportA, engineA);
    await dbA.syncMeta.delete("encryptionMode");
    await engineA.syncOnce();
    const state = await readDriveKeyState(transportA, folders.rootId);
    expect(state.flag).toBe("simple");
    expect(state.plainKeyFiles.length).toBe(1);

    const { dbB, engineB } = await freshDeviceB(server);
    await engineB.syncOnce();
    expect(await dbB.tasks.get("task_a")).toBeTruthy();
    await dbA.delete();
    await dbB.delete();
  });

  it("with a saved recovery passphrase, password mode is kept and no plain key is uploaded", async () => {
    const server = new MemoryDriveServer();
    const { dbA, engineA, transportA } = await deviceA(server);
    const folders = await stripModeFlag(transportA, engineA);
    const stored = await getStoredWorkspaceKey(dbA);
    await uploadRecoveryKeyToDrive(transportA, folders.rootId, stored!, PASSWORD, {
      accountPermissionId: ACCOUNT.permissionId,
    });
    await dbA.syncMeta.delete("encryptionMode");
    await engineA.syncOnce();
    const state = await readDriveKeyState(transportA, folders.rootId);
    expect(state.flag).toBe("password");
    expect(state.plainKeyFiles.length).toBe(0);
    expect((await dbA.syncMeta.get("encryptionMode"))?.value).toBe("password");

    const { dbB, engineB, transportB } = await freshDeviceB(server);
    await expect(engineB.syncOnce()).rejects.toMatchObject({
      code: "needs_password",
    });
    await unlockWithEncryptionPassword(dbB, transportB, folders.rootId, PASSWORD);
    await engineB.syncOnce();
    expect(await dbB.tasks.get("task_a")).toBeTruthy();
    await dbA.delete();
    await dbB.delete();
  });
});
