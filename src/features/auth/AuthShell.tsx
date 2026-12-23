import type { ReactNode } from "react";
import { NotableLogo } from "@/components/NotableLogo";
import { Surface } from "@/components/Surface";

interface AuthShellProps {
  title?: ReactNode;
  description?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
  className?: string;
}

export function AuthShell({ title, description, footer, children, className }: AuthShellProps) {
  return (
    <Surface variant="page" className="grid md:grid-cols-2 md:p-4">
      <div className="flex flex-col items-center px-6 py-7 md:px-8 md:py-5">
        <NotableLogo className="self-start" />
        <main className="my-auto w-full max-w-[352px] py-12">
          {(title || description) && (
            <header className="mb-8">
              {title && (
                <h1 className="text-[32px] leading-tight font-semibold tracking-[-0.045em]">
                  {title}
                </h1>
              )}
              {description && (
                <p className="mt-2 text-[15px] text-muted-foreground">{description}</p>
              )}
            </header>
          )}
          <div className={className}>{children}</div>
          {footer && (
            <div className="mt-6 text-center text-[13px] leading-5 text-muted-foreground">
              {footer}
            </div>
          )}
        </main>
        <div className="h-7" aria-hidden />
      </div>
      <div className="relative hidden overflow-hidden rounded-[22px] bg-[#eddafb] [container-type:size] md:block dark:brightness-[.82]">
        <img
          src="/sign-in.webp"
          alt=""
          className="absolute top-1/2 left-1/2 size-[min(124cqmin,100cqmax)] max-w-none -translate-1/2 [mask-image:radial-gradient(closest-side,black_80%,transparent)]"
        />
      </div>
    </Surface>
  );
}
