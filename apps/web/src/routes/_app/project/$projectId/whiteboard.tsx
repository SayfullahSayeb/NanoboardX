import { ProjectLayout } from "@/components/common/project-layout";
import { WhiteboardMaskedView } from "@/components/whiteboard/whiteboard-masked-view";
import { WhiteboardSkeleton } from "@/components/whiteboard/skeleton";
import { lazy, Suspense } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { db } from "@/lib/db/db";
import { getProject } from "@/lib/db/projects";
import { projectRouteHead } from "@/lib/seo";
import { usePrivacyHidden } from "@/store/privacy";

// The Excalidraw editor is heavy; lazy-loading keeps it out of every other
// route's bundle. All its runtime imports live inside the chunk.
const WhiteboardCanvas = lazy(
  () => import("@/components/whiteboard/whiteboard-canvas"),
);

export const Route = createFileRoute("/_app/project/$projectId/whiteboard")({
  component: RouteComponent,
  loader: ({ params }) =>
    getProject(db, params.projectId).catch(() => undefined),
  head: projectRouteHead("whiteboard"),
});

function RouteComponent() {
  const { projectId } = Route.useParams();
  const hidden = usePrivacyHidden();
  return (
    <ProjectLayout projectId={projectId} activeView="whiteboard">
      {hidden ? (
        <WhiteboardMaskedView projectId={projectId} />
      ) : (
        <Suspense fallback={<WhiteboardSkeleton />}>
          {/* Remount per project: TanStack Router reuses the component across
              param changes, and a stale scene must never render — let alone
              autosave — under the next project's id. */}
          <WhiteboardCanvas key={projectId} projectId={projectId} />
        </Suspense>
      )}
    </ProjectLayout>
  );
}
