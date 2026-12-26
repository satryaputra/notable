import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { NotableLogo } from "@/components/NotableLogo";
import { Button } from "@/components/ui/button";
import { useMe } from "@/data/auth";
import { kindLabel } from "@/features/collection/model";
import { MarkdownPreview } from "@/features/editor/markdown/MarkdownPreview";
import { ApiError } from "@/lib/api/client";
import { copyToClipboard } from "@/lib/clipboard";
import { relTime } from "@/lib/format";
import { useTheme } from "@/lib/theme";
import { publicItemUrl } from "@/lib/url";
import { canDuplicatePublicFile, duplicatePublicFile } from "./publicDuplicate";
import { PublicCanvasStage } from "./viewers/PublicCanvasStage";
import type { PublicWhiteboardScene } from "./viewers/PublicWhiteboardViewer";

interface PublicPublishedItem {
  username: string;
  avatarUrl: string;
  name: string;
  type: "file" | "folder";
  kind: string;
  canonicalPath: string;
  allowDownload: boolean;
  updatedAt: number;
  markdownHtml: string | null;
  markdownSource: string | null;
  whiteboard: PublicWhiteboardScene | null;
  diagramXml: string | null;
}

function readerMarkdown(name: string, source: string): string {
  const heading = new RegExp(`^#\\s+${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\n+`);
  return source.replace(heading, "");
}

function downloadPublicNote(name: string, source: string) {
  const blob = new Blob([source], { type: "text/markdown;charset=utf-8" });
  const href = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = href;
  link.download = `${name}.md`;
  link.click();
  URL.revokeObjectURL(href);
}

function downloadHref(username: string, kind: string, slug: string): string | null {
  if (kind === "notes") {
    return `/api/public/${encodeURIComponent(username)}/notes/${encodeURIComponent(slug)}/download`;
  }
  if (kind === "excalidraw" || kind === "drawio") {
    return `/api/public/${encodeURIComponent(username)}/items/${encodeURIComponent(slug)}/download`;
  }
  return null;
}

