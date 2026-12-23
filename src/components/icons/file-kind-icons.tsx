import { File01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import type { FileKind } from "@/lib/api/client";
import { FILE_KIND_LABELS } from "@/lib/fileKinds";
import { cn } from "@/lib/utils";
import "./file-kind-icons.css";

/** A close crop of the same illustration used on Home and Recents. */
export function FileKindGlyph({
  kind,
  className,
  labelled = false,
}: {
  kind: FileKind;
  className?: string;
  labelled?: boolean;
}) {
  if (kind === "file" || !Object.hasOwn(FILE_KIND_LABELS, kind)) {
    return (
      <HugeiconsIcon
        icon={File01Icon}
        strokeWidth={1.8}
        className={cn("size-4 text-muted-foreground", className)}
      />
    );
  }
  const label = labelled ? FILE_KIND_LABELS[kind] : undefined;
  return (
    <span
      role="img"
      aria-hidden={!labelled}
      aria-label={label}
      title={label}
      data-type={kind}
      className={cn(
        "file-art file-glyph relative inline-block size-5 shrink-0 overflow-hidden rounded-[24%]",
        className,
      )}
    />
  );
}
