import {
  Add01Icon,
  Clock01Icon,
  Delete02Icon,
  Folder01Icon,
  Home01Icon,
  KeyboardIcon,
  PinIcon,
  Search01Icon,
  Settings02Icon,
  Share08Icon,
  SidebarLeftIcon,
  StarIcon,
  Upload01Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/react";
import { useMemo, useState } from "react";
import { Link, matchPath, useLocation } from "react-router-dom";
import { NotableLogo } from "@/components/NotableLogo";
import { ProjectIcon } from "@/components/project/ProjectIcon";
import { Button } from "@/components/ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useWorkspaceHomePath } from "@/data/config";
import { useFolders } from "@/data/folders";
import { ProjectMenuItems } from "@/features/projects/ProjectMenuItems";
import { openProjectDialog } from "@/features/projects/projectDialogStore";
import { toggleUploadTray, useUploadSummary } from "@/features/upload";
import type { FolderMeta, User } from "@/lib/api/client";
import { formatKeys } from "@/lib/commands/keymap";
import { getEffectiveKeys, useRegistryVersion } from "@/lib/commands/registry";
import { cn } from "@/lib/utils";
import { CommandKeys } from "./Kbd";
import { SidebarUserMenu } from "./SidebarUserMenu";
import { openPalette, openShortcutSheet, toggleSidebar } from "./shellStore";

const PROJECT_LIMIT = 12;

const DROP_CLASSES = cn(
  "data-[file-drop-over=true]:bg-accent-soft data-[file-drop-over=true]:outline-dashed data-[file-drop-over=true]:outline-[1.5px] data-[file-drop-over=true]:outline-primary",
  "data-[drop-over=true]:bg-accent-soft data-[drop-over=true]:outline-dashed data-[drop-over=true]:outline-[1.5px] data-[drop-over=true]:outline-primary",
  "data-[drop-invalid=true]:opacity-50",
);

export function AppSidebar({ user, onNavigate }: { user: User; onNavigate?: () => void }) {
  useRegistryVersion();
  const { pathname } = useLocation();
  const homePath = useWorkspaceHomePath();
  const folders = useFolders();
  const uploads = useUploadSummary();

  const projects = useMemo(
    () =>
      (folders.data ?? [])
        .filter((f) => f.parentId === null)
        .sort(
          (a, b) =>
            Number(b.pinnedAt !== null) - Number(a.pinnedAt !== null) ||
            a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
        ),
    [folders.data],
  );
  const [showAll, setShowAll] = useState(false);
  const activeProjectId = useActiveProjectId(pathname, folders.data);
  const visibleProjects = useMemo(() => {
    if (showAll || projects.length <= PROJECT_LIMIT) return projects;
    const head = projects.slice(0, PROJECT_LIMIT);
    const active = projects.find((p) => p.id === activeProjectId);
    return active && !head.includes(active) ? [...head.slice(0, -1), active] : head;
  }, [projects, showAll, activeProjectId]);

  return (
    <nav
      aria-label="Sidebar"
      className="flex h-full min-h-0 flex-col overflow-y-auto px-3 pt-5 pb-3"
    >
      <div className="mb-6 flex shrink-0 items-center justify-between pl-2">
        <Link
          to={homePath}
          aria-label="Notable home"
          onClick={onNavigate}
          className="flex items-center rounded text-foreground outline-none transition-opacity hover:opacity-75 focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <NotableLogo />
        </Link>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Collapse sidebar"
                onClick={toggleSidebar}
                className="hidden text-muted-foreground md:inline-flex"
              />
            }
          >
            <HugeiconsIcon icon={SidebarLeftIcon} strokeWidth={1.8} className="size-[18px]" />
          </TooltipTrigger>
          <TooltipContent>
            Collapse sidebar ({formatKeys(getEffectiveKeys("view.sidebar"))})
          </TooltipContent>
        </Tooltip>
      </div>

      <button
        type="button"
        onClick={() => {
          onNavigate?.();
          openPalette();
        }}
        aria-label="Search files, folders and commands"
        className="mb-4 flex h-9 shrink-0 items-center gap-2 rounded-[10px] border border-border bg-card px-2.5 text-sm text-muted-foreground shadow-card transition-colors hover:border-input hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
      >
        <HugeiconsIcon icon={Search01Icon} strokeWidth={1.8} className="size-4 shrink-0" />
        <span className="flex-1 text-left">Search</span>
        <CommandKeys id="app.palette" className="max-md:hidden" />
      </button>

      <div className="flex flex-col gap-px">
        <NavItem
          to={homePath}
          icon={Home01Icon}
          label="Home"
          active={pathname === homePath}
          onNavigate={onNavigate}
        />
        <NavItem
          to="/recents"
          icon={Clock01Icon}
          label="Recents"
          active={pathname.startsWith("/recents")}
          onNavigate={onNavigate}
        />
        <NavItem
          to="/files"
          icon={Folder01Icon}
          label="All files"
          dropFolder="root"
          active={pathname === "/files" || pathname === "/files/all"}
          onNavigate={onNavigate}
        />
        <NavItem
          to="/files/starred"
          icon={StarIcon}
          label="Starred"
          active={pathname === "/files/starred"}
          onNavigate={onNavigate}
        />
        <NavItem
          to="/files/shared"
          icon={Share08Icon}
          label="Shared"
          active={pathname === "/files/shared"}
          onNavigate={onNavigate}
        />
      </div>

      <div className="mt-7 mb-1 flex items-center justify-between pr-1 pl-2.5">
        <Link
          to="/projects"
          onClick={onNavigate}
          className="rounded text-[13px] font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:text-foreground"
        >
          Projects
        </Link>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="New project"
          title="New project"
          className="text-muted-foreground"
          onClick={() => {
            onNavigate?.();
            openProjectDialog();
          }}
        >
          <HugeiconsIcon icon={Add01Icon} strokeWidth={1.8} className="size-4" />
        </Button>
      </div>
      <div className="flex-1">
        {folders.isPending ? (
          <div aria-hidden className="space-y-1.5 px-2 pt-1">
            {[0, 1, 2].map((i) => (
              <div key={i} className="h-6 animate-pulse rounded-md bg-sidebar-accent" />
            ))}
          </div>
        ) : (
          <ul className="flex flex-col gap-px">
            {visibleProjects.map((p) => (
              <li key={p.id}>
                <ProjectRow folder={p} active={activeProjectId === p.id} onNavigate={onNavigate} />
              </li>
            ))}
          </ul>
        )}
        {projects.length > PROJECT_LIMIT ? (
          <button
            type="button"
            onClick={() => setShowAll((v) => !v)}
            className="flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-[13px] text-muted-foreground outline-none transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            {showAll ? "Show fewer" : `Show all ${projects.length}`}
          </button>
        ) : null}
        {!folders.isPending && !projects.length && (
          <button
            type="button"
            onClick={() => {
              onNavigate?.();
              openProjectDialog();
            }}
            className="w-full rounded-lg px-2.5 py-2 text-left text-[13px] text-muted-foreground hover:bg-sidebar-accent"
          >
            Create your first project
          </button>
        )}
      </div>

      <div className="mt-4 flex shrink-0 flex-col gap-px pt-2">
        {uploads.total > 0 ? (
          <button
            type="button"
            onClick={() => toggleUploadTray()}
            className="flex h-9 items-center gap-2.5 rounded-[9px] px-2.5 text-sm text-foreground/80 outline-none transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <HugeiconsIcon icon={Upload01Icon} strokeWidth={1.8} className="size-4" />
            <span>Uploads</span>
            {uploads.active > 0 || uploads.hasErrors ? (
              <span
                aria-hidden
                className={cn(
                  "ml-auto size-2 rounded-full",
                  uploads.hasErrors ? "bg-destructive" : "animate-pulse bg-primary",
                )}
              />
            ) : null}
          </button>
        ) : null}
        <NavItem
          to="/files/trash"
          icon={Delete02Icon}
          label="Trash"
          active={pathname === "/files/trash"}
          onNavigate={onNavigate}
        />
        <button
          type="button"
          className={cn(navRowClass, "max-md:hidden")}
          onClick={openShortcutSheet}
        >
          <HugeiconsIcon icon={KeyboardIcon} strokeWidth={1.7} className="size-[18px]" />
          Shortcuts
        </button>
        <NavItem
          to="/settings"
          icon={Settings02Icon}
          label="Settings"
          active={pathname.startsWith("/settings")}
          onNavigate={onNavigate}
        />
        <div className="mt-3 flex items-center border-t border-sidebar-border pt-3">
          <SidebarUserMenu user={user} onNavigate={onNavigate} />
        </div>
      </div>
    </nav>
  );
}

