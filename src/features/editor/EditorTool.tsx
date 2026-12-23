import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/react";
import type { ComponentProps } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

type EditorToolProps = ComponentProps<typeof Button> & {
  icon: IconSvgElement;
  label: string;
  iconOnly?: boolean;
};

/** Shared by view switches, independent panel toggles and one-shot actions. */
export function EditorTool({
  icon,
  label,
  iconOnly,
  className,
  children,
  ...props
}: EditorToolProps) {
  return (
    <Button
      variant="ghost"
      aria-label={label}
      title={label}
      {...props}
      className={cn(
        "relative h-8 min-w-8 gap-1.5 rounded-[8px] px-2.5 text-[13px] text-muted-foreground transition-colors sm:h-7",
        "hover:text-foreground focus-visible:z-10 focus-visible:ring-2 disabled:opacity-60",
        "aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-xs aria-expanded:bg-background aria-expanded:shadow-xs",
        iconOnly ? "px-0" : "sm:max-lg:px-0",
        className,
      )}
    >
      <HugeiconsIcon icon={icon} strokeWidth={1.8} className="size-4" />
      {!iconOnly && <span className="sm:max-lg:hidden">{label}</span>}
      {children}
    </Button>
  );
}
