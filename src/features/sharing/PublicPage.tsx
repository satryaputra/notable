import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { publications } from "@/lib/api/client";
import { relTime } from "@/lib/format";

export function PublicTab() {
  const list = useQuery({
    queryKey: ["publications"],
    queryFn: () => publications.list(),
  });

  if (list.isPending) {
    return <p className="px-1 py-6 text-sm text-muted-foreground">Loading public files…</p>;
  }
  if (list.isError) {
    return <p className="px-1 py-6 text-sm text-muted-foreground">Could not load public files.</p>;
  }
  const items = list.data ?? [];
  if (items.length === 0) {
    return <p className="px-1 py-6 text-sm text-muted-foreground">No public files yet.</p>;
  }
  return (
    <ul className="divide-y divide-border">
      {items.map((item) => (
        <li key={item.id} className="flex items-center justify-between gap-3 py-3">
          <div className="min-w-0">
            <Link
              to={item.kind === "folder" ? `/folders/${item.id}` : `/f/${item.id}`}
              className="truncate font-medium hover:underline"
            >
              {item.name}
            </Link>
            <p className="text-xs text-muted-foreground">{relTime(item.updatedAt)}</p>
          </div>
          {item.canonicalPath ? (
            <Link
              to={item.canonicalPath}
              className="shrink-0 text-sm text-primary underline-offset-4 hover:underline"
            >
              View public page
            </Link>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
