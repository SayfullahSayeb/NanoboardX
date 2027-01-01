import { createId } from "@paralleldrive/cuid2";
import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type { NanoboardXDB } from "@/lib/db/db";
import type {
  Column,
  Label,
  Page,
  PageAsset,
  PageContent,
  Project,
  SyncConflictRecord,
  SyncedTableName,
  SyncOutboxEntry,
  SyncTombstoneRecord,
  Task,
  TaskLabel,
  Whiteboard,
} from "@/lib/db/schema";
import type { JSONContent } from "@tiptap/core";
import { extractContentText } from "@/lib/pages/document";
import { compareHlc, parseHlc } from "./hlc";
import { threeWayMergePageContent } from "./page-content-merge";
import {
  isEmptyPageContent,
  isPageContentMeaningfullyEqual,
} from "./page-content-normalize";

export interface SyncBatchOp {
  opId: string;
  deviceId: string;
  seq: number;
  opIndex: number;
  hlc: string;
  schemaVersion: number;
  table: SyncedTableName | "*";
  entityId: string;
  opType: SyncOutboxEntry["opType"];
  baseRev: number;
  fields?: Record<string, unknown>;
  unsetFields?: string[];
}

export interface MergeApplyResult {
  applied: number;
  skippedDuplicate: number;
  conflictsCreated: number;
}

const SYNC_META_KEYS = new Set(["_hlc", "_rev", "_fieldHlc", "_syncedContentJson"]);

function decodePrimaryKey(
  table: SyncedTableName,
  entityId: string,
): string | [string, string] {
  if (table === "taskLabels") {
    const parsed = JSON.parse(entityId) as [string, string];
    if (!Array.isArray(parsed) || parsed.length !== 2) {
      throw new Error(`Invalid taskLabels entityId: ${entityId}`);
    }
    return parsed;
  }
  return entityId;
}


/** Deterministic 64-bit hex hash (two FNV-1a 32-bit lanes) for conflict copy IDs. */
export function deterministicHashHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return (
    (h1 >>> 0).toString(16).padStart(8, "0") +
    (h2 >>> 0).toString(16).padStart(8, "0")
  );
}

/**
 * Pure TypeScript Excalidraw element-level reconciliation (Section 5).
 * Keeps `isDeleted: true` tombstones so deletions propagate across devices.
 * Tie-breaker matches Excalidraw `reconcileElements`: higher `version` wins;
 * on equal `version`, lower `versionNonce` wins.
 */
