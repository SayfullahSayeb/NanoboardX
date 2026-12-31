import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useLiveQuery } from "dexie-react-hooks";
import { useEffect, useState } from "react";
import { ProjectLayout } from "@/components/common/project-layout";
import { TaskTable } from "@/components/task-table/task-table";
import CreateTaskDialog from "@/components/task/create-task-dialog";
import TaskDrawer from "@/components/task/task-drawer";
import { db } from "@/lib/db/db";
import { getProjectTaskLabels } from "@/lib/db/labels";
import { getProject } from "@/lib/db/projects";
import { getProjectColumns, getProjectTasks } from "@/lib/db/tasks";
import { projectRouteHead } from "@/lib/seo";
import { usePrivacyHidden } from "@/store/privacy";

export const Route = createFileRoute("/_app/project/$projectId/table")({
  component: RouteComponent,
  loader: ({ params }) =>
    getProject(db, params.projectId).catch(() => undefined),
  head: projectRouteHead("table"),
  validateSearch: (search: Record<string, unknown>): { task?: string } => ({
    task: typeof search.task === "string" ? search.task : undefined,
  }),
});

const skeletonRowKeys = [
  "skeleton-row-0",
  "skeleton-row-1",
  "skeleton-row-2",
  "skeleton-row-3",
  "skeleton-row-4",
];

function TableSkeleton() {
  return (
    <div
      className="h-full overflow-y-auto bg-background"
      aria-hidden="true"
    >
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 px-4 py-6 sm:px-6 lg:px-8">
        <div className="flex items-center justify-between gap-3">
          <div className="h-8 w-32 animate-pulse rounded bg-muted" />
          <div className="flex items-center gap-2">
            <div className="h-8 w-44 animate-pulse rounded-lg bg-muted sm:w-56" />
            <div className="h-7 w-24 animate-pulse rounded-lg bg-muted" />
          </div>
        </div>
        <div className="overflow-hidden rounded-lg border border-border bg-card">
          <div className="h-10 border-b border-border bg-muted/30" />
          {skeletonRowKeys.map((key) => (
            <div
              key={key}
              className="flex h-11 items-center gap-4 border-b border-border/60 px-4 last:border-0"
            >
              <div className="h-4 w-1/3 animate-pulse rounded bg-muted" />
              <div className="h-5 w-24 animate-pulse rounded-md bg-muted" />
              <div className="h-5 w-16 animate-pulse rounded-md bg-muted" />
              <div className="h-4 w-24 animate-pulse rounded bg-muted" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function RouteComponent() {
  const { projectId } = Route.useParams();
  const { task: selectedTaskId } = Route.useSearch();
  const navigate = useNavigate();
  const hidden = usePrivacyHidden();
  const project = useLiveQuery(() => getProject(db, projectId), [projectId]);
  const columns = useLiveQuery(
    () => getProjectColumns(db, projectId),
    [projectId],
  );
  const tasks = useLiveQuery(() => getProjectTasks(db, projectId), [projectId]);
  const labelsByTask = useLiveQuery(
    () => getProjectTaskLabels(db, projectId),
    [projectId],
  );
  const [createOpen, setCreateOpen] = useState(false);

  useEffect(() => {
    if (hidden) setCreateOpen(false);
  }, [hidden]);

  function openTask(taskId: string) {
    void navigate({
      to: "/project/$projectId/table",
      params: { projectId },
      search: { task: taskId },
    });
  }

  function closeTask() {
    void navigate({
      to: "/project/$projectId/table",
      params: { projectId },
      search: {},
    });
  }

  if (
    tasks === undefined ||
    project === undefined ||
    columns === undefined ||
    labelsByTask === undefined
  ) {
    return (
      <ProjectLayout projectId={projectId} activeView="table">
        <TableSkeleton />
        <TaskDrawer
          projectId={projectId}
          taskId={selectedTaskId}
          onClose={closeTask}
          onSelectTask={openTask}
        />
      </ProjectLayout>
    );
  }

  const createColumn = columns[0];
  const canCreateTask = createColumn !== undefined;

  return (
    <ProjectLayout projectId={projectId} activeView="table">
      <TaskTable
        projectSlug={project.slug}
        tasks={tasks}
        columns={columns}
        labelsByTask={labelsByTask}
        onOpenTask={openTask}
        onCreateTask={() => setCreateOpen(true)}
        canCreateTask={canCreateTask}
      />
      {createOpen && createColumn && (
        <CreateTaskDialog
          key="new-task"
          projectId={projectId}
          column={createColumn}
          open
          onClose={() => setCreateOpen(false)}
        />
      )}
      <TaskDrawer
        projectId={projectId}
        taskId={selectedTaskId}
        onClose={closeTask}
        onSelectTask={openTask}
      />
    </ProjectLayout>
  );
}
