import { Globe02Icon, Link04Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { ItemVisibility } from "@/lib/api/client";

export function visibilityDescription(
  access: ItemVisibility,
  grantingFolder?: string | null,
): string {
  if (access === "share") {
    return grantingFolder
      ? `Share; inherited from ${grantingFolder}, which grants link access`
      : "Share; anyone with the link can view";
  }
  if (access === "public" && grantingFolder) {
    return `Public; inherited from ${grantingFolder}, which grants public access`;
  }
  return "Public; anyone can view";
}

export function VisibilityBadge({
  access,
  grantingFolder,
  tabbable = true,
}: {
  access: ItemVisibility;
  grantingFolder?: string | null;
  tabbable?: boolean;
}) {
  if (access === "private") return null;

  const description = visibilityDescription(access, grantingFolder);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            role="img"
            tabIndex={tabbable ? 0 : -1}
            aria-label={description}
            title={description}
            data-visibility-badge={access}
            className="inline-flex shrink-0 text-muted-foreground"
          />
        }
      >
        <HugeiconsIcon
          icon={access === "share" ? Link04Icon : Globe02Icon}
          strokeWidth={1.8}
          className="size-3.5"
        />
      </TooltipTrigger>
      <TooltipContent>{description}</TooltipContent>
    </Tooltip>
  );
}
