import { useLiveQuery } from "dexie-react-hooks";
import { db } from "@/lib/db/db";
import { getWhiteboard } from "@/lib/db/whiteboards";
import { maskText } from "@/lib/privacy-mode";

function extractSceneText(elements: readonly unknown[] | undefined): string[] {
  if (!elements) return [];
  const lines: string[] = [];
  for (const raw of elements) {
    if (typeof raw !== "object" || raw === null) continue;
    const element = raw as Record<string, unknown>;
    if (element.type === "text" && typeof element.text === "string") {
      const text = element.text.trim();
      if (text) lines.push(text);
    }
    if (
      (element.type === "frame" || element.type === "magicframe") &&
      typeof element.name === "string"
    ) {
      const name = element.name.trim();
      if (name) lines.push(name);
    }
  }
  return lines;
}

/**
 * Privacy-mode stand-in for the whiteboard canvas. The Excalidraw scene is
 * never mounted (so no shapes, images, or hand-drawn text can leak); only the
 * text written on the board is shown masked, matching the rest of the app.
 */
export function WhiteboardMaskedView({ projectId }: { projectId: string }) {
  const whiteboard = useLiveQuery(
    () => getWhiteboard(db, projectId),
    [projectId],
  );
  const lines = extractSceneText(whiteboard?.elements);

  return (
    <div
      className="flex h-full w-full items-start overflow-auto bg-background p-8"
      aria-label="Whiteboard content hidden"
    >
      {lines.length > 0 ? (
        <div className="max-w-2xl text-sm leading-7 whitespace-pre-wrap text-foreground">
          {lines.map((line, index) => (
            <div key={`${index}-${line.length}`}>{maskText(line)}</div>
          ))}
        </div>
      ) : (
        <div className="h-full w-full" aria-hidden="true" />
      )}
    </div>
  );
}
