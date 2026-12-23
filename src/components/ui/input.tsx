import * as React from "react"
import { Input as InputPrimitive } from "@base-ui/react/input"

import { cn } from "@/lib/utils"

function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <InputPrimitive
      type={type}
      data-slot="input"
      className={cn(
        "h-9 w-full min-w-0 rounded-lg border border-input bg-background px-[calc(--spacing(3)-1px)] py-1 font-sans text-base text-foreground shadow-xs/5 transition-shadow outline-none placeholder:text-muted-foreground/72 sm:text-sm dark:bg-input/32 autofill:[-webkit-text-fill-color:var(--foreground)]",
        "file:inline-flex file:h-7 file:border-0 file:bg-transparent file:text-xs file:font-medium file:text-foreground",
        "hover:border-foreground/30",
        "focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/24",
        "disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50",
        "aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20",
        className
      )}
      {...props}
    />
  )
}

export { Input }
