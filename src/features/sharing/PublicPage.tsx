import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { publications } from "@/lib/api/client";
import { relTime } from "@/lib/format";

export function PublicTab() {
  const queryClient = useQueryClient();
  const list = useQuery({
    queryKey: ["publications"],
    queryFn: () => publications.list(),
  });
  const layout = useMutation({
    mutationFn: publications.updateLayout,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["publications"] }),
  });

  if (list.isPending) {
    return <p className="px-1 py-6 text-sm text-muted-foreground">Loading public items…</p>;
  }
  if (list.isError) {
    return <p className="px-1 py-6 text-sm text-muted-foreground">Could not load public items.</p>;
  }
  const items = list.data ?? [];
  const saveLayout = (
    ordered: typeof items,
    pinChange?: { type: "file" | "folder"; id: string; pinned: boolean },
  ) => {
    layout.mutate(
      ordered.map((item, position) => ({
        type: item.type,
        id: item.id,
        pinned:
          pinChange?.type === item.type && pinChange.id === item.id
            ? pinChange.pinned
            : item.pinned,
        position,
      })),
    );
  };
  const move = (index: number, offset: -1 | 1) => {
    const neighborIndex = index + offset;
    const current = items[index];
    const neighbor = items[neighborIndex];
    if (!current || !neighbor || current.pinned !== neighbor.pinned) return;
    const ordered = [...items];
    ordered[index] = neighbor;
    ordered[neighborIndex] = current;
    saveLayout(ordered);
  };
  if (items.length === 0) {
    return <p className="px-1 py-6 text-sm text-muted-foreground">No public items yet.</p>;
  }
  return (
    <>
      {layout.isError ? (
        <p role="alert" className="px-1 py-2 text-sm text-destructive">
          Could not save the public profile layout.
        </p>
      ) : null}
      <ul className="divide-y divide-border">
        {items.map((item, index) => (
          <li
            key={`${item.type}:${item.id}`}
            className="flex flex-wrap items-center justify-between gap-3 py-3"
          >
            <div className="min-w-0">
              <Link
                to={item.kind === "folder" ? `/folders/${item.id}` : `/f/${item.id}`}
                className="truncate font-medium hover:underline"
              >
                {item.name}
              </Link>
              <p className="text-xs text-muted-foreground">{relTime(item.updatedAt)}</p>
            </div>
            <div className="flex flex-wrap items-center justify-end gap-1">
              <button
                type="button"
                aria-label={`Move ${item.name} up`}
                disabled={
                  layout.isPending ||
                  index === 0 ||
                  items[index - 1]?.pinned !== item.pinned
                }
                onClick={() => move(index, -1)}
                className="rounded px-2 py-1 text-xs text-muted-foreground hover:bg-accent disabled:opacity-40"
              >
                Move up
              </button>
              <button
                type="button"
                aria-label={`Move ${item.name} down`}
                disabled={
                  layout.isPending ||
                  index === items.length - 1 ||
                  items[index + 1]?.pinned !== item.pinned
                }
                onClick={() => move(index, 1)}
                className="rounded px-2 py-1 text-xs text-muted-foreground hover:bg-accent disabled:opacity-40"
              >
                Move down
              </button>
              <button
                type="button"
                aria-label={
                  item.pinned
                    ? `Unpin ${item.name} from profile`
                    : `Pin ${item.name} on profile`
                }
                disabled={layout.isPending}
                onClick={() =>
                  saveLayout(items, {
                    type: item.type,
                    id: item.id,
                    pinned: !item.pinned,
                  })
                }
                className="rounded px-2 py-1 text-xs text-muted-foreground hover:bg-accent disabled:opacity-40"
              >
                {item.pinned ? "Unpin" : "Pin"}
              </button>
              {item.canonicalPath ? (
                <Link
                  to={item.canonicalPath}
                  className="text-sm text-primary underline-offset-4 hover:underline"
                >
                  View public page
                </Link>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}
