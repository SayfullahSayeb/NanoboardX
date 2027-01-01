import Dexie, { type Table } from "dexie";
import { type HlcState, formatHlc, tickHlc } from "@/lib/sync/hlc-core";
import {
  generateDeviceId,
  installSyncMiddleware,
  runWithSyncOrigin,
} from "@/lib/sync/middleware";
import {
  SYNCED_TABLES,
  type Column,
  type Label,
  type Page,
  type PageAsset,
  type PageContent,
  type Project,
  type Sticky,
  type SyncAppliedOpRecord,
  type SyncAttachmentRecord,
  type SyncConflictRecord,
  type SyncDeviceRecord,
  type SyncMetaRecord,
  type SyncOutboxEntry,
  type SyncRemoteCursorRecord,
  type SyncTombstoneRecord,
  type SyncUploadRecord,
  type Task,
  type TaskLabel,
  type TaskResource,
  type Whiteboard,
  type WhiteboardPreview,
} from "./schema";
import { buildDefaultLabels } from "./labels";

export class NanoboardXDB extends Dexie {
  projects!: Table<Project, string>;
  columns!: Table<Column, string>;
  tasks!: Table<Task, string>;
  labels!: Table<Label, string>;
  taskLabels!: Table<TaskLabel, [string, string]>;
  taskResources!: Table<TaskResource, string>;
  stickies!: Table<Sticky, string>;
  whiteboards!: Table<Whiteboard, string>;
  whiteboardPreviews!: Table<WhiteboardPreview, string>;
  pages!: Table<Page, string>;
  pageContents!: Table<PageContent, string>;
  pageAssets!: Table<PageAsset, string>;

  // v10 sync tables (local bookkeeping, never included in manual backups)
  syncMeta!: Table<SyncMetaRecord, string>;
  syncDevices!: Table<SyncDeviceRecord, string>;
  syncOutbox!: Table<SyncOutboxEntry, number>;
  syncUploads!: Table<SyncUploadRecord, string>;
  syncRemoteCursors!: Table<SyncRemoteCursorRecord, string>;
  syncAppliedOps!: Table<SyncAppliedOpRecord, string>;
  syncTombstones!: Table<SyncTombstoneRecord, [string, string]>;
  syncAttachments!: Table<SyncAttachmentRecord, string>;
  syncConflicts!: Table<SyncConflictRecord, string>;

