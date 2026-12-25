import { useQuery } from "@tanstack/react-query";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { NotableLogo, NotableMark } from "@/components/NotableLogo";
import { Button } from "@/components/ui/button";
import { useMe } from "@/data/auth";
import { formatBytes, kindLabel } from "@/features/collection/model";
import { ApiError } from "@/lib/api/client";
import { relTime } from "@/lib/format";

interface PublicProfileItem {
  type: "file" | "folder";
  name: string;
  slug: string;
  kind: string;
  sizeBytes: number | null;
  itemCount: number | null;
  updatedAt: number;
  previewUrl: string | null;
}

interface PublicProfilePayload {
  username: string;
  avatarUrl: string;
  canonicalPath: string;
  items: PublicProfileItem[];
}

async function fetchPublicProfile(username: string | null): Promise<PublicProfilePayload> {
  const path = username ? `/api/public/${encodeURIComponent(username)}` : "/api/public/home";
  const resp = await fetch(path, { credentials: "include" });
  if (!resp.ok) throw new ApiError(resp.status, "This page is unavailable");
  return (await resp.json()) as PublicProfilePayload;
}

function ArchitectureDiagram() {
  return (
    <div
      id="architecture"
      className="relative flex min-h-[220px] items-center justify-center border-t border-border bg-sidebar px-6 py-8 md:w-[492px] md:border-t-0 md:border-l"
      role="img"
      aria-label="Notable runs on Cloudflare Workers. D1 indexes files and R2 stores their contents."
    >
      <div className="relative h-[204px] w-full max-w-[468px] text-sm font-semibold">
        <div className="absolute top-[71px] left-[22px] grid size-[62px] place-items-center rounded-[14px] border border-border bg-card">
          <NotableMark className="size-8" />
        </div>
        <div className="absolute top-[75px] left-[145px] grid h-[54px] w-[133px] place-items-center rounded-[14px] border border-border bg-card">
          Workers
        </div>
        <div className="absolute top-[23px] left-[363px] grid h-[54px] w-[83px] place-items-center rounded-[14px] border border-border bg-card">
          D1
        </div>
        <div className="absolute top-[127px] left-[363px] grid h-[54px] w-[83px] place-items-center rounded-[14px] border border-border bg-card">
          R2
        </div>
      </div>
    </div>
  );
}

