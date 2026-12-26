import { ArrowRight01Icon, Grid2x2Icon, ListViewIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { FileKindGlyph } from "@/components/icons/file-kind-icons";
import { NotableLogo, NotableMark } from "@/components/NotableLogo";
import { ProjectIcon } from "@/components/project/ProjectIcon";
import { Button } from "@/components/ui/button";
import { useMe } from "@/data/auth";
import { formatBytes, kindLabel } from "@/features/collection/model";
import { FileViewer } from "@/features/editor/FileViewer";
import { MarkdownPreview } from "@/features/editor/markdown/MarkdownPreview";
import { ApiError } from "@/lib/api/client";
import { copyToClipboard } from "@/lib/clipboard";
import { relTime } from "@/lib/format";
import { useTheme } from "@/lib/theme";
import { publicItemUrl } from "@/lib/url";
import { cn } from "@/lib/utils";
import { PublicCanvasStage } from "./viewers/PublicCanvasStage";
import type { PublicWhiteboardScene } from "./viewers/PublicWhiteboardViewer";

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

type PublicView = "grid" | "list";

async function fetchPublicProfile(username: string | null): Promise<PublicProfilePayload> {
  const path = username ? `/api/public/${encodeURIComponent(username)}` : "/api/public";
  const resp = await fetch(path, { credentials: "include" });
  if (!resp.ok) throw new ApiError(resp.status, "This page is unavailable");
  return (await resp.json()) as PublicProfilePayload;
}

function CloudflareWordmark({ className }: { className?: string }) {
  return (
    <svg
      role="img"
      aria-label="Cloudflare"
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 215 26"
      className={className}
    >
      <g transform="scale(.1666667)" fill="none">
        <path
          d="M275.125 68.25C311.507 68.25 341 97.9335 341 134.55C341 141.077 340.063 147.385 338.317 153.343C337.848 154.943 336.363 156 334.706 156H243.056C241.697 156 240.76 154.628 241.247 153.351L242.999 148.76C248.595 134.03 264.56 121.963 279.331 121.256L307.33 119.813C308.826 119.736 310 118.492 310 116.985C310 115.485 308.838 114.245 307.351 114.157L281.059 112.601C266.924 111.877 260.018 99.2932 263.82 86.179L268.195 71.0866C268.64 69.5514 269.971 68.4343 271.557 68.3476C272.738 68.2831 273.928 68.25 275.125 68.25Z"
          fill="#ff9910"
        />
        <path
          d="M184.062 0C222 0 253.868 26.1297 262.882 61.4824C263.26 62.967 263.142 64.5333 262.601 65.9662L255.383 85.0897C249.787 99.8196 235.406 112.593 219.134 112.593L93.7928 114.043C92.2801 114.061 91.063 115.3 91.0625 116.823C91.0625 118.344 92.2776 119.585 93.789 119.605L217.365 121.248C231.531 121.248 238.406 134.556 234.606 147.671L233.011 153.189C232.53 154.855 231.014 156 229.291 156H3.90889C1.98075 156 0.330745 154.574 0.17634 152.64C0.0594555 151.175 0 149.695 0 148.2C0 119.723 21.6617 96.3403 49.306 93.8266C48.7387 91.2419 48.4375 88.5564 48.4375 85.8C48.4375 65.3379 64.919 48.75 85.25 48.75C93.3413 48.75 100.822 51.3789 106.897 55.8321C117.716 23.3806 148.176 0 184.062 0Z"
          fill="#ff5f08"
        />
      </g>
      <g transform="translate(69 9) scale(.20339)" fill="currentColor">
        <path d="M77.102 1.1h15.6v42.5h27.1v13.6h-42.7V1.1ZM135.898 29.3v-.1c0-16.1 13-29.2 30.3-29.2s30.1 12.9 30.1 29v.2c0 16.1-13 29.2-30.3 29.2-17.2-.1-30.1-13-30.1-29.1Zm44.6 0v-.1c0-8.1-5.8-15.1-14.4-15.1-8.5 0-14.2 6.9-14.2 15v.2c0 8.1 5.8 15.1 14.3 15.1 8.6-.1 14.3-7 14.3-15.1ZM215.398 32.6V1.1h15.8v31.2c0 8.1 4.1 11.9 10.3 11.9s10.3-3.7 10.3-11.5V1.1h15.8v31.1c0 18.1-10.3 26-26.3 26-15.9.1-25.9-8-25.9-25.6ZM291.398 1.1h21.7c20 0 31.7 11.5 31.7 27.7v.2c0 16.2-11.8 28.2-32 28.2h-21.3l-.1-56.1Zm21.9 42.3c9.3 0 15.5-5.1 15.5-14.2V29c0-9-6.2-14.2-15.5-14.2h-6.3v28.5l6.3.1ZM367.297 1.1h44.9v13.7h-29.4v9.5h26.6v12.9h-26.6v20h-15.5V1.1ZM433.797 1.1h15.5v42.5h27.2v13.6h-42.7V1.1ZM517.097.7h15l23.9 56.5h-16.7l-4.1-10h-21.6l-4 10h-16.3L517.097.7Zm13.7 34.4-6.2-15.9-6.3 15.9h12.5ZM576 1.1h26.5c8.6 0 14.5 2.2 18.3 6.1 3.3 3.2 5 7.5 5 13.1v.2c0 8.6-4.6 14.3-11.5 17.2l13.4 19.6h-18l-11.3-17h-6.8v17h-15.5L576 1.1Zm25.8 27c5.3 0 8.3-2.6 8.3-6.6v-.3c0-4.4-3.2-6.6-8.4-6.6h-10.2v13.5h10.3ZM648.203 1.1h45.1v13.3h-29.7v8.4h26.9v12.3h-26.9V44h30.1v13.2h-45.5V1.1ZM43.1 35.9c-2.2 4.9-6.8 8.4-12.8 8.4-8.5 0-14.3-7.1-14.3-15.1V29c0-8.1 5.7-15 14.2-15 6.4 0 11.3 3.9 13.3 9.3h16.4C57.3 9.9 45.5 0 30.3 0 13 0 0 13.1 0 29.2v.2c0 16.1 12.8 29 30.1 29 14.8 0 26.4-9.6 29.4-22.4l-16.4-.1Z" />
      </g>
    </svg>
  );
}

/** Single scalable coordinate space so the connectors and nodes stay visible on phone widths. */
function ArchitectureDiagram() {
  return (
    <div
      id="architecture"
      className="relative flex items-center justify-center border-t border-border bg-sidebar px-4 py-6 md:h-[286px] md:w-[492px] md:border-t-0 md:border-l"
      style={{
        backgroundImage: "radial-gradient(circle, var(--input) 0.9px, transparent 1px)",
        backgroundSize: "14px 14px",
        backgroundPosition: "center",
      }}
    >
      <div
        role="img"
        aria-label="Notable runs on Cloudflare Workers. D1 indexes files and R2 stores their contents."
        className="@container relative aspect-[468/204] w-full max-w-[468px] font-semibold tracking-[-0.018em] text-foreground"
      >
        <svg
          className="absolute inset-0 size-full"
          xmlns="http://www.w3.org/2000/svg"
          viewBox="0 0 468 204"
          fill="none"
          aria-hidden="true"
        >
          <rect
            x="118"
            y="16"
            width="344"
            height="182"
            rx="20"
            stroke="color-mix(in srgb, currentColor 30%, transparent)"
            strokeWidth="1.1"
            strokeDasharray="5 5"
          />
          <g
            stroke="var(--folder, #9979d0)"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M84 102H144 M138 97L144 102L138 107" />
            <path d="M278 102H302 M302 102Q316 102 316 88V64Q316 50 330 50H362 M356 45L362 50L356 55 M302 102Q316 102 316 116V140Q316 154 330 154H362 M356 149L362 154L356 159" />
          </g>
        </svg>
        <div className="absolute top-[2%] left-[25.2%] w-[21.4%] bg-sidebar px-[1cqw]">
          <CloudflareWordmark className="block h-auto w-full" />
        </div>
        <div className="absolute top-[34.8%] left-[4.7%] grid aspect-square w-[13.25%] place-items-center rounded-[3cqw] border border-border bg-card shadow-sm">
          <NotableMark className="aspect-square w-[6.8cqw]" />
        </div>
        <div className="absolute top-[36.8%] left-[31%] flex h-[26.5%] w-[28.4%] items-center justify-center gap-[1.7cqw] rounded-[3cqw] border border-border bg-card text-[3cqw] shadow-sm">
          <svg
            xmlns="http://www.w3.org/2000/svg"
            aria-hidden="true"
            viewBox="0 0 48 49"
            className="w-[6.2cqw] text-[#df6808]"
          >
            <path
              fill="currentColor"
              d="m18.63 37.418-9.645-12.9 9.592-12.533-1.852-2.527L5.917 23.595l-.015 1.808 10.86 14.542z"
            />
            <path
              fill="currentColor"
              d="M21.997 6.503h-3.712l13.387 18.3-13.072 17.7h3.735L35.4 24.81z"
            />
            <path
              fill="currentColor"
              d="M29.175 6.503h-3.758l13.598 18.082-13.598 17.918h3.765l12.908-17.01v-1.808z"
            />
          </svg>
          Workers
        </div>
        <div className="absolute top-[11.3%] left-[77.6%] flex h-[26.5%] w-[17.7%] items-center justify-center gap-[1.7cqw] rounded-[3cqw] border border-border bg-card text-[3cqw] shadow-sm">
          <svg
            xmlns="http://www.w3.org/2000/svg"
            aria-hidden="true"
            viewBox="0 0 65 64"
            className="w-[5.8cqw] text-[#6546af]"
          >
            <path
              fill="currentColor"
              d="m23.6 22.2 3.03 1.75v3.5L23.6 29.2l-3.03-1.75v-3.5zM20.06 49l3.54-3.54L27.14 49l-3.54 3.54zm3.54-14.7c.593 0 1.17.176 1.67.506.493.33.878.798 1.1 1.35a3 3 0 0 1-.65 3.27c-.42.42-.954.705-1.54.821a3 3 0 0 1-1.73-.171 3.04 3.04 0 0 1-1.35-1.1 3 3 0 0 1-.506-1.67c0-.796.316-1.56.879-2.12a3 3 0 0 1 2.12-.879zM10.3 11.2l6.42-4.89 1.21-.37h29l1.19.39 6.61 4.89.82 1.61v38L55 52.21l-4.83 5.11-1.46.63h-31.7l-1.37-.54-5.48-5.11-.64-1.47v-38zm3.21 25.4 4.47 4.94h.056v4h-1.83l-2.7-3v7.39l4.26 4h30l3.7-3.91V42.3l-3.67 3.24h-18.6v-4h17.2l5.19-4.61v-7.44l-3.67 3.25h-18.7v-4h17.2l5.19-4.6v-6.92l-3.67 3.26h-31.6l-2.74-2.8v6.12l4.47 4.94h.056v4h-1.83l-2.7-3zm32.7-26.7h-27.6l-4.07 3.11 3.4 3.48h28.4l4-3.56z"
            />
          </svg>
          D1
        </div>
        <div className="absolute top-[62.3%] left-[77.6%] flex h-[26.5%] w-[17.7%] items-center justify-center gap-[1.7cqw] rounded-[3cqw] border border-border bg-card text-[3cqw] shadow-sm">
          <svg
            xmlns="http://www.w3.org/2000/svg"
            aria-hidden="true"
            viewBox="0 0 40 40"
            className="w-[5.4cqw] text-[#2176a2]"
          >
            <path
              fill="currentColor"
              fillRule="evenodd"
              d="M30.289 6.423c-2.43-.813-5.958-1.362-9.977-1.362-4.018 0-7.545.549-9.976 1.362-1.228.41-2.033.842-2.48 1.195q-.14.111-.204.18c.052.171.196.395.562.67.524.394 1.372.783 2.563 1.119 2.368.666 5.731 1.023 9.536 1.023s7.167-.357 9.535-1.023c1.191-.336 2.04-.725 2.563-1.119.366-.275.51-.499.562-.67a2 2 0 0 0-.204-.18c-.447-.353-1.252-.784-2.48-1.195m-20.24 5.624c-.885-.25-1.71-.552-2.424-.922v4.393c0 .196.097.514.625.941.535.433 1.391.869 2.576 1.252 2.36.764 5.71 1.222 9.486 1.222 3.778 0 7.128-.458 9.487-1.222 1.185-.383 2.041-.82 2.576-1.252.528-.427.625-.745.625-.94v-4.394c-.715.37-1.539.673-2.424.922-2.7.76-6.336 1.124-10.264 1.124s-7.564-.364-10.263-1.124m25.576 3.471V7.622c0-2.829-6.856-5.122-15.313-5.122C11.857 2.5 5 4.793 5 7.622v24.756c0 2.829 6.856 5.122 15.313 5.122 8.456 0 15.312-2.293 15.312-5.122zM33 19.134c-.7.393-1.505.726-2.375 1.008-2.708.877-6.358 1.352-10.313 1.352-3.954 0-7.604-.475-10.312-1.352-.87-.282-1.676-.615-2.375-1.008v4.28c0 .196.097.514.625.942.535.432 1.391.868 2.576 1.252 2.36.763 5.71 1.221 9.486 1.221 3.778 0 7.128-.458 9.487-1.221 1.185-.384 2.041-.82 2.576-1.252.528-.428.625-.746.625-.941v-4.28Zm-23 8.904c-.87-.281-1.676-.615-2.375-1.007v5.143c.044.048.116.117.231.208.447.353 1.252.785 2.48 1.195 2.43.813 5.958 1.362 9.976 1.362s7.546-.549 9.977-1.362c1.228-.41 2.033-.842 2.48-1.195a2 2 0 0 0 .231-.208v-5.143c-.7.392-1.505.726-2.375 1.007-2.708.877-6.358 1.352-10.313 1.352-3.954 0-7.604-.475-10.312-1.352m23.06 4.06-.01.016zm-25.495 0 .01.016zm3.997-15.726c.725 0 1.313-.573 1.313-1.28s-.588-1.281-1.313-1.281c-.724 0-1.312.573-1.312 1.28s.588 1.281 1.313 1.281Zm1.313 6.83c0 .706-.588 1.28-1.313 1.28-.724 0-1.312-.574-1.312-1.28 0-.708.588-1.281 1.313-1.281.724 0 1.312.573 1.312 1.28Zm-1.313 9.176c.725 0 1.313-.573 1.313-1.28s-.588-1.28-1.313-1.28c-.724 0-1.312.572-1.312 1.28 0 .707.588 1.28 1.313 1.28Z"
              clipRule="evenodd"
            />
          </svg>
          R2
        </div>
      </div>
    </div>
  );
}

function HeroPromo({ signedIn }: { signedIn: boolean }) {
  const tryHref = signedIn ? "/dashboard" : "/login";
  return (
    <section className="overflow-hidden rounded-[14px] border border-border bg-card md:flex md:h-[286px]">
      <div className="flex flex-1 flex-col justify-center px-6 py-7 md:px-8">
        <h1 className="text-[28px] leading-[34px] font-semibold tracking-[-0.043em] md:text-[34px] md:leading-[39px]">
          Your engineering tools,
          <br />
          in one workspace.
        </h1>
        <p className="mt-3.5 mb-6 text-[15px] leading-[25px] tracking-[-0.012em] text-muted-foreground">
          Bring{" "}
          <span className="inline-flex items-center gap-1.5 font-medium whitespace-nowrap text-foreground">
            <FileKindGlyph kind="notes" className="size-[18px]" />
            Markdown
          </span>
          ,{" "}
          <span className="inline-flex items-center gap-1.5 font-medium whitespace-nowrap text-foreground">
            <FileKindGlyph kind="excalidraw" className="size-[18px]" />
            Excalidraw
          </span>
          , and{" "}
          <span className="inline-flex items-center gap-1.5 font-medium whitespace-nowrap text-foreground">
            <FileKindGlyph kind="drawio" className="size-[18px]" />
            draw.io
          </span>{" "}
          together.
          <br className="hidden sm:block" /> Use Notable for free or self-host on Cloudflare
          Workers.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="lg"
            nativeButton={false}
            render={<Link to={tryHref} />}
            className="text-white dark:text-[#252525]"
          >
            Try free
          </Button>
          <Button
            size="lg"
            variant="outline"
            nativeButton={false}
            render={<a href="https://github.com/satryaputra/notable" />}
            className="relative pl-9"
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 32 32"
              className="absolute left-3 size-4"
              fill="#24292e"
            >
              <path
                fillRule="evenodd"
                clipRule="evenodd"
                d="M16 0C7.16 0 0 7.16 0 16C0 23.08 4.58 29.06 10.94 31.18C11.74 31.32 12.04 30.84 12.04 30.42C12.04 30.04 12.02 28.78 12.02 27.44C8 28.18 6.96 26.46 6.64 25.56C6.46 25.1 5.68 23.68 5 23.3C4.44 23 3.64 22.26 4.98 22.24C6.24 22.22 7.14 23.4 7.44 23.88C8.88 26.3 11.18 25.62 12.1 25.2C12.24 24.16 12.66 23.46 13.12 23.06C9.56 22.66 5.84 21.28 5.84 15.16C5.84 13.42 6.46 11.98 7.48 10.86C7.32 10.46 6.76 8.82 7.64 6.62C7.64 6.62 8.98 6.2 12.04 8.26C13.32 7.9 14.68 7.72 16.04 7.72C17.4 7.72 18.76 7.9 20.04 8.26C23.1 6.18 24.44 6.62 24.44 6.62C25.32 8.82 24.76 10.46 24.6 10.86C25.62 11.98 26.24 13.4 26.24 15.16C26.24 21.3 22.5 22.66 18.94 23.06C19.52 23.56 20.02 24.52 20.02 26.02C20.02 28.16 20 29.88 20 30.42C20 30.84 20.3 31.34 21.1 31.18C27.42 29.06 32 23.06 32 16C32 7.16 24.84 0 16 0V0Z"
              />
            </svg>
            Self hosted
          </Button>
          <Button
            size="lg"
            variant="ghost"
            nativeButton={false}
            render={<a href="#architecture" />}
            className="pr-2.5"
          >
            View architecture
            <HugeiconsIcon icon={ArrowRight01Icon} strokeWidth={1.9} className="size-4" />
          </Button>
        </div>
      </div>
      <ArchitectureDiagram />
    </section>
  );
}

function LayoutToggle({ view, onView }: { view: PublicView; onView: (view: PublicView) => void }) {
  return (
    <fieldset className="inline-flex h-[34px] items-center rounded-[10px] border border-border bg-card p-[3px]">
      <legend className="sr-only">Collection layout</legend>
      <button
        type="button"
        aria-label="Grid view"
        aria-pressed={view === "grid"}
        aria-current={view === "grid" ? "page" : undefined}
        onClick={() => onView("grid")}
        className={cn(
          "grid h-7 w-8 place-items-center rounded-lg transition-colors",
          view === "grid"
            ? "bg-muted text-foreground shadow-xs"
            : "text-muted-foreground hover:bg-accent/60",
        )}
      >
        <HugeiconsIcon icon={Grid2x2Icon} strokeWidth={1.8} className="size-4" />
      </button>
      <button
        type="button"
        aria-label="List view"
        aria-pressed={view === "list"}
        aria-current={view === "list" ? "page" : undefined}
        onClick={() => onView("list")}
        className={cn(
          "grid h-7 w-8 place-items-center rounded-lg transition-colors",
          view === "list"
            ? "bg-muted text-foreground shadow-xs"
            : "text-muted-foreground hover:bg-accent/60",
        )}
      >
        <HugeiconsIcon icon={ListViewIcon} strokeWidth={1.8} className="size-4" />
      </button>
    </fieldset>
  );
}

function ItemIcon({
  item,
  index,
  size,
}: {
  item: PublicProfileItem;
  index: number;
  size: "sm" | "md";
}) {
  if (item.type === "folder") {
    const accent = index === 0;
    return (
      <ProjectIcon
        size={size}
        color={accent ? "violet" : "slate"}
        icon={accent ? "server" : "folder"}
      />
    );
  }
  return (
    <FileKindGlyph
      kind={item.kind as never}
      className={size === "sm" ? "size-6 rounded-md" : "size-5"}
    />
  );
}

function PublicCollection({
  items,
  view,
  itemHref,
}: {
  items: PublicProfileItem[];
  view: PublicView;
  itemHref: (slug: string) => string;
}) {
  if (items.length === 0) {
    return <p className="py-12 text-muted-foreground">No public files yet.</p>;
  }
  const folders = items.filter((item) => item.type === "folder");
  const files = items.filter((item) => item.type === "file");

  if (view === "list") {
    return (
      <div className="overflow-hidden rounded-[14px] border border-border bg-card">
        <table className="w-full text-left text-[13px]">
          <thead>
            <tr className="h-10 bg-sidebar text-xs text-muted-foreground">
              <th className="pl-3 font-normal sm:pl-4">Name</th>
              <th className="w-[104px] pr-3 text-right font-normal sm:pr-4">Modified</th>
              <th className="hidden w-[80px] pr-4 text-right font-normal sm:table-cell">Size</th>
            </tr>
          </thead>
          <tbody>
            {items.map((item, index) => (
              <tr key={item.slug} className="h-12 border-t border-border">
                <td className="pl-3 sm:pl-4">
                  <Link
                    to={itemHref(item.slug)}
                    className="flex items-center gap-3 font-medium hover:underline hover:underline-offset-4"
                  >
                    <ItemIcon item={item} index={index} size="sm" />
                    <span className="truncate">{item.name}</span>
                  </Link>
                </td>
                <td className="pr-3 text-right text-muted-foreground sm:pr-4">
                  {relTime(item.updatedAt)}
                </td>
                <td className="hidden pr-4 text-right text-muted-foreground tabular-nums sm:table-cell">
                  {item.type === "folder"
                    ? `${item.itemCount ?? 0} ${(item.itemCount ?? 0) === 1 ? "item" : "items"}`
                    : formatBytes(item.sizeBytes ?? 0)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      {folders.length > 0 ? (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {folders.map((item, index) => (
            <Link
              key={item.slug}
              to={itemHref(item.slug)}
              className="flex h-[58px] items-center gap-3 rounded-[14px] border border-border bg-card px-3 transition-colors hover:border-input hover:bg-accent/30"
            >
              <ItemIcon item={item} index={index} size="md" />
              <div className="min-w-0">
                <div className="truncate text-[13.5px] leading-[19px] font-medium tracking-[-0.015em]">
                  {item.name}
                </div>
                <div className="text-xs text-muted-foreground">
                  {item.itemCount ?? 0} {(item.itemCount ?? 0) === 1 ? "item" : "items"}
                </div>
              </div>
            </Link>
          ))}
        </div>
      ) : null}
      {files.length > 0 ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {files.map((item) => (
            <Link
              key={item.slug}
              to={itemHref(item.slug)}
              className="flex flex-col overflow-hidden rounded-[14px] border border-border bg-card transition-colors hover:border-input"
            >
              <div className="grid aspect-[16/10] place-items-center border-b border-border bg-sidebar">
                {item.previewUrl ? (
                  <img src={item.previewUrl} alt="" className="size-full object-cover" />
                ) : (
                  <FileKindGlyph kind={item.kind as never} className="size-12 rounded-2xl" />
                )}
              </div>
              <div className="flex items-start gap-2 p-3">
                <FileKindGlyph kind={item.kind as never} className="mt-0.5 size-5 shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13.5px] leading-[19px] font-medium tracking-[-0.015em]">
                    {item.name}
                  </div>
                  <div className="mt-0.5 flex items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span className="truncate">{kindLabel(item.kind as never)}</span>
                    <span className="shrink-0">{relTime(item.updatedAt)}</span>
                  </div>
                </div>
              </div>
            </Link>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function PublicProfilePage({ ownerHome = false }: { ownerHome?: boolean }) {
  const params = useParams<{ username: string; slug: string }>();
  const [search, setSearch] = useSearchParams();
  const me = useMe();
  const username = ownerHome ? null : (params.username ?? null);
  const view: PublicView = search.get("view") === "list" ? "list" : "grid";
  const profile = useQuery({
    queryKey: ["public-profile", username ?? "owner-home"],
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
  const itemHref = (slug: string) =>
    `/${data.username}/${slug}${view === "list" ? "?view=list" : ""}`;
  const setView = (next: PublicView) => {
    const params = new URLSearchParams(search);
    if (next === "list") params.set("view", "list");
    else params.delete("view");
    setSearch(params);
  };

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
      <main className="mx-auto w-[min(1056px,calc(100%-32px))] flex-1 pt-3.5">
        <HeroPromo signedIn={signedIn} />
        <div className="mt-9 mb-4 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <img src={data.avatarUrl} alt="" className="size-[34px] rounded-full object-cover" />
            <h2 className="text-xl font-semibold tracking-[-0.024em]">
              {data.username}&apos;s public files
            </h2>
          </div>
          <LayoutToggle view={view} onView={setView} />
        </div>
        <PublicCollection items={data.items} view={view} itemHref={itemHref} />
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

function PublicPublishedItemPage({ username, slug }: { username: string; slug: string }) {
  const me = useMe();
  const theme = useTheme();
  const [search, setSearch] = useSearchParams();
  const view: PublicView = search.get("view") === "list" ? "list" : "grid";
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
        type: "file" | "folder";
        slug: string;
        canonicalPath: string;
        allowDownload: boolean;
        updatedAt: number;
        markdownHtml: string | null;
        markdownSource: string | null;
        whiteboard: PublicWhiteboardScene | null;
        diagramXml: string | null;
        breadcrumbs: Array<{ name: string; slug: string }>;
        items: PublicProfileItem[];
        parentPath: string | null;
        mime: string | null;
        sizeBytes: number | null;
        siteEntry: string | null;
      };
    },
    retry: false,
  });

  const [failedSite, setFailedSite] = useState<string | null>(null);
  const siteKey = `${username}/${slug}`;
  useEffect(() => {
    if (item.data?.kind !== "static-site") return;
    let cancelled = false;
    setFailedSite(null);
    void (async () => {
      try {
        const resp = await fetch(
          `/api/public/${encodeURIComponent(username)}/${encodeURIComponent(slug)}/render-session`,
          { method: "POST", credentials: "include" },
        );
        if (!resp.ok) throw new ApiError(resp.status, "This page is unavailable");
        const session = (await resp.json()) as { prefix: string; entry: string };
        if (cancelled) return;
        const entry = session.entry
          .split("/")
          .filter(Boolean)
          .map((segment) => encodeURIComponent(segment))
          .join("/");
        window.location.replace(`${session.prefix}${entry}`);
      } catch {
        if (!cancelled) setFailedSite(`${username}/${slug}`);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [item.data?.kind, slug, username]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      if (!mod || !event.shiftKey || event.altKey || event.code !== "KeyS") return;
      event.preventDefault();
      if (item.data?.kind === "file") {
        if (!item.data.allowDownload) {
          toast.error("Downloads are disabled for this file");
          return;
        }
        void fetch(
          `/api/public/${encodeURIComponent(username)}/files/${encodeURIComponent(slug)}/download`,
        ).then((resp) => {
          if (resp.status === 403) {
            toast.error("Downloads are disabled for this file");
            return;
          }
          if (!resp.ok) {
            toast.error("This page is unavailable");
            return;
          }
          window.location.href = `/api/public/${encodeURIComponent(username)}/files/${encodeURIComponent(slug)}/download`;
        }).catch(() => {
          toast.error("Could not verify download permissions. Please try again.");
        });
        return;
      }
      void fetch(`/api/public/${encodeURIComponent(username)}/items/${encodeURIComponent(slug)}`, {
        credentials: "include",
        cache: "no-store",
      })
        .then(async (resp) => {
          if (!resp.ok) {
            toast.error("This page is unavailable");
            return;
          }
          const latest = (await resp.json()) as {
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
          if (latest.kind === "excalidraw" || latest.kind === "drawio") {
            window.location.href = `/api/public/${encodeURIComponent(username)}/items/${encodeURIComponent(slug)}/download`;
            return;
          }
          toast.error("Downloads are disabled for this item");
        })
        .catch(() => {
          toast.error("Could not verify download permissions. Please try again.");
        });
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [item.data, slug, username]);

  if (item.isPending) {
    return (
      <div className="grid min-h-dvh place-items-center bg-background text-muted-foreground">
        Loading…
      </div>
    );
  }
  if (item.isError || !item.data || (item.data.kind === "static-site" && failedSite === siteKey)) {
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
  const downloadHref =
    item.data.allowDownload && item.data.kind === "notes"
      ? `/api/public/${encodeURIComponent(item.data.username)}/notes/${encodeURIComponent(slug)}/download`
      : item.data.allowDownload && (item.data.kind === "excalidraw" || item.data.kind === "drawio")
        ? `/api/public/${encodeURIComponent(item.data.username)}/items/${encodeURIComponent(slug)}/download`
        : item.data.allowDownload && item.data.kind === "file"
          ? `/api/public/${encodeURIComponent(item.data.username)}/files/${encodeURIComponent(slug)}/download`
          : null;
  const rawHref = `/api/public/${encodeURIComponent(item.data.username)}/files/${encodeURIComponent(slug)}/raw`;
  const itemHref = (childSlug: string) =>
    `/${item.data.username}/${childSlug}${view === "list" ? "?view=list" : ""}`;
  const setView = (next: PublicView) => {
    const params = new URLSearchParams(search);
    if (next === "list") params.set("view", "list");
    else params.delete("view");
    setSearch(params);
  };

  if (item.data.kind === "static-site") {
    return (
      <div className="grid min-h-dvh place-items-center bg-background text-muted-foreground">
        Opening site…
      </div>
    );
  }
  return (
    <div className="flex min-h-dvh flex-col bg-background text-foreground">
      <div className="mx-auto flex h-20 w-[min(1056px,calc(100%-32px))] items-center justify-between gap-4">
        <Link to="/" aria-label="Notable home">
          <NotableLogo />
        </Link>
        <div className="flex items-center gap-3">
          <Link
            to={`/${item.data.username}${view === "list" ? "?view=list" : ""}`}
            className="flex items-center gap-2 text-sm font-medium"
          >
            <img src={item.data.avatarUrl} alt="" className="size-7 rounded-full object-cover" />
            {item.data.username}
          </Link>
          {item.data.parentPath ? (
            <Link
              to={`${item.data.parentPath}${view === "list" ? "?view=list" : ""}`}
              className="text-sm font-medium"
            >
              Back
            </Link>
          ) : null}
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
          {downloadHref ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                void fetch(downloadHref).then((resp) => {
                  if (resp.status === 403) {
                    toast.error(
                      item.data?.kind === "file"
                        ? "Downloads are disabled for this file"
                        : "Downloads are disabled for this Note",
                    );
                    return;
                  }
                  if (!resp.ok) {
                    toast.error("This page is unavailable");
                    return;
                  }
                  window.location.href = downloadHref;
                });
              }}
            >
              Download
            </Button>
          ) : null}
          <Link to={signedIn ? "/dashboard" : "/login"} className="text-sm font-medium">
            {signedIn ? "Dashboard" : "Sign in"}
          </Link>
        </div>
      </div>
      <main
        className={
          item.data.kind === "file"
            ? "flex min-h-0 flex-1 flex-col"
            : "mx-auto w-[min(1056px,calc(100%-32px))] flex-1 py-8"
        }
      >
        {(item.data.breadcrumbs ?? []).length > 0 ? (
          <nav aria-label="Folder" className="mb-4 text-sm text-muted-foreground">
            {item.data.breadcrumbs.map((crumb, index) => (
              <span key={crumb.slug}>
                {index > 0 ? " / " : null}
                <Link to={itemHref(crumb.slug)}>{crumb.name}</Link>
              </span>
            ))}
          </nav>
        ) : null}
        {item.data.kind === "excalidraw" || item.data.kind === "drawio" ? (
          <div className="relative flex h-[calc(100dvh-110px)] min-h-[420px] flex-col">
            <div className="pb-3">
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
        ) : item.data.type === "folder" ? (
          <div>
            <div className="mb-4 flex items-center justify-between gap-3">
              <h1 className="text-3xl font-semibold">{item.data.name}</h1>
              <LayoutToggle view={view} onView={setView} />
            </div>
            <PublicCollection items={item.data.items ?? []} view={view} itemHref={itemHref} />
          </div>
        ) : item.data.kind === "file" ? (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="mx-auto w-[min(1056px,calc(100%-32px))] py-6">
              <h1 className="text-3xl font-semibold">{item.data.name}</h1>
              <p className="mt-2 text-sm text-muted-foreground">
                {kindLabel(item.data.kind as never)} · Updated {relTime(item.data.updatedAt)}
              </p>
            </div>
            <div className="h-[70vh] shrink-0">
              <FileViewer
                name={item.data.name}
                mime={item.data.mime}
                sizeBytes={item.data.sizeBytes}
                rawUrl={rawHref}
                downloadUrl={downloadHref}
                onDownload={() => {
                  if (!downloadHref) return;
                  void fetch(downloadHref).then((resp) => {
                    if (resp.status === 403) {
                      toast.error("Downloads are disabled for this file");
                      return;
                    }
                    if (!resp.ok) {
                      toast.error("This page is unavailable");
                      return;
                    }
                    window.location.href = downloadHref;
                  });
                }}
              />
            </div>
          </div>
          </div>
        ) : (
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
        )}
      </main>
    </div>
  );
}
