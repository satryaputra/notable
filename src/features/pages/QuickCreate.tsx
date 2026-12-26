// Page shortcuts and the folder-aware create dialog share the same file types.
import { Upload01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { FileKindGlyph } from "@/components/icons/file-kind-icons";
import { useCreateTypes, useHostedMemberFileRestrictions } from "@/data/fileCapabilities";
import { itemActions } from "@/features/actions/useItemActions";
import { openUploadPicker } from "@/features/upload";
import { FILE_KIND_LABELS } from "@/lib/fileKinds";
import { cn } from "@/lib/utils";

export function QuickCreate({
  folderId = null,
  onPick,
  className,
}: {
  folderId?: string | null;
  onPick?: () => void;
  className?: string;
}) {
  const createTypes = useCreateTypes();
  const restricted = useHostedMemberFileRestrictions();
  const dialogOptions = [
    ...createTypes,
    { kind: null, hint: restricted ? "Notes, boards, diagrams" : "Any file" },
  ];
  return (
    <div
      className={cn(
        "grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5 [&>:last-child:nth-child(odd)]:max-sm:col-span-2",
        className,
      )}
    >
      {dialogOptions.map(({ kind, hint }) => (
        <button
          key={kind ?? "upload"}
          type="button"
          onClick={() => {
            onPick?.();
            if (kind) void itemActions.newFile(folderId, kind);
            else openUploadPicker({ folderId });
          }}
          className="flex items-center gap-3 rounded-[14px] border border-border bg-card p-3 text-left shadow-card outline-none transition-[transform,box-shadow,border-color] hover:-translate-y-0.5 hover:border-input hover:shadow-pop focus-visible:ring-2 focus-visible:ring-ring/50 active:translate-y-0"
        >
          <span className="grid size-10 shrink-0 place-items-center overflow-hidden rounded-[11px] bg-muted text-muted-foreground ring-1 ring-border/60">
            {kind ? (
              <FileKindGlyph kind={kind} className="size-full" />
            ) : (
              <HugeiconsIcon icon={Upload01Icon} strokeWidth={1.8} className="size-[18px]" />
            )}
          </span>
          <span className="min-w-0">
            <span className="block truncate text-[14px] font-semibold text-foreground">
              {kind ? FILE_KIND_LABELS[kind] : restricted ? "Import" : "Upload"}
            </span>
            <span className="block truncate text-xs text-muted-foreground">{hint}</span>
          </span>
        </button>
      ))}
    </div>
  );
}