export function PublicProfilePage({ ownerHome = false }: { ownerHome?: boolean }) {
  const params = useParams<{ username: string; slug: string }>();
  const [search, setSearch] = useSearchParams();
  const me = useMe();
  const username = ownerHome ? null : (params.username ?? null);
  const view = search.get("view") === "list" ? "list" : "grid";
  const profile = useQuery({
    queryKey: ["public-profile", username ?? "home"],
    queryFn: () => fetchPublicProfile(username),
    retry: false,
  });

  if (params.slug) {
    return <PublicPublishedItemPage username={params.username ?? ""} slug={params.slug} />;
  }

  if (profile.isPending) {
    return (
      <div className="grid min-h-dvh place-items-center bg-background text-muted-foreground">
        Loading profile…
      </div>
    );
  }
  if (profile.isError || !profile.data) {
    return (
      <div className="grid min-h-dvh place-items-center bg-background px-6 text-center">
        <div>
          <h1 className="text-2xl font-semibold">This page is unavailable</h1>
          <Link to="/" className="mt-3 inline-block text-sm underline underline-offset-4">
            Back to Notable
          </Link>
        </div>
      </div>
    );
  }

  const data = profile.data;
  const signedIn = Boolean(me.data);
  const tryHref = signedIn ? "/dashboard" : "/login";
  const folders = data.items.filter((item) => item.type === "folder");
  const files = data.items.filter((item) => item.type === "file");
  const itemHref = (slug: string) =>
    `/${data.username}/${slug}${view === "list" ? "?view=list" : ""}`;

  return (
    <div className="flex min-h-dvh flex-col bg-background text-foreground">
      <div className="mx-auto flex h-20 w-[min(1056px,calc(100%-32px))] items-center justify-between">
        <Link to="/" aria-label="Notable home">
          <NotableLogo />
        </Link>
        <Link to={signedIn ? "/dashboard" : "/login"} className="text-sm font-medium">
          {signedIn ? "Dashboard" : "Sign in"}
        </Link>
      </div>
      <main className="mx-auto w-[min(1056px,calc(100%-32px))] flex-1 pt-3">
        <section className="overflow-hidden rounded-[14px] border border-border bg-card md:flex">
          <div className="flex flex-1 flex-col justify-center px-6 py-8 md:px-8">
            <h1 className="text-[34px] leading-[39px] font-semibold tracking-[-0.043em]">
              Your engineering tools,
              <br />
              in one workspace.
            </h1>
            <p className="mt-3.5 mb-6 text-base leading-[25px] text-muted-foreground">
              Bring Markdown, Excalidraw, and draw.io together.
              <br />
              Use Notable for free or self-host on Cloudflare Workers.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button nativeButton={false} render={<Link to={tryHref} />}>
                Try free
              </Button>
              <Button
                variant="outline"
                nativeButton={false}
                render={<a href="https://github.com/satryaputra/notable" />}
              >
                Self hosted
              </Button>
              <Button variant="ghost" nativeButton={false} render={<a href="#architecture" />}>
                View architecture
              </Button>
            </div>
          </div>
          <ArchitectureDiagram />
        </section>
        <div className="mt-9 mb-4 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <img src={data.avatarUrl} alt="" className="size-[34px] rounded-full object-cover" />
            <h2 className="text-xl font-semibold tracking-[-0.024em]">
              {data.username}&apos;s public files
            </h2>
          </div>
          <fieldset className="inline-flex rounded-[10px] border border-border bg-card p-0.5">
            <legend className="sr-only">Collection layout</legend>
            <button
              type="button"
              aria-label="Grid view"
              aria-current={view === "grid" ? "page" : undefined}
              className="grid h-7 w-8 place-items-center rounded-lg text-muted-foreground"
              onClick={() => {
                const next = new URLSearchParams(search);
                next.delete("view");
                setSearch(next);
              }}
            >
              ▦
            </button>
            <button
              type="button"
              aria-label="List view"
              aria-current={view === "list" ? "page" : undefined}
              className="grid h-7 w-8 place-items-center rounded-lg text-muted-foreground"
              onClick={() => {
                const next = new URLSearchParams(search);
                next.set("view", "list");
                setSearch(next);
              }}
            >
              ☰
            </button>
          </fieldset>
        </div>
        {data.items.length === 0 ? (
          <p className="py-12 text-muted-foreground">No public files yet.</p>
        ) : view === "list" ? (
          <table className="w-full text-left">
            <thead>
              <tr className="text-xs text-muted-foreground">
                <th className="py-3 font-normal">Name</th>
                <th className="py-3 font-normal">Modified</th>
                <th className="py-3 font-normal">Size</th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((item) => (
                <tr key={item.slug} className="border-t border-border">
                  <td className="py-3">
                    <Link to={itemHref(item.slug)}>{item.name}</Link>
                  </td>
                  <td className="py-3 text-muted-foreground">{relTime(item.updatedAt)}</td>
                  <td className="py-3 text-muted-foreground">
                    {item.type === "folder"
                      ? `${item.itemCount ?? 0} ${(item.itemCount ?? 0) === 1 ? "item" : "items"}`
                      : formatBytes(item.sizeBytes ?? 0)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="flex flex-col gap-4">
            {folders.length > 0 ? (
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                {folders.map((item) => (
                  <Link
                    key={item.slug}
                    to={itemHref(item.slug)}
                    className="flex items-center gap-3 rounded-[14px] border border-border bg-card px-3 py-2.5"
                  >
                    <div>
                      <div className="text-sm font-medium">{item.name}</div>
                      <div className="text-xs text-muted-foreground">
                        {item.itemCount ?? 0} {(item.itemCount ?? 0) === 1 ? "item" : "items"}
                      </div>
                    </div>
                  </Link>
                ))}
              </div>
            ) : null}
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              {files.map((item) => (
                <Link
                  key={item.slug}
                  to={itemHref(item.slug)}
                  className="overflow-hidden rounded-[14px] border border-border bg-card"
                >
                  <div className="grid aspect-[16/10] place-items-center border-b border-border bg-sidebar text-xs text-muted-foreground">
                    {item.previewUrl ? (
                      <img src={item.previewUrl} alt="" className="h-full w-full object-cover" />
                    ) : (
                      kindLabel(item.kind as never)
                    )}
                  </div>
                  <div className="flex items-start justify-between gap-2 p-3">
                    <div>
                      <div className="text-sm font-medium">{item.name}</div>
                      <div className="text-xs text-muted-foreground">
                        {kindLabel(item.kind as never)}
                      </div>
                    </div>
                    <div className="text-xs text-muted-foreground">{relTime(item.updatedAt)}</div>
                  </div>
                </Link>
              ))}
            </div>
          </div>
        )}
      </main>
      <footer className="mx-auto flex w-[min(1056px,calc(100%-32px))] items-center justify-between py-6 text-[13px] text-muted-foreground">
        <span>© 2026 Notable</span>
        <span>
          Built by{" "}
          <a href="https://satryaputra.com" className="font-medium text-foreground">
            satryaputra
          </a>
        </span>
      </footer>
    </div>
  );
}

function PublicPublishedItemPage({ username, slug }: { username: string; slug: string }) {
  const me = useMe();
  const item = useQuery({
    queryKey: ["public-item", username, slug],
    queryFn: async () => {
      const resp = await fetch(
        `/api/public/${encodeURIComponent(username)}/items/${encodeURIComponent(slug)}`,
        { credentials: "include" },
      );
      if (!resp.ok) throw new ApiError(resp.status, "This page is unavailable");
      return (await resp.json()) as {
        username: string;
        avatarUrl: string;
        name: string;
        kind: string;
      };
    },
    retry: false,
  });

  if (item.isPending) {
    return (
      <div className="grid min-h-dvh place-items-center bg-background text-muted-foreground">
        Loading…
      </div>
    );
  }
  if (item.isError || !item.data) {
    return (
      <div className="grid min-h-dvh place-items-center bg-background px-6 text-center">
        <div>
          <h1 className="text-2xl font-semibold">This page is unavailable</h1>
          <Link to="/" className="mt-3 inline-block text-sm underline underline-offset-4">
            Back to Notable
          </Link>
        </div>
      </div>
    );
  }

  const signedIn = Boolean(me.data);
  return (
    <div className="flex min-h-dvh flex-col bg-background text-foreground">
      <div className="mx-auto flex h-20 w-[min(1056px,calc(100%-32px))] items-center justify-between">
        <Link to="/" aria-label="Notable home">
          <NotableLogo />
        </Link>
        <div className="flex items-center gap-4">
          <Link
            to={`/${item.data.username}`}
            className="flex items-center gap-2 text-sm font-medium"
          >
            <img src={item.data.avatarUrl} alt="" className="size-7 rounded-full object-cover" />
            {item.data.username}
          </Link>
          <Link to={signedIn ? "/dashboard" : "/login"} className="text-sm font-medium">
            {signedIn ? "Dashboard" : "Sign in"}
          </Link>
        </div>
      </div>
      <main className="mx-auto w-[min(1056px,calc(100%-32px))] flex-1 py-8">
        <h1 className="text-2xl font-semibold">{item.data.name}</h1>
        <p className="mt-2 text-muted-foreground">{kindLabel(item.data.kind as never)}</p>
      </main>
    </div>
  );
}
