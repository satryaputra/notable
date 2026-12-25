import { GridViewIcon, LeftToRightListBulletIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { type CollectionLayout, useCollectionLayout } from "@/lib/explorerPrefs";
import { cn } from "@/lib/utils";
import { applyLayoutToggleSelection } from "./layoutToggleSelection";

const OPTIONS: Array<{ id: CollectionLayout; label: string; icon: typeof GridViewIcon }> = [
  { id: "cards", label: "Cards", icon: GridViewIcon },
  { id: "list", label: "List", icon: LeftToRightListBulletIcon },
];

export interface LayoutToggleProps {
  className?: string;
  /** Controlled layout; omit to use the device-local preference. */
  layout?: CollectionLayout;
  onChange?: (layout: CollectionLayout) => void;
  /** Optional accessible labels per layout (e.g. Grid instead of Cards). */
  labels?: Partial<Record<CollectionLayout, string>>;
}

/** Grid/Cards / List segmented control; defaults to the device-local preference. */
export function LayoutToggle({ className, layout, onChange, labels }: LayoutToggleProps) {
  const [prefLayout, setPrefLayout] = useCollectionLayout();
  const current = layout ?? prefLayout;
  return (
    <div
      role="radiogroup"
      aria-label="Layout"
      className={cn("inline-flex rounded-[10px] border border-border bg-card p-0.5", className)}
    >
      {OPTIONS.map((o) => {
        const label = labels?.[o.id] ?? o.label;
        return (
          // biome-ignore lint/a11y/useSemanticElements: segmented control built from buttons
          <button
            key={o.id}
            type="button"
            role="radio"
            aria-checked={current === o.id}
            aria-label={label}
            title={label}
            onClick={() => applyLayoutToggleSelection(o.id, { layout, onChange, setPrefLayout })}
            className={cn(
              "grid h-7 w-8 place-items-center rounded-lg text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40",
              current === o.id && "bg-accent text-foreground",
            )}
          >
            <HugeiconsIcon icon={o.icon} strokeWidth={1.8} className="size-4" />
          </button>
        );
      })}
    </div>
  );
}