/** The top-level project containing the current /folders/:id route. */
function useActiveProjectId(
  pathname: string,
  folders: Array<{ id: string; parentId: string | null }> | undefined,
): string | null {
  return useMemo(() => {
    const id = matchPath("/folders/:folderId", pathname)?.params.folderId;
    if (!id || !folders) return null;
    const byId = new Map(folders.map((f) => [f.id, f]));
    let cur = byId.get(id);
    for (let guard = 0; cur?.parentId && guard < 64; guard++) cur = byId.get(cur.parentId);
    return cur?.id ?? null;
  }, [pathname, folders]);
}

function NavItem({
  to,
  icon,
  label,
  active,
  onNavigate,
  dropFolder,
}: {
  to: string;
  icon: IconSvgElement;
  label: string;
  active: boolean;
  onNavigate?: () => void;
  dropFolder?: string;
}) {
  return (
    <Link
      to={to}
      onClick={onNavigate}
      aria-current={active ? "page" : undefined}
      data-active={active}
      data-drop-folder={dropFolder}
      data-drop-name={dropFolder === "root" ? "Loose files" : dropFolder && label}
      className={navRowClass}
    >
      <HugeiconsIcon icon={icon} strokeWidth={1.8} className="size-[18px] shrink-0" />
      <span className="truncate">{label}</span>
    </Link>
  );
}

