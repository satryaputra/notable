import type { CollectionLayout } from "@/lib/explorerPrefs";

/** Apply a Cards/List click for controlled and uncontrolled LayoutToggle. */
export function applyLayoutToggleSelection(
  next: CollectionLayout,
  opts: {
    layout?: CollectionLayout;
    onChange?: (layout: CollectionLayout) => void;
    setPrefLayout: (layout: CollectionLayout) => void;
  },
): void {
  // Uncontrolled: the preference drives `current`, so persist it even when a
  // parent also wants the change notification.
  if (opts.layout === undefined) {
    opts.setPrefLayout(next);
    opts.onChange?.(next);
    return;
  }
  // Controlled: the parent owns the displayed value. Notify when asked;
  // otherwise keep the existing preference-writer fallback.
  if (opts.onChange) opts.onChange(next);
  else opts.setPrefLayout(next);
}
