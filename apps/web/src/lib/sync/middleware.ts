import { createId } from "@paralleldrive/cuid2";
import type {
  DBCore,
  DBCoreMutateRequest,
  DBCoreMutateResponse,
  DBCoreTable,
  DBCoreTransaction,
  IndexableType,
  Middleware,
  Table,
} from "dexie";
import type { NanoboardXDB } from "@/lib/db/db";
import {
  SYNCED_TABLES,
  type SyncMetadata,
  type SyncOutboxEntry,
  type SyncTombstoneRecord,
  type SyncedTableName,
} from "@/lib/db/schema";
import { type HlcState, formatHlc, tickHlc } from "./hlc-core";

export type SyncWriteOrigin = "local" | "remote" | "seed" | "restore";

const SYNCED_TABLE_SET: ReadonlySet<string> = new Set(SYNCED_TABLES);
const OUTBOX_SUPPORT_TABLES = [
  "syncOutbox",
  "syncMeta",
  "syncTombstones",
] as const;

const SYNC_META_KEYS = ["_hlc", "_rev", "_fieldHlc", "_syncedContentJson"] as const;
const SYNC_META_KEY_SET: ReadonlySet<string> = new Set(SYNC_META_KEYS);

interface OriginTracker {
  /** Consumed synchronously by the next dbcore.transaction() call. */
  pendingTxOrigin: SyncWriteOrigin | null;
  /** Active async scope stack (supports multi-statement runWithSyncOrigin). */
  scopeStack: SyncWriteOrigin[];
}

const originTrackers = new WeakMap<NanoboardXDB, OriginTracker>();


function trackerFor(db: NanoboardXDB): OriginTracker {
  let tracker = originTrackers.get(db);
  if (!tracker) {
    tracker = { pendingTxOrigin: null, scopeStack: [] };
    originTrackers.set(db, tracker);
  }
  return tracker;
}

/**
 * Runs `fn` with a non-local sync write origin so Dexie mutations inside `fn`
 * do not echo into `syncOutbox` as ordinary local edits.
 *
 * - `"remote"`: bypasses outbox and metadata stamping completely (used when
 *   applying remote change files or snapshots).
 * - `"seed"`: attaches initial `_hlc`/`_rev` if missing, emits no outbox ops.
 * - `"restore"`: attaches initial `_hlc`/`_rev` if missing, emits no per-row
 *   outbox ops (caller emits a single restore marker op).
 */
export async function runWithSyncOrigin<T>(
  db: NanoboardXDB,
  origin: SyncWriteOrigin,
  fn: () => Promise<T>,
): Promise<T> {
  const tracker = trackerFor(db);
  tracker.scopeStack.push(origin);
  try {
    return await fn();
  } finally {
    tracker.scopeStack.pop();
  }
}

/**
 * Convenience helper that executes a single readwrite Dexie transaction tagged
 * with `"remote"` origin so remote-applied mutations never echo into the
 * local outbox — even if concurrent local writes happen on other transactions.
 */
export function withRemoteOrigin<T>(
  db: NanoboardXDB,
  tables: string | Table | (string | Table)[],
  fn: () => Promise<T>,
): Promise<T> {
  return runWithSyncOrigin(db, "remote", () =>
    db.transaction("rw", tables as Parameters<NanoboardXDB["transaction"]>[1], fn),
  );
}

export function generateDeviceId(): string {
  return `dev_${createId()}`;
}

export function encodeEntityId(
  table: SyncedTableName,
  key: IndexableType,
): string {
  if (table === "taskLabels" || Array.isArray(key)) {
    return JSON.stringify(key);
  }
  return String(key);
}

export function extractPrimaryKey(
  table: SyncedTableName,
  row: Record<string, unknown>,
): IndexableType {
  if (table === "taskLabels") {
    return [row.taskId as string, row.labelId as string];
  }
  if (table === "pageContents") {
    return row.pageId as string;
  }
  return row.id as string;
}