export function PublicPublishedItemPage({ username, slug }: { username: string; slug: string }) {
  const me = useMe();
  const theme = useTheme();
  const navigate = useNavigate();
  const [duplicating, setDuplicating] = useState(false);
  const item = useQuery({
    queryKey: ["public-item", username, slug],
    queryFn: async () => {
      const resp = await fetch(
        `/api/public/${encodeURIComponent(username)}/items/${encodeURIComponent(slug)}`,
        { credentials: "include" },
      );
      if (!resp.ok) throw new ApiError(resp.status, "This page is unavailable");
      return (await resp.json()) as PublicPublishedItem;
    },
    retry: false,
  });

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      if (!mod || !event.shiftKey || event.altKey || event.code !== "KeyS") return;
      event.preventDefault();
      if (!item.data) {
        toast.error("This page is unavailable");
        return;
      }
      void fetch(`/api/public/${encodeURIComponent(username)}/items/${encodeURIComponent(slug)}`, {
        credentials: "include",
        cache: "no-store",
      })
        .then(async (response) => {
          if (!response.ok) {
            toast.error("This page is unavailable");
            return;
          }
          const latest = (await response.json()) as {
            name: string;
            kind: string;
            allowDownload: boolean;
            markdownSource: string | null;
          };
          if (!latest.allowDownload) {
            toast.error("Downloads are disabled for this item");
            return;
          }
          if (latest.kind === "notes" && latest.markdownSource) {
            downloadPublicNote(latest.name, latest.markdownSource);
            return;
          }
          const href = downloadHref(item.data.username, latest.kind, slug);
          if (!href) {
            toast.error("Downloads are disabled for this item");
            return;
          }
          window.location.href = href;
        })
        .catch(() => {
          toast.error("Could not verify download permissions. Please try again.");
        });
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [item.data, slug, username]);

  const onDuplicate = async () => {
    setDuplicating(true);
    try {
      const result = await duplicatePublicFile(username, slug);
      toast.success("Duplicated to your workspace");
      const id = result.files[0]?.id;
      if (id) navigate(`/f/${id}`);
    } catch (error) {
      if (error instanceof ApiError) {
        toast.error(
          error.status === 401
            ? "Sign in to duplicate this file"
            : error.message || "Could not duplicate this file",
        );
      } else {
        toast.error("Could not duplicate this file. Please try again.");
      }
    } finally {
      setDuplicating(false);
    }
  };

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
  const canvas = item.data.kind === "excalidraw" || item.data.kind === "drawio";
  const href = item.data.allowDownload
    ? downloadHref(item.data.username, item.data.kind, slug)
    : null;

  return (
    <div
      className={
        canvas
          ? "flex h-dvh flex-col bg-background text-foreground"
          : "flex min-h-dvh flex-col bg-background text-foreground"
      }
    >
      <div className="mx-auto flex min-h-20 w-[min(1056px,calc(100%-32px))] flex-wrap items-center justify-between gap-3 py-3">
        <Link to="/" aria-label="Notable home">
          <NotableLogo />
        </Link>
        <div className="flex flex-wrap items-center gap-3">
          <Link
            to={`/${item.data.username}`}
            className="flex items-center gap-2 text-sm font-medium"
          >
            <img src={item.data.avatarUrl} alt="" className="size-7 rounded-full object-cover" />
            {item.data.username}
          </Link>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              void copyToClipboard(publicItemUrl(item.data.canonicalPath)).then((ok) => {
                if (ok) toast.success("Link copied");
                else toast.error("Couldn't access the clipboard");
              });
            }}
          >
            Copy link
          </Button>
          {href ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                void fetch(href)
                  .then((resp) => {
                    if (resp.status === 403) {
                      toast.error("Downloads are disabled for this item");
                      return;
                    }
                    if (!resp.ok) {
                      toast.error("This page is unavailable");
                      return;
                    }
                    window.location.href = href;
                  })
                  .catch(() => {
                    toast.error("Could not verify download permissions. Please try again.");
                  });
              }}
            >
              Download
            </Button>
          ) : null}
          {canDuplicatePublicFile(item.data, me.data) ? (
            <Button
              variant="outline"
              size="sm"
              disabled={duplicating}
              onClick={() => {
                void onDuplicate();
              }}
            >
              {duplicating ? "Duplicating…" : "Duplicate to my workspace"}
            </Button>
          ) : null}
          <Link to={signedIn ? "/dashboard" : "/login"} className="text-sm font-medium">
            {signedIn ? "Dashboard" : "Sign in"}
          </Link>
        </div>
      </div>
      {canvas ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="mx-auto w-[min(1056px,calc(100%-32px))] pb-3">
            <h1 className="text-xl font-semibold">{item.data.name}</h1>
            <p className="text-sm text-muted-foreground">
              {kindLabel(item.data.kind as never)} · Updated {relTime(item.data.updatedAt)}
            </p>
          </div>
          <PublicCanvasStage
            kind={item.data.kind}
            name={item.data.name}
            whiteboard={item.data.whiteboard}
            diagramXml={item.data.diagramXml}
          />
        </div>
      ) : (
        <main className="mx-auto w-[min(1056px,calc(100%-32px))] flex-1 py-8">
          <article className="max-w-[72ch]">
            <h1 className="text-3xl font-semibold">{item.data.name}</h1>
            <p className="mt-2 text-sm text-muted-foreground">
              {kindLabel(item.data.kind as never)} · Updated {relTime(item.data.updatedAt)}
            </p>
            {item.data.markdownSource ? (
              <div className="mt-6">
                <MarkdownPreview
                  source={readerMarkdown(item.data.name, item.data.markdownSource)}
                  dark={theme.resolved === "dark"}
                  fontFamily='"Inter Variable", Inter, system-ui, sans-serif'
                />
              </div>
            ) : item.data.markdownHtml ? (
              <div
                className="prose mt-6 max-w-none"
                // Server-rendered Note HTML is escaped before markup is added.
                // biome-ignore lint/security/noDangerouslySetInnerHtml: escaped Worker HTML
                dangerouslySetInnerHTML={{ __html: item.data.markdownHtml }}
              />
            ) : (
              <p className="mt-4 text-muted-foreground">{kindLabel(item.data.kind as never)}</p>
            )}
          </article>
        </main>
      )}
    </div>
  );
}