export function reconcileExcalidrawElements(
  localElements: readonly ExcalidrawElement[],
  remoteElements: readonly ExcalidrawElement[],
): ExcalidrawElement[] {
  const byId = new Map<string, ExcalidrawElement>();
  const order: string[] = [];

  for (const el of localElements) {
    if (!el || typeof el.id !== "string") continue;
    byId.set(el.id, el);
    order.push(el.id);
  }

  for (const remote of remoteElements) {
    if (!remote || typeof remote.id !== "string") continue;
    const local = byId.get(remote.id);
    if (!local) {
      byId.set(remote.id, remote);
      order.push(remote.id);
      continue;
    }
    const localVer = typeof local.version === "number" ? local.version : 0;
    const remoteVer = typeof remote.version === "number" ? remote.version : 0;
    if (remoteVer > localVer) {
      byId.set(remote.id, remote);
    } else if (remoteVer === localVer) {
      const localNonce =
        typeof local.versionNonce === "number" ? local.versionNonce : 0;
      const remoteNonce =
        typeof remote.versionNonce === "number" ? remote.versionNonce : 0;
      if (remoteNonce < localNonce) {
        byId.set(remote.id, remote);
      } else if (remoteNonce === localNonce) {
        const localUpd = typeof local.updated === "number" ? local.updated : 0;
        const remoteUpd =
          typeof remote.updated === "number" ? remote.updated : 0;
        if (remoteUpd > localUpd) {
          byId.set(remote.id, remote);
        }
      }
    }
  }

  const merged = order
    .map((id) => byId.get(id))
    .filter((el): el is ExcalidrawElement => Boolean(el));

  // If elements carry Excalidraw fractional `index` keys, sort deterministically
  // so two devices merging in opposite orders produce identical arrays.
  const allHaveIndex =
    merged.length > 0 &&
    merged.every(
      (el) =>
        typeof (el as { index?: unknown }).index === "string" &&
        ((el as { index?: string }).index?.length ?? 0) > 0,
    );
  if (allHaveIndex) {
    merged.sort((a, b) => {
      const ia = (a as { index: string }).index;
      const ib = (b as { index: string }).index;
      if (ia !== ib) return ia < ib ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  } else {
    // Deterministic fallback when elements lack fractional index
    merged.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  return merged;
}

function getFieldHlc(
  row: Record<string, unknown>,
  field: string,
): string | null {
  const map = row._fieldHlc as Record<string, string> | undefined;
  if (map && typeof map[field] === "string") {
    return map[field];
  }
  return typeof row._hlc === "string" ? row._hlc : null;
}

function isConcurrentWithExisting(
  existing: Record<string, unknown>,
  op: SyncBatchOp,
  field?: string,
): boolean {
  const existingRev = typeof existing._rev === "number" ? existing._rev : 0;
  if (op.baseRev >= existingRev) {
    return false;
  }
  const refHlc = field
    ? getFieldHlc(existing, field)
    : typeof existing._hlc === "string"
      ? existing._hlc
      : null;
  if (!refHlc) return false;
  try {
    const parsed = parseHlc(refHlc);
    return parsed.deviceId !== op.deviceId;
  } catch {
    return true;
  }
}

async function recordConflict(
  db: NanoboardXDB,
  conflict: Omit<SyncConflictRecord, "id" | "status" | "createdAt"> & {
    id?: string;
    createdAt?: number;
  },
): Promise<boolean> {
  const id = conflict.id ?? `cf_${createId()}`;
  const existing = await db.syncConflicts.get(id);
  if (existing) return false;
  await db.syncConflicts.put({
    id,
    table: conflict.table,
    entityId: conflict.entityId,
    status: "open",
    kind: conflict.kind,
    localValue: conflict.localValue,
    remoteValue: conflict.remoteValue,
    createdAt: conflict.createdAt ?? Date.now(),
  });
  return true;
}

function mergeFieldsLww(
  existing: Record<string, unknown>,
  op: SyncBatchOp,
  tableName?: SyncedTableName,
): {
  merged: Record<string, unknown>;
  fieldConflicts: { field: string; localValue: unknown; remoteValue: unknown }[];
} {
  const merged: Record<string, unknown> = { ...existing };
  const fieldHlc: Record<string, string> = {
    ...((existing._fieldHlc as Record<string, string> | undefined) ?? {}),
  };
  const fieldConflicts: {
    field: string;
    localValue: unknown;
    remoteValue: unknown;
  }[] = [];

  const incomingFields = op.fields ?? {};
  for (const [key, remoteVal] of Object.entries(incomingFields)) {
    if (SYNC_META_KEYS.has(key)) continue;
    const localHlc = getFieldHlc(existing, key);
    const localVal = existing[key];

    // Monotonic counters (projects.lastTaskNumber) merge silently as max()
    if (
      tableName === "projects" &&
      key === "lastTaskNumber" &&
      typeof localVal === "number" &&
      typeof remoteVal === "number"
    ) {
      merged[key] = Math.max(localVal, remoteVal);
      fieldHlc[key] =
        !localHlc || compareHlc(op.hlc, localHlc) >= 0 ? op.hlc : localHlc;
      continue;
    }

    // Standard fields resolve silently via last-writer-wins by HLC
    if (!localHlc || compareHlc(op.hlc, localHlc) >= 0) {
      merged[key] = remoteVal;
      fieldHlc[key] = op.hlc;
    }
  }

  for (const key of op.unsetFields ?? []) {
    if (SYNC_META_KEYS.has(key)) continue;
    const localHlc = getFieldHlc(existing, key);
    if (!localHlc || compareHlc(op.hlc, localHlc) >= 0) {
      delete merged[key];
      fieldHlc[key] = op.hlc;
    }
  }

  const existingHlc =
    typeof existing._hlc === "string" ? existing._hlc : op.hlc;
  merged._hlc =
    compareHlc(op.hlc, existingHlc) >= 0 ? op.hlc : existingHlc;
  const existingRev = typeof existing._rev === "number" ? existing._rev : 0;
  merged._rev = Math.max(existingRev, op.baseRev) + 1;
  merged._fieldHlc = fieldHlc;

  return { merged, fieldConflicts };
}

function buildNewRowFromOp(op: SyncBatchOp): Record<string, unknown> {
  const fields = { ...(op.fields ?? {}) };
  for (const key of SYNC_META_KEYS) {
    delete fields[key];
  }
  const fieldHlc: Record<string, string> = {};
  for (const key of Object.keys(fields)) {
    if (fields[key] !== undefined) {
      fieldHlc[key] = op.hlc;
    }
  }
  return {
    ...fields,
    _hlc: op.hlc,
    _rev: Math.max(1, op.baseRev + 1),
    _fieldHlc: fieldHlc,
  };
}

/**
 * Ensures a project row has a unique slug across all projects.
 * Older HLC keeps the slug; newer is remapped (e.g. WR -> WR2) + conflict logged.
 */
async function resolveProjectSlugCollision(
  db: NanoboardXDB,
  candidate: Project,
): Promise<number> {
  const allProjects = await db.projects.toArray();
  const sameSlug = allProjects.find(
    (p) => p.id !== candidate.id && p.slug === candidate.slug,
  );
  if (!sameSlug) {
    await db.projects.put(candidate);
    return 0;
  }

  const existingSlugs = new Set(allProjects.map((p) => p.slug));
  const nextUniqueSlug = (base: string): string => {
    let suffix = 2;
    while (existingSlugs.has(`${base}${suffix}`)) {
      suffix += 1;
    }
    const chosen = `${base}${suffix}`;
    existingSlugs.add(chosen);
    return chosen;
  };

  const candHlc = candidate._hlc ?? "";
  const otherHlc = sameSlug._hlc ?? "";
  const cmp =
    candHlc && otherHlc
      ? compareHlc(candHlc, otherHlc)
      : candidate.id < sameSlug.id
        ? -1
        : 1;

  if (cmp < 0) {
    // Candidate is older -> candidate keeps slug, existing gets remapped
    const oldSlug = sameSlug.slug;
    const remappedSlug = nextUniqueSlug(oldSlug);
    await db.projects.put({ ...sameSlug, slug: remappedSlug });
    await db.projects.put(candidate);
    const created = await recordConflict(db, {
      id: `cf_slug_${deterministicHashHex(`${sameSlug.id}:${oldSlug}`)}`,
      table: "projects",
      entityId: sameSlug.id,
      kind: "slug_collision",
      localValue: { slug: oldSlug, remappedTo: remappedSlug },
      remoteValue: { winnerProjectId: candidate.id, slug: oldSlug },
    });
    return created ? 1 : 0;
  } else {
    // Existing is older -> candidate gets remapped
    const oldSlug = candidate.slug;
    const remappedSlug = nextUniqueSlug(oldSlug);
    await db.projects.put({ ...candidate, slug: remappedSlug });
    const created = await recordConflict(db, {
      id: `cf_slug_${deterministicHashHex(`${candidate.id}:${oldSlug}`)}`,
      table: "projects",
      entityId: candidate.id,
      kind: "slug_collision",
      localValue: { winnerProjectId: sameSlug.id, slug: oldSlug },
      remoteValue: { slug: oldSlug, remappedTo: remappedSlug },
    });
    return created ? 1 : 0;
  }
}

/**
 * Resolves &[projectId+number] task number collision deterministically:
 * Older HLC keeps the number; newer remaps to maxNumber + 1 and updates
 * project.lastTaskNumber.
 */
async function putTaskWithNumberResolution(
  db: NanoboardXDB,
  candidate: Task,
): Promise<number> {
  // Detach orphaned parentId if parent is tombstoned
  let taskToSave = candidate;
  if (taskToSave.parentId) {
    const parentTomb = await db.syncTombstones.get([
      "tasks",
      taskToSave.parentId,
    ]);
    if (parentTomb) {
      const copy = { ...taskToSave };
      delete copy.parentId;
      taskToSave = copy;
    }
  }

  const projectTasks = await db.tasks
    .where("projectId")
    .equals(taskToSave.projectId)
    .toArray();

  const colliding = projectTasks.find(
    (t) => t.id !== taskToSave.id && t.number === taskToSave.number,
  );

  let maxNum = projectTasks.reduce(
    (acc, t) => (t.number > acc ? t.number : acc),
    taskToSave.number,
  );

  if (!colliding) {
    await db.tasks.put(taskToSave);
  } else {
    const candHlc = taskToSave._hlc ?? "";
    const otherHlc = colliding._hlc ?? "";
    const cmp =
      candHlc && otherHlc
        ? compareHlc(candHlc, otherHlc)
        : taskToSave.id < colliding.id
          ? -1
          : 1;

    if (cmp < 0) {
      // Candidate is older -> candidate keeps number; colliding moves to maxNum + 1 silently
      const newNum = maxNum + 1;
      maxNum = newNum;
      await db.tasks.put({ ...colliding, number: newNum });
      await db.tasks.put(taskToSave);
    } else {
      // Existing is older -> candidate moves to maxNum + 1 silently
      const newNum = maxNum + 1;
      maxNum = newNum;
      await db.tasks.put({ ...taskToSave, number: newNum });
    }
  }

  // Keep project.lastTaskNumber at least maxNum
  const project = await db.projects.get(taskToSave.projectId);
  if (project && project.lastTaskNumber < maxNum) {
    await db.projects.put({ ...project, lastTaskNumber: maxNum });
  }

  return 0;
}

/**
 * Resolves &[projectId+name] label collision deterministically:
 * Lexicographically smaller canonical id wins; duplicate's taskLabels rows
 * are re-pointed to winner and duplicate is tombstoned.
 */
async function putLabelWithNameResolution(
  db: NanoboardXDB,
  candidate: Label,
  op: SyncBatchOp,
): Promise<number> {
  const projectLabels = await db.labels
    .where("projectId")
    .equals(candidate.projectId)
    .toArray();
  const colliding = projectLabels.find(
    (l) => l.id !== candidate.id && l.name === candidate.name,
  );

  if (!colliding) {
    await db.labels.put(candidate);
    return 0;
  }

  // Deterministic canonical winner: smaller id
  const [winner, loser] =
    candidate.id < colliding.id
      ? [candidate, colliding]
      : [colliding, candidate];

  // Re-point any taskLabels referencing loser -> winner
  const loserJoins = await db.taskLabels
    .where("labelId")
    .equals(loser.id)
    .toArray();
  for (const join of loserJoins) {
    await db.taskLabels.delete([join.taskId, join.labelId]);
    const existingWinnerJoin = await db.taskLabels.get([
      join.taskId,
      winner.id,
    ]);
    if (!existingWinnerJoin) {
      await db.taskLabels.put({
        ...join,
        labelId: winner.id,
      });
    }
  }

  // Delete loser if present and tombstone with mergedIntoId
  await db.labels.delete(loser.id);
  await db.syncTombstones.put({
    table: "labels",
    entityId: loser.id,
    deletedAt: Date.now(),
    deletedHlc: op.hlc,
    deviceId: op.deviceId,
    mergedIntoId: winner.id,
  });
  await db.labels.put(winner);

  const created = await recordConflict(db, {
    id: `cf_label_${deterministicHashHex(`${winner.id}:${loser.id}`)}`,
    table: "labels",
    entityId: winner.id,
    kind: "label_name_collision",
    localValue: { canonicalLabelId: winner.id, name: winner.name },
    remoteValue: { mergedDuplicateId: loser.id, name: loser.name },
  });
  return created ? 1 : 0;
}

/**
 * Applies a whiteboard put/patch using Excalidraw element-level reconciliation,
 * preserving local-only appState and resolving concurrent &[projectId] creation
 * into the lexicographically canonical whiteboardId.
 */

function mergeWhiteboardFiles(
  existingFiles: Record<string, unknown> | undefined,
  incomingFiles: unknown,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...(existingFiles ?? {}) };
  if (incomingFiles && typeof incomingFiles === "object") {
    for (const [fid, incoming] of Object.entries(
      incomingFiles as Record<string, Record<string, unknown>>,
    )) {
      if (!incoming || typeof incoming !== "object") continue;
      const prev = merged[fid] as Record<string, unknown> | undefined;
      if (prev && typeof prev.dataURL === "string" && prev.dataURL.length > 0) {
        // Preserve already-hydrated local dataURL while keeping attachmentId metadata
        merged[fid] = {
          ...incoming,
          ...prev,
          attachmentId: incoming.attachmentId ?? prev.attachmentId,
        };
      } else {
        merged[fid] = { ...incoming };
      }
    }
  }
  return merged;
}

async function applyWhiteboardOp(
  db: NanoboardXDB,
  op: SyncBatchOp,
): Promise<number> {
  const incomingFields = op.fields ?? {};
  const projectId =
    typeof incomingFields.projectId === "string"
      ? incomingFields.projectId
      : undefined;

  const existingById = await db.whiteboards.get(op.entityId);
  const existingByProject = projectId
    ? await db.whiteboards.where("projectId").equals(projectId).first()
    : undefined;

  // Handle concurrent &[projectId] creation with different whiteboard IDs
  let targetId = op.entityId;
  let existing = existingById;
  if (existingByProject && existingByProject.id !== op.entityId) {
    const canonicalId =
      existingByProject.id < op.entityId ? existingByProject.id : op.entityId;
    const loserId =
      canonicalId === existingByProject.id ? op.entityId : existingByProject.id;

    // Merge elements from both existing rows if both exist
    const baseElements = existingByProject.elements ?? [];
    const secondElements = existingById?.elements ?? [];
    const combinedExisting = reconcileExcalidrawElements(
      baseElements,
      secondElements,
    );

    // Delete loser row first so &[projectId] unique index never throws
    await db.whiteboards.delete(loserId);
    if (canonicalId !== existingByProject.id) {
      await db.whiteboards.delete(existingByProject.id);
    }

    targetId = canonicalId;
    existing = {
      ...existingByProject,
      id: canonicalId,
      elements: combinedExisting,
      appState: existingByProject.appState ?? existingById?.appState ?? {},
    };
  }

  const remoteElements = Array.isArray(incomingFields.elements)
    ? (incomingFields.elements as ExcalidrawElement[])
    : [];

  let nextBoard: Whiteboard;
  if (existing) {
    const reconciled =
      "elements" in incomingFields
        ? reconcileExcalidrawElements(existing.elements ?? [], remoteElements)
        : [...(existing.elements ?? [])];

    const existingHlc = existing._hlc ?? op.hlc;
    const nextHlc =
      compareHlc(op.hlc, existingHlc) >= 0 ? op.hlc : existingHlc;
    const nextRev = Math.max(existing._rev ?? 0, op.baseRev) + 1;

    nextBoard = {
      ...existing,
      id: targetId,
      projectId: projectId ?? existing.projectId,
      elements: reconciled,
      // appState stays strictly local-only
      appState: existing.appState ?? {},
      // Merge remote file metadata (with attachmentId) while preserving hydrated local dataURLs
      files: mergeWhiteboardFiles(
        existing.files as Record<string, unknown> | undefined,
        incomingFields.files,
      ) as Whiteboard["files"],
      updatedAt: Math.max(
        existing.updatedAt ?? 0,
        typeof incomingFields.updatedAt === "number"
          ? incomingFields.updatedAt
          : 0,
      ),
      _hlc: nextHlc,
      _rev: nextRev,
      _fieldHlc: {
        ...(existing._fieldHlc ?? {}),
        elements: nextHlc,
        updatedAt: nextHlc,
      },
    };
  } else {
    const now = Date.now();
    nextBoard = {
      id: targetId,
      projectId: projectId ?? "",
      elements: reconcileExcalidrawElements([], remoteElements),
      appState: {},
      files: mergeWhiteboardFiles(
        undefined,
        incomingFields.files,
      ) as Whiteboard["files"],
      createdAt:
        typeof incomingFields.createdAt === "number"
          ? incomingFields.createdAt
          : now,
      updatedAt:
        typeof incomingFields.updatedAt === "number"
          ? incomingFields.updatedAt
          : now,
      _hlc: op.hlc,
      _rev: Math.max(1, op.baseRev + 1),
      _fieldHlc: { elements: op.hlc, updatedAt: op.hlc },
    };
  }

  await db.whiteboards.put(nextBoard);

  // Maintain local-only whiteboardPreviews presence
  if (nextBoard.projectId) {
    const hasLiveElements = nextBoard.elements.some((el) => !el.isDeleted);
    const existingPreview = await db.whiteboardPreviews.get(
      nextBoard.projectId,
    );
    if (hasLiveElements) {
      if (!existingPreview) {
        await db.whiteboardPreviews.put({
          projectId: nextBoard.projectId,
          dataUrl: "",
          updatedAt: nextBoard.updatedAt,
        });
      }
    } else if (existingPreview) {
      await db.whiteboardPreviews.delete(nextBoard.projectId);
    }
  }

  return 0;
}

/**
 * Applies a TipTap pageContents op using Section 5 "Conflict Copy for v1":
 * - Sequential edits replace content directly.
 * - Concurrent edits (different device, baseRev < existing._rev, content differs):
 *   higher HLC keeps the original page slot; losing version is saved as a
 *   deterministic sibling page "Conflict copy - <Title> (<device>, <YYYY-MM-DD>)".
 */
async function applyPageContentOp(
  db: NanoboardXDB,
  op: SyncBatchOp,
): Promise<number> {
  const existing = (await db.pageContents.get(op.entityId)) as
    | (PageContent & { _syncedContentJson?: JSONContent })
    | undefined;
  const incomingFields = op.fields ?? {};

  if (!existing) {
    const row = buildNewRowFromOp(op) as unknown as PageContent & {
      _syncedContentJson?: JSONContent;
    };
    if (!row.pageId) row.pageId = op.entityId;
    row._syncedContentJson = row.contentJson;
    await db.pageContents.put(row);
    return 0;
  }

  const incomingJson = (
    "contentJson" in incomingFields
      ? incomingFields.contentJson
      : existing.contentJson
  ) as PageContent["contentJson"];
  const incomingText =
    typeof incomingFields.contentText === "string"
      ? incomingFields.contentText
      : existing.contentText;

  // Normalization-only diffs (UniqueID attrs.id, trailing empty paragraphs, key order)
  // are never conflicts.
  const contentDiffers = !isPageContentMeaningfullyEqual(
    existing.contentJson,
    incomingJson,
  );

  const concurrent =
    contentDiffers &&
    isConcurrentWithExisting(
      existing as unknown as Record<string, unknown>,
      op,
      "contentJson",
    );

  if (!concurrent) {
    const { merged } = mergeFieldsLww(
      existing as unknown as Record<string, unknown>,
      op,
      "pageContents",
    );
    (merged as Record<string, unknown>)._syncedContentJson = merged.contentJson;
    await db.pageContents.put(merged as unknown as PageContent);
    return 0;
  }

  const localContentHlc =
    getFieldHlc(existing as unknown as Record<string, unknown>, "contentJson") ??
    existing._hlc ??
    "0000000000000:0000:local";
  const nextRev = Math.max(existing._rev ?? 0, op.baseRev) + 1;
  const higherHlc =
    compareHlc(op.hlc, localContentHlc) >= 0 ? op.hlc : localContentHlc;
  const resolvedProjectId =
    typeof incomingFields.projectId === "string"
      ? incomingFields.projectId
      : existing.projectId;

  // Empty vs non-empty: non-empty content always wins silently (never make a
  // conflict copy of an empty page).
  const localEmpty = isEmptyPageContent(existing.contentJson);
  const remoteEmpty = isEmptyPageContent(incomingJson);
  if (localEmpty !== remoteEmpty) {
    const keptJson = localEmpty ? incomingJson : existing.contentJson;
    const keptText = localEmpty ? incomingText : existing.contentText;
    await db.pageContents.put({
      ...existing,
      projectId: resolvedProjectId,
      contentJson: keptJson,
      contentText: keptText,
      _hlc: higherHlc,
      _rev: nextRev,
      _fieldHlc: {
        ...(existing._fieldHlc ?? {}),
        contentJson: higherHlc,
        contentText: higherHlc,
      },
      _syncedContentJson: keptJson,
    } as PageContent);
    return 0;
  }

  // Try deterministic symmetric 3-way top-level block merge when we have the
  // last common synced base. If edits touched different blocks, merge cleanly
  // with zero conflicts!
  if (existing._syncedContentJson) {
    const mergedDoc = threeWayMergePageContent(
      existing._syncedContentJson,
      existing.contentJson,
      incomingJson,
    );
    if (mergedDoc) {
      const mergedText = extractContentText(mergedDoc);
      await db.pageContents.put({
        ...existing,
        projectId: resolvedProjectId,
        contentJson: mergedDoc,
        contentText: mergedText,
        _hlc: higherHlc,
        _rev: nextRev,
        _fieldHlc: {
          ...(existing._fieldHlc ?? {}),
          contentJson: higherHlc,
          contentText: higherHlc,
        },
        _syncedContentJson: mergedDoc,
      } as PageContent);
      return 0;
    }
  }

  // True concurrent conflicting edit to the same block -> Conflict Copy!
  const remoteWinsOriginal = compareHlc(op.hlc, localContentHlc) >= 0;

  const losingHlc = remoteWinsOriginal ? localContentHlc : op.hlc;
  const losingJson = remoteWinsOriginal ? existing.contentJson : incomingJson;
  const losingText = remoteWinsOriginal ? existing.contentText : incomingText;
  const winningHlc = remoteWinsOriginal ? op.hlc : localContentHlc;
  const winningJson = remoteWinsOriginal ? incomingJson : existing.contentJson;
  const winningText = remoteWinsOriginal ? incomingText : existing.contentText;

  // 1. Update original pageContents with deterministic winner
  await db.pageContents.put({
    ...existing,
    projectId: resolvedProjectId,
    contentJson: winningJson,
    contentText: winningText,
    _hlc: winningHlc,
    _rev: nextRev,
    _fieldHlc: {
      ...(existing._fieldHlc ?? {}),
      contentJson: winningHlc,
      contentText: winningHlc,
    },
    _syncedContentJson: winningJson,
  } as PageContent);

  // 2. Create (or update existing open) deterministic sibling Conflict Copy page
  const origPage = await db.pages.get(op.entityId);
  const parsedLosing = parseHlc(losingHlc);
  const shortDev = parsedLosing.deviceId.slice(0, 10);
  const utcDate = new Date(parsedLosing.wallMs).toISOString().slice(0, 10);
  const origTitle = origPage?.title?.trim() || "Untitled";
  const copyTitle = `Conflict copy - ${origTitle} (${shortDev}, ${utcDate})`;
  const projectId = origPage?.projectId ?? resolvedProjectId ?? "";

  // If the same losing device already has an open conflict copy for this page
  // (e.g., from multiple sequential offline edits), update it in place instead
  // of spawning multiple duplicate conflict copies.
  const openPageConflicts = await db.syncConflicts
    .where("status")
    .equals("open")
    .filter(
      (c) =>
        c.table === "pageContents" &&
        c.entityId === op.entityId &&
        c.kind === "page_conflict_copy" &&
        (c.remoteValue as Record<string, unknown> | undefined)
          ?.losingDeviceId === parsedLosing.deviceId,
    )
    .toArray();

  if (openPageConflicts.length > 0) {
    const prevConflict = openPageConflicts[0]!;
    const prevCopyId = (
      prevConflict.localValue as Record<string, unknown> | undefined
    )?.conflictCopyPageId;
    const prevLosingHlc = (
      prevConflict.remoteValue as Record<string, unknown> | undefined
    )?.losingHlc;
    if (
      typeof prevCopyId === "string" &&
      (typeof prevLosingHlc !== "string" ||
        compareHlc(losingHlc, prevLosingHlc) >= 0)
    ) {
      const prevCopyPage = await db.pages.get(prevCopyId);
      if (prevCopyPage) {
        await db.pages.put({
          ...prevCopyPage,
          title: copyTitle,
          updatedAt: parsedLosing.wallMs,
          _hlc: losingHlc,
        });
      }
      await db.pageContents.put({
        pageId: prevCopyId,
        projectId,
        contentJson: losingJson,
        contentText: losingText,
        _hlc: losingHlc,
        _rev: (prevCopyPage?._rev ?? 0) + 1,
        _fieldHlc: {
          contentJson: losingHlc,
          contentText: losingHlc,
        },
        _syncedContentJson: losingJson,
      } as PageContent);
      await db.syncConflicts.put({
        ...prevConflict,
        localValue: {
          conflictCopyPageId: prevCopyId,
          conflictCopyTitle: copyTitle,
          winningHlc,
        },
        remoteValue: {
          losingHlc,
          losingDeviceId: parsedLosing.deviceId,
        },
      });
      return 0;
    }
  }

  const conflictPageId = `cc_${deterministicHashHex(`${op.entityId}:${losingHlc}`)}`;
  const existingCopy = await db.pages.get(conflictPageId);

  if (!existingCopy) {
    const copyPage: Page = {
      id: conflictPageId,
      projectId,
      title: copyTitle,
      logo: origPage?.logo ?? null,
      isFavorite: false,
      isLocked: false,
      createdAt: parsedLosing.wallMs,
      updatedAt: parsedLosing.wallMs,
      _hlc: losingHlc,
      _rev: 1,
      _fieldHlc: {
        title: losingHlc,
        projectId: losingHlc,
      },
    };
    const copyContent = {
      pageId: conflictPageId,
      projectId,
      contentJson: losingJson,
      contentText: losingText,
      _hlc: losingHlc,
      _rev: 1,
      _fieldHlc: {
        contentJson: losingHlc,
        contentText: losingHlc,
      },
      _syncedContentJson: losingJson,
    } as PageContent;
    await db.pages.put(copyPage);
    await db.pageContents.put(copyContent);
  }

  const created = await recordConflict(db, {
    id: `cf_${conflictPageId}`,
    table: "pageContents",
    entityId: op.entityId,
    kind: "page_conflict_copy",
    localValue: {
      conflictCopyPageId: conflictPageId,
      conflictCopyTitle: copyTitle,
      winningHlc,
    },
    remoteValue: {
      losingHlc,
      losingDeviceId: parsedLosing.deviceId,
    },
  });

  return created ? 1 : 0;
}

/**
 * Applies a single remote op inside an active `withRemoteOrigin` transaction.
 * Caller must ensure `op.opId` has not already been applied.
 */
export async function applyRemoteOp(
  db: NanoboardXDB,
  op: SyncBatchOp,
): Promise<{ conflictsCreated: number }> {
  if (op.table === "*" || op.opType === "restore") {
    return { conflictsCreated: 0 };
  }

  // Automatic-backup restore ops are authoritative: the restored state is the
  // new truth. Older ops (hlc below the restore) are ignored, and newer
  // restore ops overwrite without creating conflict copies.
  const restoreMark = await db.syncMeta.get("restoreAuthoritativeHlc");
  const restoreHlc =
    typeof restoreMark?.value === "string" ? restoreMark.value : null;
  const isRestoreOp = op.opId.startsWith("nbxrestore:");
  if (restoreHlc && compareHlc(op.hlc, restoreHlc) < 0) {
    return { conflictsCreated: 0 };
  }
  if (isRestoreOp) {
    if (!restoreHlc || compareHlc(op.hlc, restoreHlc) > 0) {
      await db.syncMeta.put({ key: "restoreAuthoritativeHlc", value: op.hlc });
    }
    return applyAuthoritativeRestoreOp(db, op);
  }

  const tableName = op.table;
  const table = db.table(tableName);

  // Special handling for taskLabels (add-wins set with tombstones + label merge redirect)
  if (tableName === "taskLabels") {
    const [taskId, rawLabelId] = decodePrimaryKey("taskLabels", op.entityId) as [
      string,
      string,
    ];
    let labelId = rawLabelId;
    // Redirect if label was merged into a canonical label
    const labelTomb = await db.syncTombstones.get(["labels", labelId]);
    if (labelTomb?.mergedIntoId) {
      labelId = labelTomb.mergedIntoId;
    }
    const pk: [string, string] = [taskId, labelId];
    const encodedId = JSON.stringify(pk);

    if (op.opType === "delete") {
      const existing = (await db.taskLabels.get(pk)) as TaskLabel | undefined;
      if (!existing || !existing._hlc || compareHlc(op.hlc, existing._hlc) > 0) {
        await db.taskLabels.delete(pk);
        await db.syncTombstones.put({
          table: "taskLabels",
          entityId: encodedId,
          deletedAt: Date.now(),
          deletedHlc: op.hlc,
          deviceId: op.deviceId,
        });
      }
      return { conflictsCreated: 0 };
    }

    const tomb = await db.syncTombstones.get(["taskLabels", encodedId]);
    if (tomb && compareHlc(tomb.deletedHlc, op.hlc) > 0) {
      // Strictly older attach than existing tombstone -> keep deleted
      return { conflictsCreated: 0 };
    }
    if (tomb) {
      await db.syncTombstones.delete(["taskLabels", encodedId]);
    }
    await db.taskLabels.put({
      taskId,
      labelId,
      _hlc: op.hlc,
      _rev: Math.max(1, op.baseRev + 1),
      _fieldHlc: { taskId: op.hlc, labelId: op.hlc },
    });
    return { conflictsCreated: 0 };
  }

  // Handle DELETE ops for all other synced tables
  if (op.opType === "delete") {
    const pk = decodePrimaryKey(tableName, op.entityId);
    const existing = (await table.get(pk)) as
      | Record<string, unknown>
      | undefined;

    if (existing) {
      const existingHlc =
        typeof existing._hlc === "string" ? existing._hlc : "";
      const concurrentLocalEdit =
        isConcurrentWithExisting(existing, op) ||
        (existingHlc !== "" && compareHlc(existingHlc, op.hlc) > 0);

      // Delete vs edit: edit wins (keep row) + surface conflict!
      if (concurrentLocalEdit) {
        const created = await recordConflict(db, {
          id: `cf_del_${deterministicHashHex(`${tableName}:${op.entityId}:${op.hlc}`)}`,
          table: tableName,
          entityId: op.entityId,
          kind: "delete_vs_edit",
          localValue: { kept: true, hlc: existingHlc },
          remoteValue: { deleted: true, hlc: op.hlc, deviceId: op.deviceId },
        });
        return { conflictsCreated: created ? 1 : 0 };
      }

      // Column delete vs task move: if tasks still point to this column, move
      // them to a fallback column in the same project and surface a conflict.
      let extraConflicts = 0;
      if (tableName === "columns") {
        const col = existing as unknown as Column;
        const affectedTasks = await db.tasks
          .where("columnId")
          .equals(col.id)
          .toArray();
        if (affectedTasks.length > 0) {
          const fallback = (
            await db.columns.where("projectId").equals(col.projectId).toArray()
          )
            .filter((c) => c.id !== col.id)
            .sort((a, b) => a.position - b.position)[0];

          if (fallback) {
            for (const task of affectedTasks) {
              await db.tasks.put({
                ...task,
                columnId: fallback.id,
                status: fallback.slug,
              });
            }
            const created = await recordConflict(db, {
              id: `cf_col_${deterministicHashHex(`${col.id}:${op.hlc}`)}`,
              table: "columns",
              entityId: col.id,
              kind: "column_delete_vs_task_move",
              localValue: {
                movedTaskIds: affectedTasks.map((t) => t.id),
                fallbackColumnId: fallback.id,
              },
              remoteValue: { deletedColumnId: col.id, hlc: op.hlc },
            });
            if (created) extraConflicts += 1;
          } else {
            // No fallback column -> resurrect column to protect tasks
            const created = await recordConflict(db, {
              id: `cf_col_${deterministicHashHex(`${col.id}:${op.hlc}`)}`,
              table: "columns",
              entityId: col.id,
              kind: "column_delete_vs_task_move",
              localValue: { keptColumnId: col.id },
              remoteValue: { deletedColumnId: col.id, hlc: op.hlc },
            });
            return { conflictsCreated: created ? 1 : 0 };
          }
        }
      }

      // If deleting a parent task, detach any subtasks' parentId
      if (tableName === "tasks") {
        const subtasks = await db.tasks
          .where("parentId")
          .equals(op.entityId)
          .toArray();
        for (const sub of subtasks) {
          const copy = { ...sub };
          delete copy.parentId;
          await db.tasks.put(copy);
        }
      }

      await table.delete(pk);
      await db.syncTombstones.put({
        table: tableName,
        entityId: op.entityId,
        deletedAt: Date.now(),
        deletedHlc: op.hlc,
        deviceId: op.deviceId,
        snapshot: { ...existing },
      });
      return { conflictsCreated: extraConflicts };
    }

    // Row already absent locally; still record tombstone if newer
    const prevTomb = await db.syncTombstones.get([tableName, op.entityId]);
    if (!prevTomb || compareHlc(op.hlc, prevTomb.deletedHlc) > 0) {
      await db.syncTombstones.put({
        table: tableName,
        entityId: op.entityId,
        deletedAt: Date.now(),
        deletedHlc: op.hlc,
        deviceId: op.deviceId,
        snapshot: prevTomb?.snapshot,
      });
    }
    return { conflictsCreated: 0 };
  }

  // Handle PUT / PATCH ops
  // Check if entity is currently tombstoned (delete vs edit -> edit wins & resurrects!)
  const tombstone: SyncTombstoneRecord | undefined =
    await db.syncTombstones.get([tableName, op.entityId]);
  let conflictsCreated = 0;

  if (tombstone) {
    // If label was deduplicated/merged into canonical winner, redirect edit or ignore
    if (tableName === "labels" && tombstone.mergedIntoId) {
      return { conflictsCreated: 0 };
    }

    // Edit wins over delete (resurrect) whenever edit is from a different device
    // or has a higher HLC than the delete tombstone.
    const editResurrects =
      tombstone.deviceId !== op.deviceId ||
      compareHlc(op.hlc, tombstone.deletedHlc) > 0;

    if (!editResurrects) {
      return { conflictsCreated: 0 };
    }

    await db.syncTombstones.delete([tableName, op.entityId]);
    const created = await recordConflict(db, {
      id: `cf_res_${deterministicHashHex(`${tableName}:${op.entityId}:${tombstone.deletedHlc}:${op.hlc}`)}`,
      table: tableName,
      entityId: op.entityId,
      kind: "delete_vs_edit",
      localValue: { deletedHlc: tombstone.deletedHlc, deletedBy: tombstone.deviceId },
      remoteValue: { resurrectedBy: op.deviceId, hlc: op.hlc, fields: op.fields },
    });
    if (created) conflictsCreated += 1;

    // If this was a partial patch, seed from tombstone.snapshot so required fields remain intact
    if (op.opType === "patch" && tombstone.snapshot) {
      op = {
        ...op,
        fields: { ...tombstone.snapshot, ...(op.fields ?? {}) },
      };
    }
  }

  // Table-specific put/patch handlers
  if (tableName === "whiteboards") {
    conflictsCreated += await applyWhiteboardOp(db, op);
    return { conflictsCreated };
  }

  if (tableName === "pageContents") {
    conflictsCreated += await applyPageContentOp(db, op);
    return { conflictsCreated };
  }

  if (tableName === "pageAssets") {
    const existing = await db.pageAssets.get(op.entityId);
    const incoming = { ...(op.fields ?? {}) };
    delete incoming.blobOmitted;
    if (existing) {
      const { merged } = mergeFieldsLww(
        existing as unknown as Record<string, unknown>,
        { ...op, fields: incoming },
      );
      merged.blob = existing.blob;
      await db.pageAssets.put(merged as unknown as PageAsset);
    } else {
      const row = buildNewRowFromOp({ ...op, fields: incoming });
      row.id = row.id ?? op.entityId;
      row.blob = new Blob([], {
        type:
          typeof row.mimeType === "string"
            ? row.mimeType
            : "application/octet-stream",
      });
      await db.pageAssets.put(row as unknown as PageAsset);
    }
    return { conflictsCreated };
  }

  const pk = decodePrimaryKey(tableName, op.entityId);
  const existing = (await table.get(pk)) as Record<string, unknown> | undefined;

  let nextRow: Record<string, unknown>;
  if (existing) {
    const { merged } = mergeFieldsLww(existing, op, tableName);
    nextRow = merged;
  } else {
    nextRow = buildNewRowFromOp(op);
    if (!nextRow.id && typeof pk === "string") {
      nextRow.id = pk;
    }
  }

  if (tableName === "projects") {
    conflictsCreated += await resolveProjectSlugCollision(
      db,
      nextRow as unknown as Project,
    );
    return { conflictsCreated };
  }

  if (tableName === "tasks") {
    conflictsCreated += await putTaskWithNumberResolution(
      db,
      nextRow as unknown as Task,
    );
    return { conflictsCreated };
  }

  if (tableName === "labels") {
    conflictsCreated += await putLabelWithNameResolution(
      db,
      nextRow as unknown as Label,
      op,
    );
    return { conflictsCreated };
  }

  await table.put(nextRow);
  return { conflictsCreated };
}

async function applyAuthoritativeRestoreOp(
  db: NanoboardXDB,
  op: SyncBatchOp,
): Promise<{ conflictsCreated: number }> {
  const tableName = op.table as SyncedTableName;
  const pk = decodePrimaryKey(tableName, op.entityId);
  const table = db.table(tableName);

  if (op.opType === "delete") {
    await table.delete(pk);
    await db.syncTombstones.put({
      table: tableName,
      entityId: op.entityId,
      deletedAt: Date.now(),
      deletedHlc: op.hlc,
      deviceId: op.deviceId,
    });
    return { conflictsCreated: 0 };
  }

  await db.syncTombstones.delete([tableName, op.entityId]);
  const existing = (await table.get(pk)) as Record<string, unknown> | undefined;

  if (op.opType === "patch" && existing) {
    const next: Record<string, unknown> = { ...existing };
    const fieldHlc: Record<string, string> = {
      ...((existing._fieldHlc as Record<string, string> | undefined) ?? {}),
    };
    for (const [k, v] of Object.entries(op.fields ?? {})) {
      if (SYNC_META_KEYS.has(k)) continue;
      next[k] = v;
      fieldHlc[k] = op.hlc;
    }
    for (const k of op.unsetFields ?? []) {
      if (SYNC_META_KEYS.has(k)) continue;
      delete next[k];
      fieldHlc[k] = op.hlc;
    }
    if (tableName === "pageAssets") next.blob = existing.blob;
    next._hlc = op.hlc;
    next._rev = (typeof existing._rev === "number" ? existing._rev : 0) + 1;
    next._fieldHlc = fieldHlc;
    if (tableName === "pageContents") next._syncedContentJson = next.contentJson;
    await table.put(next);
    return { conflictsCreated: 0 };
  }

  const row = buildNewRowFromOp(op);
  if (tableName === "pageAssets") {
    row.blob =
      existing?.blob ??
      new Blob([], {
        type: typeof row.mimeType === "string" ? row.mimeType : "application/octet-stream",
      });
    delete row.blobOmitted;
  }
  if (tableName === "whiteboards" && existing?.files && row.files) {
    const localFiles = existing.files as Record<string, { dataURL?: string }>;
    const nextFiles: Record<string, unknown> = {};
    for (const [fid, f] of Object.entries(row.files as Record<string, Record<string, unknown>>)) {
      const cached = localFiles[fid]?.dataURL;
      nextFiles[fid] = cached ? { ...f, dataURL: cached } : f;
    }
    row.files = nextFiles;
  }
  if (tableName === "whiteboards" && existing?.appState !== undefined) {
    row.appState = existing.appState;
  }
  if (tableName === "pageContents") row._syncedContentJson = row.contentJson;
  if (!row.id && typeof pk === "string" && tableName !== "pageContents") row.id = pk;
  await table.put(row);
  return { conflictsCreated: 0 };
}