/**
 * Produces an outbox-safe representation of a row's user fields:
 * - strips internal sync metadata (`_hlc`, `_rev`, `_fieldHlc`)
 * - omits raw `Blob` bytes on `pageAssets` (Phase 4 uploads via HMAC ref)
 * - omits local-only `appState` and raw image `dataURL` payloads on `whiteboards`
 */
function sanitizeFieldsForOutbox(
  table: SyncedTableName,
  rawFields: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawFields)) {
    if (SYNC_META_KEY_SET.has(key)) continue;
    if (table === "pageAssets" && key === "blob") {
      out.blobOmitted = true;
      continue;
    }
    if (table === "whiteboards") {
      if (key === "appState") continue;
      if (key === "files" && value && typeof value === "object") {
        const meta: Record<string, unknown> = {};
        for (const [fileId, file] of Object.entries(
          value as Record<string, Record<string, unknown>>,
        )) {
          meta[fileId] = {
            id: file?.id ?? fileId,
            mimeType: file?.mimeType,
            created: file?.created,
            lastRetrieved: file?.lastRetrieved,
            dataOmitted: true,
          };
        }
        out.files = meta;
        continue;
      }
    }
    out[key] = value;
  }
  return out;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (
    a === null ||
    b === null ||
    typeof a !== "object" ||
    typeof b !== "object"
  ) {
    return false;
  }
  if (a instanceof Blob && b instanceof Blob) {
    return a.size === b.size && a.type === b.type && a === b;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i++) {
      if (!valuesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const keysA = Object.keys(a as Record<string, unknown>);
  const keysB = Object.keys(b as Record<string, unknown>);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (
      !Object.prototype.hasOwnProperty.call(b, k) ||
      !valuesEqual(
        (a as Record<string, unknown>)[k],
        (b as Record<string, unknown>)[k],
      )
    ) {
      return false;
    }
  }
  return true;
}

function normDoc(v: unknown): string {
  const s = JSON.stringify(v, (k, x) => (k === "id" || x === null ? undefined : x));
  return s ? s.replace(/,"attrs":\{\}/g, "").replace(/(?:,\{"type":"paragraph"\})+\]/g, "]") : "";
}

function diffRowFields(
  prev: Record<string, unknown>,
  next: Record<string, unknown>,
  table?: SyncedTableName,
): { changed: Record<string, unknown>; unset: string[] } {
  const changed: Record<string, unknown> = {};
  const unset: string[] = [];

  for (const key of Object.keys(next)) {
    if (SYNC_META_KEY_SET.has(key)) continue;
    const nextVal = next[key];
    const hadPrev = Object.prototype.hasOwnProperty.call(prev, key);
    const prevVal = prev[key];
    if (nextVal === undefined) {
      if (hadPrev && prevVal !== undefined) {
        unset.push(key);
      }
      continue;
    }
    const equal =
      table === "pageContents" && key === "contentJson"
        ? normDoc(prevVal) === normDoc(nextVal)
        : valuesEqual(prevVal, nextVal);
    if (!hadPrev || !equal) {
      changed[key] = nextVal;
    }
  }

  for (const key of Object.keys(prev)) {
    if (SYNC_META_KEY_SET.has(key)) continue;
    if (
      prev[key] !== undefined &&
      (!Object.prototype.hasOwnProperty.call(next, key) ||
        next[key] === undefined)
    ) {
      if (!unset.includes(key)) {
        unset.push(key);
      }
    }
  }

  return { changed, unset };
}

interface LoadedMeta {
  deviceId: string;
  hlcState: HlcState | null;
  localSeq: number;
  isDemoUntouched: boolean;
  needsDeviceIdPersist: boolean;
}

async function loadSyncMeta(
  metaTable: DBCoreTable,
  trans: DBCoreTransaction,
): Promise<LoadedMeta> {
  const rows = (await metaTable.getMany({
    trans,
    keys: ["deviceId", "hlcState", "localSeq", "isDemoUntouched"],
  })) as ({ key: string; value: unknown } | undefined)[];

  const existingDeviceId =
    typeof rows[0]?.value === "string" ? rows[0].value : null;
  const deviceId = existingDeviceId ?? generateDeviceId();
  const hlcState = (rows[1]?.value as HlcState | undefined) ?? null;
  const localSeq = typeof rows[2]?.value === "number" ? rows[2].value : 0;
  const isDemoUntouched = rows[3]?.value === true;

  return {
    deviceId,
    hlcState,
    localSeq,
    isDemoUntouched,
    needsDeviceIdPersist: existingDeviceId === null,
  };
}

