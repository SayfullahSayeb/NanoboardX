/**
 * Lightweight TipTap JSONContent normalization and meaningful-equality helpers.
 * Kept tiny and dependency-free because `middleware.ts` is in the initial bundle.
 */

const NON_TEXT_BLOCK_TYPES = new Set([
  "image",
  "pageImage",
  "table",
  "codeBlock",
  "horizontalRule",
  "callout",
  "taskList",
  "bulletList",
  "orderedList",
  "blockquote",
  "emoji",
]);

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isEmptyParagraph(node: unknown): boolean {
  if (!isPlainObj(node) || node.type !== "paragraph") return false;
  const content = node.content;
  if (!Array.isArray(content) || content.length === 0) return true;
  return content.every(
    (c) =>
      isPlainObj(c) &&
      c.type === "text" &&
      typeof c.text === "string" &&
      c.text.trim() === "",
  );
}

function normalizeNode(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(normalizeNode);
  }
  if (!isPlainObj(node)) return node;

  const out: Record<string, unknown> = {};
  const keys = Object.keys(node).sort();
  for (const key of keys) {
    const val = node[key];
    if (val === undefined) continue;
    if (key === "attrs" && isPlainObj(val)) {
      const cleanAttrs: Record<string, unknown> = {};
      for (const ak of Object.keys(val).sort()) {
        if (ak === "id") continue; // Strip TipTap UniqueID ephemeral block ids
        const av = val[ak];
        if (av === undefined || av === null) continue;
        cleanAttrs[ak] = normalizeNode(av);
      }
      if (Object.keys(cleanAttrs).length > 0) {
        out.attrs = cleanAttrs;
      }
      continue;
    }
    if (key === "content" && Array.isArray(val)) {
      const normalizedChildren = val.map(normalizeNode);
      if (normalizedChildren.length > 0) {
        out.content = normalizedChildren;
      }
      continue;
    }
    out[key] = normalizeNode(val);
  }
  return out;
}

export function normalizePageContentJson(doc: unknown): unknown {
  const normalized = normalizeNode(doc);
  if (
    isPlainObj(normalized) &&
    normalized.type === "doc" &&
    Array.isArray(normalized.content)
  ) {
    const blocks = [...normalized.content];
    while (blocks.length > 0 && isEmptyParagraph(blocks[blocks.length - 1])) {
      blocks.pop();
    }
    return blocks.length > 0 ? { ...normalized, content: blocks } : { type: "doc" };
  }
  return normalized;
}

function hasMeaningfulNode(node: unknown): boolean {
  if (!isPlainObj(node)) return false;
  const type = typeof node.type === "string" ? node.type : "";
  if (type === "text") {
    return typeof node.text === "string" && node.text.trim().length > 0;
  }
  if (NON_TEXT_BLOCK_TYPES.has(type)) {
    return true;
  }
  if (Array.isArray(node.content)) {
    return node.content.some(hasMeaningfulNode);
  }
  return false;
}

export function isEmptyPageContent(doc: unknown): boolean {
  if (!doc) return true;
  return !hasMeaningfulNode(doc);
}

export function isPageContentMeaningfullyEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (isEmptyPageContent(a) && isEmptyPageContent(b)) return true;
  try {
    return (
      JSON.stringify(normalizePageContentJson(a)) ===
      JSON.stringify(normalizePageContentJson(b))
    );
  } catch {
    return false;
  }
}
