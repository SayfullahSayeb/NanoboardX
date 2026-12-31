import { resolveLabelColor } from "@/lib/label-color";
import type { Label } from "@/lib/db/schema";
import { compareStrings } from "@/lib/format";
import { useMask } from "@/store/privacy";

export function TaskLabels({ labels }: { labels: Label[] }) {
  const mask = useMask();
  if (!labels.length) return null;

  const sortedLabels = [...labels].sort((a, b) =>
    compareStrings(a.name, b.name),
  );

  return (
    <div className="flex min-w-0 flex-wrap gap-x-2.5 gap-y-1">
      {sortedLabels.map((label) => {
        const name = mask(label.name);
        return (
          <span
            key={label.id}
            data-slot="task-label"
            className="flex max-w-full min-w-0 items-center gap-1.5 font-medium text-[10px] text-foreground/85"
          >
            <span
              aria-hidden="true"
              className="inline-block size-1.5 shrink-0 rounded-full"
              style={{
                backgroundColor: resolveLabelColor(label.color),
              }}
            />
            <span className="min-w-0 truncate" title={name}>
              {name}
            </span>
          </span>
        );
      })}
    </div>
  );
}