function buildInitialFieldHlc(
  row: Record<string, unknown>,
  hlc: string,
): Record<string, string> {
  const fieldHlc: Record<string, string> = {};
  for (const key of Object.keys(row)) {
    if (SYNC_META_KEY_SET.has(key)) continue;
    if (row[key] !== undefined) {
      fieldHlc[key] = hlc;
    }
  }
  return fieldHlc;
}

function stampRowForNonLocal(
  row: Record<string, unknown>,
  hlc: string,
): Record<string, unknown> {
  if (typeof row._hlc === "string" && typeof row._rev === "number") {
    return row;
  }
  return {
    ...row,
    _hlc: hlc,
    _rev: 1,
    _fieldHlc: buildInitialFieldHlc(row, hlc),
  };
}

/**
 * Installs the Dexie DBCore middleware that captures every local mutation on
 * the 11 synced tables into `syncOutbox` and `syncTombstones` inside the
 * exact same IndexedDB transaction.
 */
export function installSyncMiddleware(db: NanoboardXDB): void {
  const tracker = trackerFor(db);
  const txOrigins = new WeakMap<DBCoreTransaction, SyncWriteOrigin>();

  const middleware: Middleware<DBCore> = {
    stack: "dbcore",
    name: "nanoboardx-sync-outbox",
    create(downlevelCore) {
      const hasSyncTables =
        downlevelCore.schema.tables.some((t) => t.name === "syncOutbox") &&
        downlevelCore.schema.tables.some((t) => t.name === "syncMeta") &&
        downlevelCore.schema.tables.some((t) => t.name === "syncTombstones");

      if (!hasSyncTables) {
        return downlevelCore;
      }

      const outboxTable = downlevelCore.table("syncOutbox");
      const metaTable = downlevelCore.table("syncMeta");
      const tombstoneTable = downlevelCore.table("syncTombstones");

      return {
        ...downlevelCore,

        transaction(tables, mode, options) {
          const origin: SyncWriteOrigin =
            tracker.pendingTxOrigin ??
            tracker.scopeStack[tracker.scopeStack.length - 1] ??
            "local";
          if (tracker.pendingTxOrigin !== null) {
            tracker.pendingTxOrigin = null;
          }

          let expandedTables = tables;
          if (
            mode === "readwrite" &&
            origin !== "remote" &&
            tables.some((t) => SYNCED_TABLE_SET.has(t))
          ) {
            const set = new Set(tables);
            for (const support of OUTBOX_SUPPORT_TABLES) {
              set.add(support);
            }
            expandedTables = Array.from(set);
          }

          const trans = downlevelCore.transaction(
            expandedTables,
            mode,
            options,
          );
          txOrigins.set(trans, origin);
          return trans;
        },

        table(tableName) {
          const downlevelTable = downlevelCore.table(tableName);
          if (!SYNCED_TABLE_SET.has(tableName)) {
            return downlevelTable;
          }
          const syncedTable = tableName as SyncedTableName;

          return {
            ...downlevelTable,

            async mutate(
              req: DBCoreMutateRequest,
            ): Promise<DBCoreMutateResponse> {
              // Never record outbox entries during Dexie schema versionchange upgrades.
              if ((req.trans as { mode?: string }).mode === "versionchange") {
                return downlevelTable.mutate(req);
              }
              const origin =
                txOrigins.get(req.trans) ??
                tracker.scopeStack[tracker.scopeStack.length - 1] ??
                "local";

              if (origin === "remote") {
                return downlevelTable.mutate(req);
              }

              // Seed / restore origins stamp initial metadata if absent and
              // skip per-row outbox recording.
              if (origin === "seed" || origin === "restore") {
                if (
                  (req.type === "add" || req.type === "put") &&
                  req.values.length > 0
                ) {
                  const meta = await loadSyncMeta(metaTable, req.trans);
                  let hlcState = meta.hlcState;
                  const stamped = req.values.map((val) => {
                    hlcState = tickHlc(hlcState, meta.deviceId);
                    return stampRowForNonLocal(
                      val as Record<string, unknown>,
                      formatHlc(hlcState),
                    );
                  });
                  const res = await downlevelTable.mutate({
                    ...req,
                    values: stamped,
                  });
                  const metaUpdates: { key: string; value: unknown }[] = [
                    { key: "hlcState", value: hlcState },
                  ];
                  if (meta.needsDeviceIdPersist) {
                    metaUpdates.push({ key: "deviceId", value: meta.deviceId });
                  }
                  await metaTable.mutate({
                    type: "put",
                    trans: req.trans,
                    values: metaUpdates,
                  });
                  return res;
                }
                return downlevelTable.mutate(req);
              }

              // Local user mutation: record atomically into syncOutbox /
              // syncTombstones / syncMeta inside req.trans.
              const now = Date.now();
              const meta = await loadSyncMeta(metaTable, req.trans);
              let hlcState = meta.hlcState;
              let localSeq = meta.localSeq;

              const outboxOps: SyncOutboxEntry[] = [];
              const tombstones: SyncTombstoneRecord[] = [];
              let response: DBCoreMutateResponse;

              if (req.type === "add") {
                const stampedValues: Record<string, unknown>[] = [];
                if (req.values.length > 0) {
                  localSeq += 1;
                }
                for (let i = 0; i < req.values.length; i++) {
                  const raw = req.values[i] as Record<string, unknown>;
                  hlcState = tickHlc(hlcState, meta.deviceId, now);
                  const hlc = formatHlc(hlcState);
                  const fieldHlc = buildInitialFieldHlc(raw, hlc);
                  const stamped: Record<string, unknown> & SyncMetadata = {
                    ...raw,
                    _hlc: hlc,
                    _rev: 1,
                    _fieldHlc: fieldHlc,
                  };
                  stampedValues.push(stamped);

                  const pk = extractPrimaryKey(syncedTable, raw);
                  outboxOps.push({
                    opId: createId(),
                    deviceId: meta.deviceId,
                    seq: localSeq,
                    opIndex: i,
                    hlc,
                    schemaVersion: 10,
                    table: syncedTable,
                    entityId: encodeEntityId(syncedTable, pk),
                    opType: "put",
                    baseRev: 0,
                    fields: sanitizeFieldsForOutbox(syncedTable, raw),
                    status: "pending",
                    createdAt: now,
                  });
                }

                response = await downlevelTable.mutate({
                  ...req,
                  values: stampedValues,
                });
              } else if (req.type === "put") {
                const keys = req.values.map((val) =>
                  extractPrimaryKey(
                    syncedTable,
                    val as Record<string, unknown>,
                  ),
                );
                const prevRows = (await downlevelTable.getMany({
                  trans: req.trans,
                  keys,
                })) as (Record<string, unknown> | undefined)[];

                const stampedValues: Record<string, unknown>[] = [];
                let batchSeq: number | null = null;
                let opIndex = 0;

                for (let i = 0; i < req.values.length; i++) {
                  const raw = req.values[i] as Record<string, unknown>;
                  const prev = prevRows[i];
                  const pk = keys[i]!;

                  if (!prev) {
                    if (batchSeq === null) {
                      localSeq += 1;
                      batchSeq = localSeq;
                    }
                    hlcState = tickHlc(hlcState, meta.deviceId, now);
                    const hlc = formatHlc(hlcState);
                    const stamped: Record<string, unknown> & SyncMetadata = {
                      ...raw,
                      _hlc: hlc,
                      _rev: 1,
                      _fieldHlc: buildInitialFieldHlc(raw, hlc),
                    };
                    stampedValues.push(stamped);

                    outboxOps.push({
                      opId: createId(),
                      deviceId: meta.deviceId,
                      seq: batchSeq,
                      opIndex: opIndex++,
                      hlc,
                      schemaVersion: 10,
                      table: syncedTable,
                      entityId: encodeEntityId(syncedTable, pk),
                      opType: "put",
                      baseRev: 0,
                      fields: sanitizeFieldsForOutbox(syncedTable, raw),
                      status: "pending",
                      createdAt: now,
                    });
                  } else {
                    const { changed, unset } = diffRowFields(prev, raw, syncedTable);
                    const prevRev =
                      typeof prev._rev === "number" ? prev._rev : 0;
                    const prevFieldHlc =
                      (prev._fieldHlc as Record<string, string> | undefined) ??
                      {};

                    if (
                      Object.keys(changed).length === 0 &&
                      unset.length === 0
                    ) {
                      // No user fields changed — preserve prior sync metadata.
                      const keep: Record<string, unknown> = { ...raw };
                      for (const mk of SYNC_META_KEYS) {
                        if (prev[mk] !== undefined) keep[mk] = prev[mk];
                      }
                      stampedValues.push(keep);
                      continue;
                    }

                    if (batchSeq === null) {
                      localSeq += 1;
                      batchSeq = localSeq;
                    }
                    hlcState = tickHlc(hlcState, meta.deviceId, now);
                    const hlc = formatHlc(hlcState);
                    const nextFieldHlc: Record<string, string> = {
                      ...prevFieldHlc,
                    };
                    for (const k of Object.keys(changed)) {
                      nextFieldHlc[k] = hlc;
                    }
                    for (const k of unset) {
                      nextFieldHlc[k] = hlc;
                    }

                    const stamped: Record<string, unknown> & SyncMetadata = {
                      ...raw,
                      _hlc: hlc,
                      _rev: prevRev + 1,
                      _fieldHlc: nextFieldHlc,
                      ...(prev._syncedContentJson !== undefined
                        ? { _syncedContentJson: prev._syncedContentJson }
                        : {}),
                    };
                    stampedValues.push(stamped);

                    const sanitizedChanged = sanitizeFieldsForOutbox(
                      syncedTable,
                      changed,
                    );
                    if (
                      Object.keys(sanitizedChanged).length > 0 ||
                      unset.length > 0
                    ) {
                      outboxOps.push({
                        opId: createId(),
                        deviceId: meta.deviceId,
                        seq: batchSeq,
                        opIndex: opIndex++,
                        hlc,
                        schemaVersion: 10,
                        table: syncedTable,
                        entityId: encodeEntityId(syncedTable, pk),
                        opType: "patch",
                        baseRev: prevRev,
                        ...(Object.keys(sanitizedChanged).length > 0
                          ? { fields: sanitizedChanged }
                          : {}),
                        ...(unset.length > 0 ? { unsetFields: unset } : {}),
                        status: "pending",
                        createdAt: now,
                      });
                    }
                  }
                }

                response = await downlevelTable.mutate({
                  ...req,
                  values: stampedValues,
                });
              } else if (req.type === "delete") {
                const keys = req.keys;
                // Only record tombstones/ops for keys that actually exist.
                const existing = await downlevelTable.getMany({
                  trans: req.trans,
                  keys,
                });
                response = await downlevelTable.mutate(req);

                let batchSeq: number | null = null;
                let opIndex = 0;
                for (let i = 0; i < keys.length; i++) {
                  const prev = existing[i] as
                    | Record<string, unknown>
                    | undefined;
                  if (!prev) continue;
                  if (batchSeq === null) {
                    localSeq += 1;
                    batchSeq = localSeq;
                  }
                  hlcState = tickHlc(hlcState, meta.deviceId, now);
                  const hlc = formatHlc(hlcState);
                  const entityId = encodeEntityId(syncedTable, keys[i]!);
                  const prevRev =
                    typeof prev._rev === "number" ? prev._rev : 0;

                  outboxOps.push({
                    opId: createId(),
                    deviceId: meta.deviceId,
                    seq: batchSeq,
                    opIndex: opIndex++,
                    hlc,
                    schemaVersion: 10,
                    table: syncedTable,
                    entityId,
                    opType: "delete",
                    baseRev: prevRev,
                    status: "pending",
                    createdAt: now,
                  });
                  tombstones.push({
                    table: syncedTable,
                    entityId,
                    deletedAt: now,
                    deletedHlc: hlc,
                    deviceId: meta.deviceId,
                    snapshot: sanitizeFieldsForOutbox(syncedTable, prev),
                  });
                }
              } else {
                // deleteRange (e.g. table.clear() or where().delete())
                const existingQuery = await downlevelTable.query({
                  trans: req.trans,
                  query: {
                    index: downlevelTable.schema.primaryKey,
                    range: req.range,
                  },
                  values: true,
                });
                response = await downlevelTable.mutate(req);

                if (existingQuery.result.length > 0) {
                  localSeq += 1;
                  for (let i = 0; i < existingQuery.result.length; i++) {
                    const prev = existingQuery.result[i] as Record<
                      string,
                      unknown
                    >;
                    hlcState = tickHlc(hlcState, meta.deviceId, now);
                    const hlc = formatHlc(hlcState);
                    const pk = extractPrimaryKey(syncedTable, prev);
                    const entityId = encodeEntityId(syncedTable, pk);
                    const prevRev =
                      typeof prev._rev === "number" ? prev._rev : 0;

                    outboxOps.push({
                      opId: createId(),
                      deviceId: meta.deviceId,
                      seq: localSeq,
                      opIndex: i,
                      hlc,
                      schemaVersion: 10,
                      table: syncedTable,
                      entityId,
                      opType: "delete",
                      baseRev: prevRev,
                      status: "pending",
                      createdAt: now,
                    });
                    tombstones.push({
                      table: syncedTable,
                      entityId,
                      deletedAt: now,
                      deletedHlc: hlc,
                      deviceId: meta.deviceId,
                      snapshot: sanitizeFieldsForOutbox(syncedTable, prev),
                    });
                  }
                }
              }

              if (outboxOps.length > 0) {
                await outboxTable.mutate({
                  type: "add",
                  trans: req.trans,
                  values: outboxOps,
                });
              }

              if (tombstones.length > 0) {
                await tombstoneTable.mutate({
                  type: "put",
                  trans: req.trans,
                  values: tombstones,
                });
              }

              if (
                outboxOps.length > 0 ||
                meta.needsDeviceIdPersist ||
                meta.isDemoUntouched
              ) {
                const metaUpdates: { key: string; value: unknown }[] = [
                  { key: "deviceId", value: meta.deviceId },
                  { key: "hlcState", value: hlcState },
                  { key: "localSeq", value: localSeq },
                ];
                if (meta.isDemoUntouched && outboxOps.length > 0) {
                  metaUpdates.push({ key: "isDemoUntouched", value: false });
                }
                await metaTable.mutate({
                  type: "put",
                  trans: req.trans,
                  values: metaUpdates,
                });
              }

              if (outboxOps.length > 0 && typeof window !== "undefined") {
                queueMicrotask(() => window.dispatchEvent(new Event("nbx:outbox")));
              }

              return response;
            },
          };
        },
      };
    },
  };

  db.use(middleware);
}

/**
 * Reads the local device ID from `syncMeta`, generating and persisting one if
 * the database has not yet initialized sync metadata.
 */
export async function getOrInitDeviceId(db: NanoboardXDB): Promise<string> {
  return db.transaction("rw", db.syncMeta, async () => {
    const existing = await db.syncMeta.get("deviceId");
    if (typeof existing?.value === "string") {
      return existing.value;
    }
    const deviceId = generateDeviceId();
    await db.syncMeta.put({ key: "deviceId", value: deviceId });
    return deviceId;
  });
}

export async function getPendingOutboxCount(db: NanoboardXDB): Promise<number> {
  return db.syncOutbox.where("status").equals("pending").count();
}

export async function getIsDemoUntouched(db: NanoboardXDB): Promise<boolean> {
  const row = await db.syncMeta.get("isDemoUntouched");
  return row?.value === true;
}
