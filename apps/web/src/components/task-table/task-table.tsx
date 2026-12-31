import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  CalendarDays,
  FileText,
  Plus,
  Search,
  Tag,
  Type,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import TaskColumnPopover from "@/components/task/task-column-popover";
import TaskDueDatePopover from "@/components/task/task-due-date-popover";
import TaskLabelsPopover from "@/components/task/task-labels-popover";
import TaskPriorityPopover from "@/components/task/task-priority-popover";
import TaskStartDatePopover from "@/components/task/task-start-date-popover";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { Column, Label, Task, TaskPriority } from "@/lib/db/schema";
import { getDueDateStatus, parseLocalDate } from "@/lib/due-date-status";
import { formatMediumDate, getActiveLocale } from "@/lib/format";
import { resolveLabelColor } from "@/lib/label-color";
import { taskKey } from "@/lib/task-key";
import { cn } from "@/lib/utils";
import { useMask, usePrivacyHidden } from "@/store/privacy";

type SortKey = "name" | "status" | "priority" | "due" | "start";

type SortState = {
  key: SortKey;
  direction: "asc" | "desc";
} | null;

type TaskTableProps = {
  projectSlug: string;
  tasks: Task[];
  columns: Column[];
  labelsByTask: Map<string, Label[]>;
  onOpenTask: (taskId: string) => void;
  onCreateTask: () => void;
  canCreateTask: boolean;
};

const PRIORITY_RANK: Record<TaskPriority, number> = {
  "no-priority": 0,
  low: 1,
  medium: 2,
  high: 3,
  urgent: 4,
};

function statusPillStyles(column: Column | undefined) {
  const slug = column?.slug ?? "";
  if (column?.isFinal || slug === "done") {
    return {
      pill: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300",
      dot: "bg-emerald-500",
    };
  }
  if (slug === "in-progress") {
    return {
      pill: "bg-blue-100 text-blue-800 dark:bg-blue-950/60 dark:text-blue-300",
      dot: "bg-blue-500",
    };
  }
  if (slug === "in-review") {
    return {
      pill: "bg-violet-100 text-violet-800 dark:bg-violet-950/60 dark:text-violet-300",
      dot: "bg-violet-500",
    };
  }
  return {
    pill: "bg-muted text-muted-foreground",
    dot: "bg-muted-foreground/60",
  };
}

function priorityPillStyles(priority: TaskPriority) {
  switch (priority) {
    case "urgent":
      return "bg-red-200 text-red-900 dark:bg-red-950/70 dark:text-red-200";
    case "high":
      return "bg-red-100 text-red-700 dark:bg-red-950/60 dark:text-red-300";
    case "medium":
      return "bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300";
    case "low":
      return "bg-muted text-muted-foreground";
    default:
      return "bg-muted/70 text-muted-foreground";
  }
}

function compareNullable(
  left: string | undefined,
  right: string | undefined,
  direction: 1 | -1,
): number {
  if (left === undefined && right === undefined) return 0;
  if (left === undefined) return 1;
  if (right === undefined) return -1;
  return left.localeCompare(right) * direction;
}

function SortHeader({
  label,
  icon,
  sortKey,
  sort,
  ariaLabel,
  onSort,
}: {
  label: string;
  icon: React.ReactNode;
  sortKey: SortKey;
  sort: SortState;
  ariaLabel: string;
  onSort: (key: SortKey) => void;
}) {
  const active = sort?.key === sortKey;
  return (
    <button
      type="button"
      aria-label={ariaLabel}
      onClick={() => onSort(sortKey)}
      className="group flex w-full items-center gap-1.5 rounded-xs text-left text-xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="shrink-0 text-muted-foreground/70">{icon}</span>
      <span className="truncate">{label}</span>
      <span
        className={cn(
          "ml-auto shrink-0 transition-opacity",
          active ? "opacity-100" : "opacity-0 group-hover:opacity-60",
        )}
        aria-hidden="true"
      >
        {active ? (
          sort.direction === "asc" ? (
            <ArrowUp className="size-3.5" />
          ) : (
            <ArrowDown className="size-3.5" />
          )
        ) : (
          <ArrowUpDown className="size-3.5" />
        )}
      </span>
    </button>
  );
}

