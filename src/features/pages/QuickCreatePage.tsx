import { Add01Icon, Menu01Icon, SidebarLeftIcon, Upload01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import type { ReactNode } from "react";
import { PageContainer } from "@/components/PageHeader";
import { useShell } from "@/components/shell/AppShell";
import { Button } from "@/components/ui/button";
import { useCreateTypes, useHostedMemberFileRestrictions } from "@/data/fileCapabilities";
import { itemActions } from "@/features/actions/useItemActions";
import { openUploadPicker } from "@/features/upload";
import { FILE_KIND_LABELS } from "@/lib/fileKinds";
import "./home.css";

/** Home and Recents create loose files, with Upload beside the page title. */
export function QuickCreatePage({
  title,
  subtitle,
  fixed,
  children,
}: {
  title: string;
  subtitle: string;
  fixed?: boolean;
  children: ReactNode;
}) {
  const { sidebarOpen, isMobile, toggleSidebar } = useShell();
  const createTypes = useCreateTypes();
  const restricted = useHostedMemberFileRestrictions();
  return (
    <PageContainer fixed={fixed} className="@container max-w-[1112px] md:pt-12">
      <header className="mb-7 flex shrink-0 items-center gap-3">
        {!sidebarOpen && (
          <Button variant="ghost" size="icon" aria-label="Open sidebar" onClick={toggleSidebar}>
            <HugeiconsIcon
              icon={isMobile ? Menu01Icon : SidebarLeftIcon}
              strokeWidth={1.8}
              className="size-5"
            />
          </Button>
        )}
        <div className="min-w-0 flex-1">
          <h1 className="text-[clamp(1.35rem,4cqw,2rem)] leading-tight font-semibold tracking-[-0.045em] [overflow-wrap:anywhere]">
            {title}
          </h1>
          <p className="mt-1.5 text-sm text-muted-foreground">{subtitle}</p>
        </div>
        <Button
          onClick={() => openUploadPicker({ folderId: null })}
          className="h-9 gap-2 rounded-[10px] px-3.5 text-sm max-[450px]:w-9 max-[450px]:px-0"
          aria-label={restricted ? "Import files" : "Upload files"}
        >
          <HugeiconsIcon icon={Upload01Icon} strokeWidth={1.9} className="size-4" />
          <span className="max-[450px]:sr-only">{restricted ? "Import" : "Upload"}</span>
        </Button>
      </header>
      <section
        aria-label="Create new"
        className="grid shrink-0 grid-cols-2 gap-3 @[710px]:grid-cols-4 @[840px]:gap-4"
      >
        {createTypes.map(({ kind, hint }) => (
          <button
            type="button"
            className="file-art create-tile outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            data-type={kind}
            key={kind}
            onClick={() => void itemActions.newFile(null, kind)}
            title={hint}
          >
            <HugeiconsIcon icon={Add01Icon} className="size-[18px]" strokeWidth={2} />
            {FILE_KIND_LABELS[kind]}
          </button>
        ))}
      </section>
      {children}
    </PageContainer>
  );
}
