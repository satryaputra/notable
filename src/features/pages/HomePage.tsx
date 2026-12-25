import { Add01Icon, ArrowRight01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useMemo } from "react";
import { Link } from "react-router-dom";
import { ProjectIcon } from "@/components/project/ProjectIcon";
import { StatusPill } from "@/components/project/StatusPill";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useMe } from "@/data/auth";
import { type Project, usePinnedProjects, useProjects, useRecentFiles } from "@/data/home";
import { ItemCollection, toCollectionItems } from "@/features/collection";
import { openProjectDialog } from "@/features/projects/projectDialogStore";
import { QuickCreatePage } from "./QuickCreatePage";
import { StorageWarning } from "./StorageWarning";

function greeting() {
  const h = new Date().getHours();
  if (h < 5) return "Welcome back";
  if (h < 12) return "Good morning";
  if (h < 18) return "Good afternoon";
  return "Good evening";
}

function SectionHeader({
  id,
  title,
  to,
  label,
}: {
  id: string;
  title: string;
  to: string;
  label: string;
}) {
  return (
    <div className="mb-4 flex items-center justify-between">
      <h2 id={id} className="text-lg font-semibold tracking-[-0.03em]">
        {title}
      </h2>
      <Link
        to={to}
        className="flex items-center gap-1 rounded text-[13px] font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        {label}
        <HugeiconsIcon icon={ArrowRight01Icon} strokeWidth={1.8} className="size-3.5" />
      </Link>
    </div>
  );
}

function ProjectCard({ project }: { project: Project }) {
  const n = project.itemCount;
  return (
    <Link
      to={`/folders/${project.id}`}
      data-drop-folder={project.id}
      className="flex min-w-0 items-center gap-3.5 rounded-[14px] bg-surface-2 p-4 outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50 data-[drop-over=true]:bg-accent-soft data-[file-drop-over=true]:bg-accent-soft"
    >
      <ProjectIcon folder={project} size="md" className="size-10 rounded-[11px]" />
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-semibold tracking-[-.015em]">{project.name}</div>
        <div className="mt-0.5 text-[13px] text-muted-foreground">
          {n} {n === 1 ? "item" : "items"}
        </div>
      </div>
      <StatusPill status={project.status} />
    </Link>
  );
}

const CONTINUE_COUNT = 4;
const EARLIER_COUNT = 6;

export function HomePage() {
  const me = useMe();
  const recent = useRecentFiles(CONTINUE_COUNT + EARLIER_COUNT);
  const projects = useProjects();
  const pinned = usePinnedProjects();
  const first = me.data?.firstName?.trim();
  const today = new Date().toLocaleDateString(undefined, {
    weekday: "long",
    day: "numeric",
    month: "long",
  });

  const continueItems = useMemo(
    () => toCollectionItems([], (recent.data ?? []).slice(0, CONTINUE_COUNT)),
    [recent.data],
  );
  const earlierItems = useMemo(
    () => toCollectionItems([], (recent.data ?? []).slice(CONTINUE_COUNT)),
    [recent.data],
  );

  const hasPins = (pinned.data?.length ?? 0) > 0;
  const shownProjects = useMemo(() => {
    if (hasPins) return pinned.data ?? [];
    return [...(projects.data ?? [])].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 3);
  }, [hasPins, pinned.data, projects.data]);

  return (
    <QuickCreatePage title={first ? `${greeting()}, ${first}` : greeting()} subtitle={today}>
      <StorageWarning />
      {recent.isPending || continueItems.length > 0 ? (
        <section aria-labelledby="home-continue" className="mt-10">
          <SectionHeader id="home-continue" title="Recent files" to="/recents" label="View all" />
          <ItemCollection
            items={continueItems}
            loading={recent.isPending}
            layout="cards"
            showLocation
            layoutToggle={false}
            sort={false}
            compact
            scope="home"
            ariaLabel="Recent files"
          />
        </section>
      ) : recent.isError ? (
        <p role="alert" className="mt-8 text-sm text-muted-foreground">
          Couldn’t load recent files.
        </p>
      ) : null}

      {projects.isPending || shownProjects.length > 0 ? (
        <section aria-labelledby="home-pinned" className="mt-10">
          <SectionHeader
            id="home-pinned"
            title={hasPins ? "Pinned projects" : "Projects"}
            to="/projects"
            label="All projects"
          />
          <div className="grid gap-3 @[576px]:grid-cols-2 @[710px]:grid-cols-3 @[840px]:gap-4">
            {projects.isPending
              ? ["a", "b", "c"].map((k) => <Skeleton key={k} className="h-[74px] rounded-[14px]" />)
              : shownProjects.map((p) => <ProjectCard key={p.id} project={p} />)}
          </div>
        </section>
      ) : projects.isError ? (
        <p role="alert" className="mt-8 text-sm text-muted-foreground">
          Couldn’t load projects.
        </p>
      ) : (
        <section
          className="mt-10 flex flex-col items-center rounded-2xl bg-surface-2 px-5 py-12 text-center"
          aria-labelledby="start-project"
        >
          <div className="project-pocket" aria-hidden="true">
            <span />
          </div>
          <h2 id="start-project" className="mt-5 text-lg font-semibold tracking-tight">
            Start a project
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Keep related notes, boards and files together.
          </p>
          <Button
            className="mt-5 h-9 gap-2 rounded-[10px] px-4 text-sm"
            onClick={() => openProjectDialog()}
          >
            <HugeiconsIcon icon={Add01Icon} strokeWidth={2} className="size-4" />
            New project
          </Button>
        </section>
      )}

      {earlierItems.length > 0 && (
        <section aria-labelledby="home-earlier" className="mt-10">
          <h2 id="home-earlier" className="mb-3 text-lg font-semibold tracking-[-0.03em]">
            Earlier
          </h2>
          <ItemCollection
            items={earlierItems}
            layout="list"
            layoutToggle={false}
            showLocation
            sort={false}
            compact
            scope="home-earlier"
            ariaLabel="Earlier files"
          />
        </section>
      )}
    </QuickCreatePage>
  );
}
