import { cn } from "@/lib/utils";

export function NotableMark({ className, animate }: { className?: string; animate?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn("notable-mark", animate && "motion-safe:animate-pulse", className)}
    />
  );
}

export function NotableLogo({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-2.5 text-[20px] leading-none font-semibold tracking-[-0.055em]",
        className,
      )}
    >
      <NotableMark className="size-7" />
      Notable
    </span>
  );
}

export function NotableSplash() {
  return (
    <div role="status" className="grid min-h-dvh place-items-center bg-background">
      <NotableMark animate className="size-16" />
      <span className="sr-only">Loading Notable…</span>
    </div>
  );
}