const navRowClass = cn(
  "flex h-9 items-center gap-2.5 rounded-[9px] px-2.5 text-sm text-foreground/80 outline-none transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40",
  "data-[active=true]:bg-sidebar-accent data-[active=true]:font-semibold data-[active=true]:text-foreground",
  DROP_CLASSES,
);

function ProjectRow({
  folder,
  active,
  onNavigate,
}: {
  folder: FolderMeta;
  active: boolean;
  onNavigate?: () => void;
}) {
  return (
    <ContextMenu>
      <ContextMenuTrigger
        render={
          <Link
            to={`/folders/${folder.id}`}
            onClick={onNavigate}
            aria-current={active ? "page" : undefined}
            data-active={active}
            data-drop-folder={folder.id}
            data-spring-folder={folder.id}
            title={folder.name}
            className={cn(navRowClass, "gap-2.5 px-2")}
          />
        }
      >
        <ProjectIcon folder={folder} size="sm" className="size-[21px]" />
        <span className="truncate">{folder.name}</span>
        {folder.pinnedAt !== null ? (
          <HugeiconsIcon
            icon={PinIcon}
            strokeWidth={1.8}
            aria-label="Pinned"
            className="ml-auto size-3 shrink-0 text-faint"
          />
        ) : null}
      </ContextMenuTrigger>
      <ContextMenuContent className="w-52">
        <ProjectMenuItems folder={folder} as="context" includeOpen />
      </ContextMenuContent>
    </ContextMenu>
  );
}
