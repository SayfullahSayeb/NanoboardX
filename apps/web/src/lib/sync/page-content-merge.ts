import type { JSONContent } from "@tiptap/core";
import {
  isEmptyPageContent,
  isPageContentMeaningfullyEqual,
  normalizePageContentJson,
} from "./page-content-normalize";

function blockKey(block: JSONContent): string {
  return JSON.stringify(normalizePageContentJson(block));
}

interface LcsMatch {
  baseIdx: number;
  sideIdx: number;
}

function computeLcs(baseKeys: string[], sideKeys: string[]): LcsMatch[] {
  const n = baseKeys.length;
  const m = sideKeys.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () =>
    new Array<number>(m + 1).fill(0),
  );

  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (baseKeys[i] === sideKeys[j]) {
        dp[i]![j] = dp[i + 1]![j + 1]! + 1;
      } else {
        dp[i]![j] = Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
      }
    }
  }

  const matches: LcsMatch[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (baseKeys[i] === sideKeys[j]) {
      matches.push({ baseIdx: i, sideIdx: j });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      i++;
    } else {
      j++;
    }
  }
  return matches;
}

interface EditSpan {
  baseStart: number;
  baseEnd: number;
  replacement: JSONContent[];
}

function diffBlocks(
  baseBlocks: JSONContent[],
  baseKeys: string[],
  sideBlocks: JSONContent[],
  sideKeys: string[],
): EditSpan[] {
  const matches = computeLcs(baseKeys, sideKeys);
  const spans: EditSpan[] = [];
  let bi = 0;
  let si = 0;

  for (const m of matches) {
    if (bi < m.baseIdx || si < m.sideIdx) {
      spans.push({
        baseStart: bi,
        baseEnd: m.baseIdx,
        replacement: sideBlocks.slice(si, m.sideIdx),
      });
    }
    bi = m.baseIdx + 1;
    si = m.sideIdx + 1;
  }

  if (bi < baseBlocks.length || si < sideBlocks.length) {
    spans.push({
      baseStart: bi,
      baseEnd: baseBlocks.length,
      replacement: sideBlocks.slice(si),
    });
  }

  return spans;
}

function spansOverlap(a: EditSpan, b: EditSpan): boolean {
  // Pure insertions at the exact same base offset overlap
  if (a.baseStart === a.baseEnd && b.baseStart === b.baseEnd) {
    return a.baseStart === b.baseStart;
  }
  // Insertion inside or at boundary of a modified range overlaps
  if (a.baseStart === a.baseEnd) {
    return a.baseStart >= b.baseStart && a.baseStart <= b.baseEnd;
  }
  if (b.baseStart === b.baseEnd) {
    return b.baseStart >= a.baseStart && b.baseStart <= a.baseEnd;
  }
  return a.baseStart < b.baseEnd && b.baseStart < a.baseEnd;
}

function sameBlockList(a: JSONContent[], b: JSONContent[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (blockKey(a[i]!) !== blockKey(b[i]!)) return false;
  }
  return true;
}

/**
 * Deterministic, symmetric 3-way top-level block merge for TipTap JSON documents.
 *
 * Returns a merged `JSONContent` when local and remote edits touch strictly
 * disjoint top-level blocks (or made identical changes to the same blocks).
 * Returns `null` if both sides modified or inserted at the same block/position
 * differently, signaling the caller to fall back to a Conflict Copy.
 */
export function threeWayMergePageContent(
  base: JSONContent | null | undefined,
  local: JSONContent | null | undefined,
  remote: JSONContent | null | undefined,
): JSONContent | null {
  if (!base || !local || !remote) return null;
  if (isPageContentMeaningfullyEqual(local, remote)) return local;
  // Require a strict common ancestor: if either side equals base during a
  // concurrent merge, base is not a shared ancestor -> fall back to Conflict Copy.
  if (
    isPageContentMeaningfullyEqual(local, base) ||
    isPageContentMeaningfullyEqual(remote, base)
  ) {
    return null;
  }
  if (isEmptyPageContent(local)) return remote;
  if (isEmptyPageContent(remote)) return local;

  if (base.type !== "doc" || local.type !== "doc" || remote.type !== "doc") {
    return null;
  }

  const baseBlocks = Array.isArray(base.content) ? base.content : [];
  const localBlocks = Array.isArray(local.content) ? local.content : [];
  const remoteBlocks = Array.isArray(remote.content) ? remote.content : [];

  // Guard against extreme block counts to keep merge fast
  if (
    baseBlocks.length > 500 ||
    localBlocks.length > 500 ||
    remoteBlocks.length > 500
  ) {
    return null;
  }

  const baseKeys = baseBlocks.map(blockKey);
  const localKeys = localBlocks.map(blockKey);
  const remoteKeys = remoteBlocks.map(blockKey);

  const localSpans = diffBlocks(baseBlocks, baseKeys, localBlocks, localKeys);
  const remoteSpans = diffBlocks(baseBlocks, baseKeys, remoteBlocks, remoteKeys);

  // Combine non-overlapping spans; reject any true overlapping conflict
  const combined: EditSpan[] = [];
  let li = 0;
  let ri = 0;

  while (li < localSpans.length && ri < remoteSpans.length) {
    const ls = localSpans[li]!;
    const rs = remoteSpans[ri]!;

    if (spansOverlap(ls, rs)) {
      // Identical edit on both sides -> keep once
      if (
        ls.baseStart === rs.baseStart &&
        ls.baseEnd === rs.baseEnd &&
        sameBlockList(ls.replacement, rs.replacement)
      ) {
        combined.push(ls);
        li++;
        ri++;
        continue;
      }
      // Conflicting overlapping edit -> fall back to Conflict Copy
      return null;
    }

    if (
      ls.baseStart < rs.baseStart ||
      (ls.baseStart === rs.baseStart && ls.baseEnd <= rs.baseEnd)
    ) {
      combined.push(ls);
      li++;
    } else {
      combined.push(rs);
      ri++;
    }
  }

  while (li < localSpans.length) combined.push(localSpans[li++]!);
  while (ri < remoteSpans.length) combined.push(remoteSpans[ri++]!);

  // Apply combined spans to baseBlocks
  const mergedBlocks: JSONContent[] = [];
  let cursor = 0;
  for (const span of combined) {
    while (cursor < span.baseStart) {
      mergedBlocks.push(baseBlocks[cursor++]!);
    }
    mergedBlocks.push(...span.replacement);
    cursor = span.baseEnd;
  }
  while (cursor < baseBlocks.length) {
    mergedBlocks.push(baseBlocks[cursor++]!);
  }

  return {
    type: "doc",
    content: mergedBlocks.length > 0 ? mergedBlocks : [{ type: "paragraph" }],
  };
}