export function TaskTable({
  projectSlug,
  tasks,
  columns,
  labelsByTask,
  onOpenTask,
  onCreateTask,
  canCreateTask,
}: TaskTableProps) {
  const { t } = useTranslation("table");
  const { t: tCommon } = useTranslation("common");
  const hidden = usePrivacyHidden();
  const mask = useMask();
  const [searchQuery, setSearchQuery] = useState("");
  const [sort, setSort] = useState<SortState>(null);
  const [showLabels, setShowLabels] = useState(false);
  const [showStart, setShowStart] = useState(false);

  useEffect(() => {
    if (hidden) setSearchQuery("");
  }, [hidden]);

  const priorityLabels: Record<TaskPriority, string> = {
    urgent: tCommon("priority.urgent"),
    high: tCommon("priority.high"),
    medium: tCommon("priority.medium"),
    low: tCommon("priority.low"),
    "no-priority": tCommon("priority.noPriority"),
  };

  const columnById = useMemo(
    () => new Map(columns.map((column) => [column.id, column])),
    [columns],
  );

  const visibleTasks = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    const filtered =
      query.length === 0
        ? tasks
        : tasks.filter((task) => {
            const key = taskKey(projectSlug, task.number).toLowerCase();
            const labelNames = (labelsByTask.get(task.id) ?? [])
              .map((label) => label.name.toLowerCase())
              .join(" ");
            return (
              task.title.toLowerCase().includes(query) ||
              key.includes(query) ||
              labelNames.includes(query)
            );
          });
    if (sort === null) {
      return [...filtered].sort((left, right) => left.number - right.number);
    }
    const direction = sort.direction === "asc" ? 1 : -1;
    return [...filtered].sort((left, right) => {
      let compared = 0;
      switch (sort.key) {
        case "name":
          compared =
            left.title.localeCompare(right.title, getActiveLocale(), {
              sensitivity: "base",
              numeric: true,
            }) * direction;
          break;
        case "status": {
          const leftColumn = columnById.get(left.columnId);
          const rightColumn = columnById.get(right.columnId);
          compared =
            ((leftColumn?.position ?? 0) - (rightColumn?.position ?? 0)) *
            direction;
          break;
        }
        case "priority":
          compared =
            (PRIORITY_RANK[left.priority] - PRIORITY_RANK[right.priority]) *
            direction;
          break;
        case "due":
          compared = compareNullable(left.dueDate, right.dueDate, direction);
          break;
        case "start":
          compared = compareNullable(left.startDate, right.startDate, direction);
          break;
      }
      return compared === 0 ? left.number - right.number : compared;
    });
  }, [columns, columnById, labelsByTask, projectSlug, searchQuery, sort, tasks]);

  function toggleSort(key: SortKey) {
    setSort((current) =>
      current?.key === key
        ? {
            key,
            direction: current.direction === "asc" ? "desc" : "asc",
          }
        : { key, direction: "asc" },
    );
  }

  function sortLabel(label: string) {
    return t("sortBy", { column: label });
  }

  const hasQuery = searchQuery.trim().length > 0;
  const columnCount = 5 + (showLabels ? 1 : 0) + (showStart ? 1 : 0);

  return (
    <div className="h-full overflow-y-auto bg-background">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 px-4 py-6 sm:px-6 lg:px-8">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-baseline gap-2">
            <h1 className="text-2xl font-semibold tracking-tight text-foreground">
              {t("title")}
            </h1>
            <span className="text-sm tabular-nums text-muted-foreground">
              {tasks.length}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative w-44 sm:w-56">
              <Search
                className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <input
                type="text"
                value={hidden ? mask(searchQuery) : searchQuery}
                readOnly={hidden}
                onChange={(event) => {
                  if (!hidden) setSearchQuery(event.target.value);
                }}
                placeholder={t("searchPlaceholder")}
                aria-label={t("searchAriaLabel")}
                className="h-8 w-full rounded-lg border border-input bg-background pr-7 pl-8 text-sm text-foreground outline-none placeholder:text-muted-foreground/70 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/24"
              />
              {searchQuery.length > 0 && (
                <button
                  type="button"
                  aria-label={t("clearSearch")}
                  onClick={() => setSearchQuery("")}
                  className="absolute top-1/2 right-1.5 grid size-5 -translate-y-1/2 place-items-center rounded text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  <X className="size-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
            <Button
              type="button"
              size="sm"
              onClick={onCreateTask}
              disabled={!canCreateTask}
              className="gap-1"
            >
              <Plus aria-hidden="true" />
              {t("newTask")}
            </Button>
          </div>
        </div>

        <div className="overflow-hidden rounded-lg border border-border bg-card shadow-xs">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] border-collapse text-left">
              <thead>
                <tr className="border-b border-border bg-muted/30">
                  <th
                    scope="col"
                    className="w-[38%] min-w-56 px-4 py-2.5"
                    aria-sort={
                      sort?.key === "name"
                        ? sort.direction === "asc"
                          ? "ascending"
                          : "descending"
                        : "none"
                    }
                  >
                    <SortHeader
                      label={t("nameColumn")}
                      icon={<Type className="size-3.5" aria-hidden="true" />}
                      sortKey="name"
                      sort={sort}
                      ariaLabel={sortLabel(t("nameColumn"))}
                      onSort={toggleSort}
                    />
                  </th>
                  <th
                    scope="col"
                    className="w-40 px-3 py-2.5"
                    aria-sort={
                      sort?.key === "status"
                        ? sort.direction === "asc"
                          ? "ascending"
                          : "descending"
                        : "none"
                    }
                  >
                    <SortHeader
                      label={t("statusColumn")}
                      icon={
                        <span
                          className="grid size-3.5 place-items-center"
                          aria-hidden="true"
                        >
                          <span className="size-2.5 rounded-full border border-current border-dashed" />
                        </span>
                      }
                      sortKey="status"
                      sort={sort}
                      ariaLabel={sortLabel(t("statusColumn"))}
                      onSort={toggleSort}
                    />
                  </th>
                  <th
                    scope="col"
                    className="w-32 px-3 py-2.5"
                    aria-sort={
                      sort?.key === "priority"
                        ? sort.direction === "asc"
                          ? "ascending"
                          : "descending"
                        : "none"
                    }
                  >
                    <SortHeader
                      label={t("priorityColumn")}
                      icon={
                        <span
                          className="grid size-3.5 place-items-center"
                          aria-hidden="true"
                        >
                          <Tag className="size-3.5" />
                        </span>
                      }
                      sortKey="priority"
                      sort={sort}
                      ariaLabel={sortLabel(t("priorityColumn"))}
                      onSort={toggleSort}
                    />
                  </th>
                  <th
                    scope="col"
                    className="w-40 px-3 py-2.5"
                    aria-sort={
                      sort?.key === "due"
                        ? sort.direction === "asc"
                          ? "ascending"
                          : "descending"
                        : "none"
                    }
                  >
                    <SortHeader
                      label={t("dueColumn")}
                      icon={
                        <CalendarDays className="size-3.5" aria-hidden="true" />
                      }
                      sortKey="due"
                      sort={sort}
                      ariaLabel={sortLabel(t("dueColumn"))}
                      onSort={toggleSort}
                    />
                  </th>
                  {showLabels && (
                    <th scope="col" className="w-48 px-3 py-2.5">
                      <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                        <Tag className="size-3.5" aria-hidden="true" />
                        {t("labelsColumn")}
                      </span>
                    </th>
                  )}
                  {showStart && (
                    <th
                      scope="col"
                      className="w-40 px-3 py-2.5"
                      aria-sort={
                        sort?.key === "start"
                          ? sort.direction === "asc"
                            ? "ascending"
                            : "descending"
                          : "none"
                      }
                    >
                      <SortHeader
                        label={t("startColumn")}
                        icon={
                          <CalendarDays
                            className="size-3.5"
                            aria-hidden="true"
                          />
                        }
                        sortKey="start"
                        sort={sort}
                        ariaLabel={sortLabel(t("startColumn"))}
                        onSort={toggleSort}
                      />
                    </th>
                  )}
                  <th scope="col" className="w-12 px-2 py-2.5">
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        render={
                          <button
                            type="button"
                            aria-label={t("addColumn")}
                            title={t("addColumn")}
                            className="grid size-7 place-items-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <Plus className="size-4" aria-hidden="true" />
                          </button>
                        }
                      />
                      <DropdownMenuContent
                        align="end"
                        side="bottom"
                        className="w-44"
                      >
                        <DropdownMenuCheckboxItem
                          checked={showLabels}
                          onCheckedChange={(checked) =>
                            setShowLabels(Boolean(checked))
                          }
                        >
                          {t("labelsColumn")}
                        </DropdownMenuCheckboxItem>
                        <DropdownMenuCheckboxItem
                          checked={showStart}
                          onCheckedChange={(checked) =>
                            setShowStart(Boolean(checked))
                          }
                        >
                          {t("startColumn")}
                        </DropdownMenuCheckboxItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </th>
                </tr>
              </thead>
              <tbody>
                {visibleTasks.length === 0 ? (
                  <tr className="border-b border-border/60">
                    <td
                      colSpan={columnCount}
                      className="px-4 py-10 text-center text-sm text-muted-foreground"
                    >
                      {hasQuery ? t("noMatches") : t("noTasks")}
                    </td>
                  </tr>
                ) : (
                  visibleTasks.map((task) => {
                    const column = columnById.get(task.columnId);
                    const statusStyles = statusPillStyles(column);
                    const labels = labelsByTask.get(task.id) ?? [];
                    const dueStatus =
                      task.dueDate === undefined
                        ? null
                        : getDueDateStatus(task.dueDate, column?.isFinal ?? false);
                    return (
                      <tr
                        key={task.id}
                        onClick={() => onOpenTask(task.id)}
                        className="cursor-pointer border-b border-border/60 transition-colors last:border-0 hover:bg-accent/40"
                      >
                        <td className="h-11 px-4 py-0">
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              onOpenTask(task.id);
                            }}
                            className="flex min-w-0 max-w-full items-center gap-2 rounded-xs text-left text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <FileText
                              className="size-4 shrink-0 text-muted-foreground"
                              aria-hidden="true"
                            />
                            <span className="truncate">
                              {task.title.trim()
                                ? mask(task.title)
                                : t("untitled")}
                            </span>
                          </button>
                        </td>
                        <td className="h-11 px-3 py-0">
                          <TaskColumnPopover task={task} columns={columns}>
                            <button
                              type="button"
                              onClick={(event) => event.stopPropagation()}
                              className={cn(
                                "inline-flex h-6 max-w-full items-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors hover:brightness-95 dark:hover:brightness-110",
                                statusStyles.pill,
                              )}
                            >
                              <span
                                className={cn(
                                  "size-1.5 shrink-0 rounded-full",
                                  statusStyles.dot,
                                )}
                                aria-hidden="true"
                              />
                              <span className="truncate">
                                {mask(column?.name ?? String(task.status))}
                              </span>
                            </button>
                          </TaskColumnPopover>
                        </td>
                        <td className="h-11 px-3 py-0">
                          <TaskPriorityPopover task={task}>
                            <button
                              type="button"
                              onClick={(event) => event.stopPropagation()}
                              className={cn(
                                "inline-flex h-6 items-center rounded-md px-2 text-xs font-medium transition-colors hover:brightness-95 dark:hover:brightness-110",
                                priorityPillStyles(task.priority),
                              )}
                            >
                              {priorityLabels[task.priority]}
                            </button>
                          </TaskPriorityPopover>
                        </td>
                        <td className="h-11 px-3 py-0">
                          <TaskDueDatePopover task={task}>
                            <button
                              type="button"
                              onClick={(event) => event.stopPropagation()}
                              className={cn(
                                "-mx-1.5 flex h-7 w-[calc(100%+0.75rem)] items-center rounded-md px-1.5 text-left text-sm transition-colors hover:bg-accent/60",
                                task.dueDate === undefined
                                  ? "text-muted-foreground"
                                  : dueStatus === "overdue"
                                    ? "font-medium text-destructive"
                                    : "text-foreground",
                              )}
                            >
                              {task.dueDate === undefined
                                ? "—"
                                : formatMediumDate(parseLocalDate(task.dueDate))}
                            </button>
                          </TaskDueDatePopover>
                        </td>
                        {showLabels && (
                          <td className="h-11 px-3 py-0">
                            <TaskLabelsPopover task={task}>
                              <button
                                type="button"
                                onClick={(event) => event.stopPropagation()}
                                className="flex max-w-full items-center gap-1 overflow-hidden rounded-md text-left"
                              >
                                {labels.length === 0 ? (
                                  <span className="text-sm text-muted-foreground">
                                    —
                                  </span>
                                ) : (
                                  labels.slice(0, 2).map((label) => (
                                    <span
                                      key={label.id}
                                      className="flex max-w-32 items-center gap-1.5 rounded-md border border-border px-1.5 py-0.5 text-xs text-foreground"
                                    >
                                      <span
                                        aria-hidden="true"
                                        className="size-1.5 shrink-0 rounded-full"
                                        style={{
                                          backgroundColor: resolveLabelColor(
                                            label.color,
                                          ),
                                        }}
                                      />
                                      <span className="truncate">
                                        {mask(label.name)}
                                      </span>
                                    </span>
                                  ))
                                )}
                                {labels.length > 2 && (
                                  <span className="shrink-0 text-xs font-medium text-muted-foreground">
                                    +{labels.length - 2}
                                  </span>
                                )}
                              </button>
                            </TaskLabelsPopover>
                          </td>
                        )}
                        {showStart && (
                          <td className="h-11 px-3 py-0">
                            <TaskStartDatePopover task={task} disabled={hidden}>
                              <button
                                type="button"
                                onClick={(event) => event.stopPropagation()}
                                className={cn(
                                  "-mx-1.5 flex h-7 w-[calc(100%+0.75rem)] items-center rounded-md px-1.5 text-left text-sm transition-colors hover:bg-accent/60",
                                  task.startDate === undefined
                                    ? "text-muted-foreground"
                                    : "text-foreground",
                                )}
                              >
                                {task.startDate === undefined
                                  ? "—"
                                  : formatMediumDate(
                                      parseLocalDate(task.startDate),
                                    )}
                              </button>
                            </TaskStartDatePopover>
                          </td>
                        )}
                      </tr>
                    );
                  })
                )}
              </tbody>
              <tfoot>
                <tr className="border-t border-border/60">
                  <td colSpan={columnCount} className="px-4 py-2">
                    <button
                      type="button"
                      onClick={onCreateTask}
                      disabled={!canCreateTask}
                      className="flex items-center gap-1.5 rounded-md px-1.5 py-1 text-sm text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
                    >
                      <Plus className="size-4" aria-hidden="true" />
                      {t("newTask")}
                    </button>
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}
