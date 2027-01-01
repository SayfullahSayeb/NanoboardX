import { describe, expect, it } from "vitest";
import type {
  ExcalidrawElement,
  ExcalidrawImageElement,
  FileId,
} from "@excalidraw/excalidraw/element/types";
import type { BinaryFileData } from "@excalidraw/excalidraw/types";
import { buildScenePayload } from "./persistence";
import { decideWhiteboardPreview } from "./preview";

function makeRect(id: string, isDeleted: boolean): ExcalidrawElement {
  return {
    id,
    type: "rectangle",
    isDeleted,
    version: 2,
    versionNonce: 123,
    updated: 1_700_000_000_000,
  } as unknown as ExcalidrawElement;
}

function makeImage(
  id: string,
  fileId: string,
  isDeleted: boolean,
): ExcalidrawImageElement {
  return {
    id,
    type: "image",
    fileId: fileId as FileId,
    isDeleted,
    version: 1,
    versionNonce: 456,
    updated: 1_700_000_000_000,
  } as unknown as ExcalidrawImageElement;
}

function makeFile(id: string): BinaryFileData {
  return {
    id: id as FileId,
    mimeType: "image/png",
    dataURL: "data:image/png;base64,AAAA" as BinaryFileData["dataURL"],
    created: 1_700_000_000_000,
  };
}

describe("whiteboard persistence tombstones", () => {
  it("retains isDeleted elements as tombstones while pruning files to live image references", () => {
    const liveRect = makeRect("rect-live", false);
    const deletedRect = makeRect("rect-deleted", true);
    const liveImg = makeImage("img-live", "file-live", false);
    const deletedImg = makeImage("img-deleted", "file-deleted", true);

    const payload = buildScenePayload({
      elements: [liveRect, deletedRect, liveImg, deletedImg],
      appState: { viewBackgroundColor: "#ffffff" },
      files: {
        ["file-live" as FileId]: makeFile("file-live"),
        ["file-deleted" as FileId]: makeFile("file-deleted"),
      },
    });

    expect(payload.elements.map((e) => e.id)).toEqual([
      "rect-live",
      "rect-deleted",
      "img-live",
      "img-deleted",
    ]);
    expect(payload.elements.find((e) => e.id === "rect-deleted")?.isDeleted).toBe(
      true,
    );
    expect(Object.keys(payload.files)).toEqual(["file-live"]);
    expect(decideWhiteboardPreview(payload)).toBe("publish");
  });

  it("removes the preview when only deleted tombstone elements remain", () => {
    const payload = buildScenePayload({
      elements: [makeRect("rect-deleted", true)],
      appState: {},
      files: {},
    });

    expect(payload.elements).toHaveLength(1);
    expect(decideWhiteboardPreview(payload)).toBe("remove");
  });
});