  constructor(name = "nanoboard-x") {
    super(name);
    // v2: per-project task numbers are store-enforced unique and column
    // contents carry an ordered compound index, so position allocation and
    // ordering read straight off the index. v1 profile data migrates
    // automatically (seed numbers already satisfy uniqueness).
    this.version(2).stores({
      projects: "&id, slug, position",
      columns: "&id, projectId, [projectId+position]",
      tasks:
        "&id, projectId, columnId, status, dueDate, [projectId+columnId+position], &[projectId+number]",
    });
    // v3: label palette per project plus the assignment join. The compound
    // primary key makes re-attaching an existing pair a no-op. The upgrade
    // backfills the default palette for pre-existing profiles.
    //
    // startDate needs no version bump or upgrade: it is an unindexed
    // optional property, so pre-existing rows simply read it as absent.
    this.version(3)
      .stores({
        projects: "&id, slug, position",
        columns: "&id, projectId, [projectId+position]",
        tasks:
          "&id, projectId, columnId, status, dueDate, [projectId+columnId+position], &[projectId+number]",
        labels: "&id, projectId, &[projectId+name]",
        taskLabels: "&[taskId+labelId], taskId, labelId",
      })
      .upgrade(async (tx) => {
        const projects = await tx.table("projects").toArray();
        const labels = buildDefaultLabels(
          projects.map((p: { id: string }) => p.id),
          Date.now(),
        );
        await tx.table("labels").bulkAdd(labels);
      });
    // v4: per-task manual URL links (external_link minus the
    // integration columns). A new empty table needs no upgrade function.
    this.version(4).stores({
      projects: "&id, slug, position",
      columns: "&id, projectId, [projectId+position]",
      tasks:
        "&id, projectId, columnId, status, dueDate, [projectId+columnId+position], &[projectId+number]",
      labels: "&id, projectId, &[projectId+name]",
      taskLabels: "&[taskId+labelId], taskId, labelId",
      taskResources: "&id, taskId",
    });
    // v5: global stickies note store.
    this.version(5).stores({
      projects: "&id, slug, position",
      columns: "&id, projectId, [projectId+position]",
      tasks:
        "&id, projectId, columnId, status, dueDate, [projectId+columnId+position], &[projectId+number]",
      labels: "&id, projectId, &[projectId+name]",
      taskLabels: "&[taskId+labelId], taskId, labelId",
      taskResources: "&id, taskId",
      stickies: "&id, position, createdAt, updatedAt",
    });
    // v6: per-project whiteboard scenes.
    this.version(6).stores({
      projects: "&id, slug, position",
      columns: "&id, projectId, [projectId+position]",
      tasks:
        "&id, projectId, columnId, status, dueDate, [projectId+columnId+position], &[projectId+number]",
      labels: "&id, projectId, &[projectId+name]",
      taskLabels: "&[taskId+labelId], taskId, labelId",
      taskResources: "&id, taskId",
      stickies: "&id, position, createdAt, updatedAt",
      whiteboards: "&id, projectId, &[projectId]",
    });
    // v7: per-project whiteboard previews.
    this.version(7).stores({
      projects: "&id, slug, position",
      columns: "&id, projectId, [projectId+position]",
      tasks:
        "&id, projectId, columnId, status, dueDate, [projectId+columnId+position], &[projectId+number]",
      labels: "&id, projectId, &[projectId+name]",
      taskLabels: "&[taskId+labelId], taskId, labelId",
      taskResources: "&id, taskId",
      stickies: "&id, position, createdAt, updatedAt",
      whiteboards: "&id, projectId, &[projectId]",
      whiteboardPreviews: "&projectId, updatedAt",
    });
    // v8: project-scoped Pages split across pages, pageContents, pageAssets.
    this.version(8).stores({
      projects: "&id, slug, position",
      columns: "&id, projectId, [projectId+position]",
      tasks:
        "&id, projectId, columnId, status, dueDate, [projectId+columnId+position], &[projectId+number]",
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
    // v9: index `parentId` on `tasks` for single-level parent-child subtask
    // lookups, detach-on-delete, and rollup reads.
    this.version(9).stores({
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
    // v10: additive sync tables + per-record sync metadata backfill (_hlc,
    // _rev, _fieldHlc are unindexed optional fields so v9 compound indexes
    // remain untouched). Existing profiles get isDemoUntouched = false.
    this.version(10)
      .stores({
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

        syncMeta: "&key",
        syncDevices: "&deviceId, status, lastSeenAt",
        syncOutbox: "++id, &opId, status, createdAt, driveFileId",
        syncUploads: "&uploadKey, driveFileId, status",
        syncRemoteCursors: "&deviceId",
        syncAppliedOps: "&opId, deviceId, appliedAt",
        syncTombstones: "&[table+entityId], table, deletedAt",
        syncAttachments: "&attachmentId, status, refCount",
        syncConflicts: "&id, table, entityId, status, createdAt",
      })
      .upgrade(async (tx) => {
        await runWithSyncOrigin(this, "remote", async () => {
        const deviceId = generateDeviceId();
        let hlcState: HlcState | null = null;
        const now = Date.now();

        for (const tableName of SYNCED_TABLES) {
          await tx
            .table(tableName)
            .toCollection()
            .modify((row: Record<string, unknown>) => {
              if (typeof row._hlc === "string" && typeof row._rev === "number") {
                return;
              }
              hlcState = tickHlc(hlcState, deviceId, now);
              const hlc = formatHlc(hlcState);
              const fieldHlc: Record<string, string> = {};
              for (const key of Object.keys(row)) {
                if (
                  key !== "_hlc" &&
                  key !== "_rev" &&
                  key !== "_fieldHlc" &&
                  row[key] !== undefined
                ) {
                  fieldHlc[key] = hlc;
                }
              }
              row._hlc = hlc;
              row._rev = 1;
              row._fieldHlc = fieldHlc;
            });
        }

        if (!hlcState) {
          hlcState = tickHlc(null, deviceId, now);
        }

        await tx.table("syncMeta").bulkPut([
          { key: "deviceId", value: deviceId },
          { key: "hlcState", value: hlcState },
          { key: "localSeq", value: 0 },
          { key: "syncEpoch", value: 1 },
          { key: "isDemoUntouched", value: false },
        ]);
        });
      });

    installSyncMiddleware(this);

    // Fresh databases are seeded with the demo workspace so first-time
    // visitors can interact with the app right away (see seed.ts). Gating
    // on MODE keeps the hook unregistered under vitest (MODE is "test"),
    // so tests always start from an empty database.
    if (import.meta.env.MODE !== "test") {
      this.on("populate", () =>
        import("./seed").then((m) => m.seedDatabase(this)),
      );
    }
  }
}

export const db = new NanoboardXDB();

export { generateDeviceId, runWithSyncOrigin } from "@/lib/sync/middleware";
