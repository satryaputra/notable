import {
  Grid2x2Icon,
  ListViewIcon,
  Moon02Icon,
  PencilEdit02Icon,
  Sun03Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { clearSsrLanding, hasSsrLanding } from "@/app/ssrLanding";
import { FileKindGlyph } from "@/components/icons/file-kind-icons";
import { GitHubLogo } from "@/components/icons/GitHubLogo";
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
import { canDuplicatePublicFile, duplicatePublicFile } from "./publicDuplicate";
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

/** Reads only escaped public fields from the inert SSR bootstrap script. */
function readSsrProfile(): PublicProfilePayload | undefined {
  if (typeof document === "undefined") return undefined;
  const raw = document.getElementById("ssr-profile")?.textContent;
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return undefined;
    const value = parsed as Record<string, unknown>;
    if (typeof value.username !== "string" || !Array.isArray(value.items)) return undefined;
    const items: PublicProfileItem[] = [];
    for (const entry of value.items) {
      if (!entry || typeof entry !== "object") continue;
      const item = entry as Record<string, unknown>;
      if (
        (item.type !== "file" && item.type !== "folder") ||
        typeof item.name !== "string" ||
        typeof item.slug !== "string" ||
        typeof item.kind !== "string" ||
        typeof item.updatedAt !== "number"
      ) {
        continue;
      }
      items.push({
        type: item.type,
        name: item.name,
        slug: item.slug,
        kind: item.kind,
        sizeBytes: typeof item.sizeBytes === "number" ? item.sizeBytes : null,
        itemCount: typeof item.itemCount === "number" ? item.itemCount : null,
        updatedAt: item.updatedAt,
        previewUrl: typeof item.previewUrl === "string" ? item.previewUrl : null,
      });
    }
    return {
      username: value.username,
      avatarUrl: typeof value.avatarUrl === "string" ? value.avatarUrl : "",
      canonicalPath: typeof value.canonicalPath === "string" ? value.canonicalPath : "/",
      items,
    };
  } catch {
    return undefined;
  }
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
      className="relative flex items-center justify-center border-t border-border bg-sidebar px-4 py-6 lg:h-[286px] lg:w-[492px] lg:border-t-0 lg:border-l lg:px-6"
      style={{
        backgroundImage: "radial-gradient(circle, var(--input) 0.9px, transparent 1px)",
        backgroundSize: "14px 14px",
        backgroundPosition: "center",
      }}
    >
      <div className="w-full max-w-[468px]">
        {/* The outer stroke starts at y = 16 - 1.1 / 2 in the 468-wide SVG. */}
        <div
          className="ml-[25.2%] w-[21.4%]"
          style={{ marginBottom: "calc(8px - 100% * 15.45 / 468)" }}
        >
          <CloudflareWordmark className="block h-auto w-full" />
        </div>
        <div
          role="img"
          aria-label="Notable runs on Cloudflare Workers. D1 indexes files and R2 stores their contents."
          className="@container relative aspect-[468/204] w-full font-semibold tracking-[-0.018em] text-foreground"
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
    </div>
  );
}

function HeroPromo({ tryHref }: { tryHref: string | null }) {
  return (
    <section className="overflow-hidden rounded-[14px] border border-border bg-card lg:flex lg:h-[286px]">
      <div className="flex flex-1 flex-col justify-center px-6 py-7 lg:px-8 lg:py-6">
        <h1 className="text-[28px] leading-[34px] font-semibold tracking-[-0.043em] lg:text-[34px] lg:leading-[39px]">
          Your engineering tools,
          <br />
          in one workspace.
        </h1>
        <p className="mt-3.5 mb-6 text-[15px] leading-[25px] tracking-[-0.012em] text-muted-foreground lg:text-[16px] lg:leading-[25px]">
          Bring{" "}
          <span className="font-medium whitespace-nowrap text-foreground">
            <svg
              aria-hidden="true"
              xmlns="http://www.w3.org/2000/svg"
              width="21"
              height="14"
              viewBox="0 0 208 128"
              className="relative -top-px mr-[5px] inline-block align-middle"
            >
              <g fill="currentColor">
                <path
                  clipRule="evenodd"
                  d="m15 10c-2.7614 0-5 2.2386-5 5v98c0 2.761 2.2386 5 5 5h178c2.761 0 5-2.239 5-5v-98c0-2.7614-2.239-5-5-5zm-15 5c0-8.28427 6.71573-15 15-15h178c8.284 0 15 6.71573 15 15v98c0 8.284-6.716 15-15 15h-178c-8.28427 0-15-6.716-15-15z"
                  fillRule="evenodd"
                />
                <path d="m30 98v-68h20l20 25 20-25h20v68h-20v-39l-20 25-20-25v39zm125 0-30-33h20v-35h20v35h20z" />
              </g>
            </svg>
            Markdown
          </span>
          ,{" "}
          <span className="font-medium whitespace-nowrap text-foreground">
            <svg
              aria-hidden="true"
              xmlns="http://www.w3.org/2000/svg"
              width="18"
              height="18"
              viewBox="0 0 107 101"
              className="relative -top-px mr-[5px] inline-block align-middle"
            >
              <path
                style={{ fill: "none" }}
                d="M24 17h121v121H24z"
                transform="matrix(.8843 0 0 .83471 -21.223 -14.19)"
              />
              <path
                d="M119.81 105.98a.549.549 0 0 0-.53-.12c-4.19-6.19-9.52-12.06-14.68-17.73l-.85-.93c0-.11-.05-.21-.12-.3a.548.548 0 0 0-.34-.2l-.17-.18-.12-.09c-.15-.32-.53-.56-.95-.35-1.58.81-3 1.97-4.4 3.04-1.87 1.43-3.7 2.92-5.42 4.52-.7.65-1.39 1.33-1.97 2.09-.28.37-.07.72.27.87-1.22 1.2-2.45 2.45-3.68 3.74-.11.12-.17.28-.16.44.01.16.09.31.22.41l2.16 1.65s.01.03.03.04c3.09 3.05 8.51 7.28 14.25 11.76.85.67 1.71 1.34 2.57 2.01.39.47.76.94 1.12 1.4.19.25.55.3.8.11.13.1.26.21.39.31a.57.57 0 0 0 .8-.1c.07-.09.1-.2.11-.31.04 0 .07.03.1.03.15 0 .31-.06.42-.18l10.18-11.12a.56.56 0 0 0-.04-.8l.01-.01Zm-29.23-3.85c.07.09.14.17.21.25 1.16.98 2.4 2.04 3.66 3.12l-5.12-3.91s-.32-.22-.52-.36c-.11-.08-.21-.16-.31-.24l-.38-.32s.07-.07.1-.11l.35-.35c1.72-1.74 4.67-4.64 6.19-6.06-1.61 1.62-4.87 6.37-4.17 7.98h-.01Zm17.53 13.81-4.22-3.22c-1.65-1.71-3.43-3.4-5.24-5.03 2.28 1.76 4.23 3.25 4.52 3.51 2.21 1.97 2.11 1.61 3.63 2.91l1.83 1.33c-.18.16-.36.33-.53.49l.01.01Zm1.06.81-.08-.06c.16-.13.33-.25.49-.38l-.4.44h-.01ZM42.24 51.45c.14.72.27 1.43.4 2.11.69 3.7 1.33 7.03 2.55 9.56l.48 1.92c.19.73.46 1.64.71 1.83 2.85 2.52 7.22 6.28 11.89 9.82.21.16.5.15.7-.01.01.02.03.03.04.04.11.1.24.15.38.15.16 0 .31-.06.42-.19 5.98-6.65 10.43-12.12 13.6-16.7.2-.25.3-.54.29-.84.2-.24.41-.48.6-.68a.558.558 0 0 0-.1-.86.578.578 0 0 0-.17-.36c-1.39-1.34-2.42-2.31-3.46-3.28-1.84-1.72-3.74-3.5-7.77-7.51-.02-.02-.05-.04-.07-.06a.555.555 0 0 0-.22-.14c-1.11-.39-3.39-.78-6.26-1.28-4.22-.72-10-1.72-15.2-3.27h-.04v-.01s-.02 0-.03.02h-.01l.04-.02s-.31.01-.37.04c-.08.04-.14.09-.19.15-.05.06-.09.12-.47.2-.38.08.08 0 .11 0h-.11v.03c.07.34.05.58.16.97-.02.1.21 1.02.24 1.11l1.83 7.26h.03Zm30.95 6.54s-.03.04-.04.05l-.64-.71c.22.21.44.42.68.66Zm-7.09 9.39s-.07.08-.1.12l-.02-.02c.04-.03.08-.07.13-.1h-.01Zm-7.07 8.47Zm3.02-28.57c.35.35 1.74 1.65 2.06 1.97-1.45-.66-5.06-2.34-6.74-2.88 1.65.29 3.93.66 4.68.91Zm-19.18-2.77c.84 1.44 1.5 6.49 2.16 11.4-.37-1.58-.69-3.12-.99-4.6-.52-2.56-1-4.85-1.67-6.88.14.01.31.03.49.05 0 .01 0 .02.02.03h-.01Zm-.29-1.21c-.23-.02-.44-.04-.62-.05-.02-.04-.03-.08-.04-.12l.66.18v-.01Zm-2.22.45v-.02.02ZM118.9 42.57c.04-.23-1.1-1.24-.74-1.26.85-.04.86-1.35 0-1.31-1.13.06-2.27.32-3.37.53-1.98.37-3.95.78-5.92 1.21-4.39.94-8.77 1.93-13.1 3.11-1.36.37-2.86.7-4.11 1.36-.42.22-.4.67-.17.95-.09.05-.18.08-.28.09-.37.07-.74.13-1.11.19a.566.566 0 0 0-.39.86c-2.32 3.1-4.96 6.44-7.82 9.95-2.81 3.21-5.73 6.63-8.72 10.14-9.41 11.06-20.08 23.6-31.9 34.64-.23.21-.24.57-.03.8.05.06.12.1.19.13-.16.15-.32.3-.48.44-.1.09-.14.2-.16.32-.08.08-.16.17-.23.25-.21.23-.2.59.03.8.23.21.59.2.8-.03.04-.04.08-.09.12-.13a.84.84 0 0 1 1.22 0c.69.74 1.34 1.44 1.95 2.09l-1.38-1.15a.57.57 0 0 0-.8.07c-.2.24-.17.6.07.8l14.82 12.43c.11.09.24.13.37.13.15 0 .29-.06.4-.17l.36-.36a.56.56 0 0 0 .63-.12c20.09-20.18 36.27-35.43 54.8-49.06.17-.12.25-.32.23-.51a.57.57 0 0 0 .48-.39c3.42-10.46 4.08-19.72 4.28-24.27 0-.03.01-.05.02-.07.02-.05.03-.1.04-.14.03-.11.05-.19.05-.19.26-.78.17-1.53-.15-2.15v.02ZM82.98 58.94c.9-1.03 1.79-2.04 2.67-3.02-5.76 7.58-15.3 19.26-28.81 33.14 9.2-10.18 18.47-20.73 26.14-30.12Zm-32.55 52.81-.03-.03c.11.02.19.04.2.04a.47.47 0 0 0-.17 0v-.01Zm6.9 6.42-.05-.04.03-.03c.02 0 .03.02.04.02 0 .02-.02.03-.03.05h.01Zm8.36-7.21 1.38-1.44c.01.01.02.03.03.05-.47.46-.94.93-1.42 1.39h.01Zm2.24-2.21c.26-.3.56-.65.87-1.02.01-.01.02-.03.04-.04 3.29-3.39 6.68-6.82 10.18-10.25.02-.02.05-.04.07-.06.86-.66 1.82-1.39 2.72-2.08-4.52 4.32-9.11 8.78-13.88 13.46v-.01Zm21.65-55.88c-1.86 2.42-3.9 5.56-5.63 8.07-5.46 7.91-23.04 27.28-23.43 27.65-2.71 2.62-10.88 10.46-16.09 15.37-.14.13-.25.24-.34.35a.794.794 0 0 1 .03-1.13c24.82-23.4 39.88-42.89 46-51.38-.13.33-.24.69-.55 1.09l.01-.02Zm16.51 7.1-.01.02c0-.02-.02-.07.01-.02Zm-.91-5.13Zm-5.89 9.45c-2.26-1.31-3.32-3.27-2.71-5.25l.19-.66c.08-.19.17-.38.28-.57.59-.98 1.49-1.85 2.52-2.36.05-.02.1-.03.15-.04a.795.795 0 0 1-.04-.43c.05-.31.25-.58.66-.58.67 0 2.75.62 3.54 1.3.24.19.47.4.68.63.3.35.74.92.96 1.33.13.06.23.62.38.91.14.46.2.93.18 1.4 0 .02 0 .02.01.03-.03.07 0 .37-.04.4-.1.72-.36 1.43-.75 2.05-.04.05-.07.11-.11.16 0 .01-.02.02-.03.04-.3.43-.65.83-1.08 1.13-1.26.89-2.73 1.16-4.2.79a6.33 6.33 0 0 1-.57-.25l-.02-.03Zm16.27-1.63c-.49 2.05-1.09 4.19-1.8 6.38-.03.08-.03.16-.03.23-.1.01-.19.05-.27.11-4.44 3.26-8.73 6.62-12.98 10.11 3.67-3.32 7.39-6.62 11.23-9.95a6.409 6.409 0 0 0 2.11-3.74l.56-3.37.03-.1c.25-.71 1.34-.4 1.17.33h-.02Z"
                style={{ fill: "#6965db", fillRule: "nonzero" }}
                transform="matrix(1 0 0 1 -26.41 -29.49)"
              />
            </svg>
            Excalidraw
          </span>
          , and{" "}
          <span className="font-medium whitespace-nowrap text-foreground">
            <svg
              aria-hidden="true"
              xmlns="http://www.w3.org/2000/svg"
              width="16"
              height="16"
              viewBox="0 0 225 225"
              className="relative -top-px mr-[5px] inline-block align-middle"
            >
              <path
                fill="#F08705"
                d="M225,215.4c0,5.3-4.3,9.6-9.5,9.6l0,0H9.6c-5.3,0-9.6-4.3-9.6-9.5l0,0V9.6C0,4.3,4.3,0,9.5,0l0,0h205.9 c5.3,0,9.6,4.3,9.6,9.5l0,0V215.4z"
              />
              <path
                fill="#DF6C0C"
                d="M225,215.4c0,5.3-4.3,9.6-9.5,9.6l0,0H77.1l-44.8-45.5L60.2,134l82.7-102.7l82.1,84.5V215.4z"
              />
              <path
                fill="#FFFFFF"
                d="M184.6,125.8h-23.7l-25-42.7c5.7-1.2,9.8-6.2,9.7-12V39c0-6.8-5.4-12.3-12.2-12.3h-0.1H91.6 c-6.8,0-12.3,5.4-12.3,12.2V39v32.1c0,5.8,4,10.8,9.7,12l-25,42.7H40.4c-6.8,0-12.3,5.4-12.3,12.2v0.1v32.1 c0,6.8,5.4,12.3,12.2,12.3h0.1h41.7c6.8,0,12.3-5.4,12.3-12.2v-0.1v-32.1c0-6.8-5.4-12.3-12.2-12.3h-0.1h-4l24.8-42.4h19.3 l24.9,42.4H143c-6.8,0-12.3,5.4-12.3,12.2v0.1v32.1c0,6.8,5.4,12.3,12.2,12.3h0.1h41.7c6.8,0,12.3-5.4,12.3-12.2v-0.1v-32.1 c0-6.8-5.4-12.3-12.2-12.3C184.7,125.8,184.7,125.8,184.6,125.8z"
              />
            </svg>
            draw.io
          </span>{" "}
          together.
          <br className="hidden sm:block" /> Use Notable for free or self-host on Cloudflare
          Workers.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          {tryHref ? (
            <Button
              size="lg"
              nativeButton={false}
              render={<Link to={tryHref} />}
              className="text-white dark:text-[#252525]"
            >
              Try free
            </Button>
          ) : (
            <Button
              size="lg"
              disabled
              className="text-white dark:text-[#252525] disabled:opacity-100"
            >
              Try free
            </Button>
          )}
          <Button
            size="lg"
            variant="outline"
            nativeButton={false}
            render={<a href="https://github.com/satryaputra/notable" />}
            className="relative pl-9"
          >
            <GitHubLogo className="absolute left-3 size-4" />
            Self hosted
          </Button>
        </div>
      </div>
      <ArchitectureDiagram />
    </section>
  );
}

function ThemeToggleButton() {
  const { resolved, toggle } = useTheme();
  const label = resolved === "dark" ? "Switch to light theme" : "Switch to dark theme";
  return (
    <Button variant="ghost" size="icon-sm" aria-label={label} title={label} onClick={toggle}>
      <HugeiconsIcon icon={resolved === "dark" ? Sun03Icon : Moon02Icon} strokeWidth={1.9} />
    </Button>
  );
}

function LayoutToggle({ view, onView }: { view: PublicView; onView: (view: PublicView) => void }) {
  const buttonClass =
    "grid h-7 w-8 place-items-center rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-card";
  const selectedClass = "bg-accent text-foreground ring-1 ring-inset ring-ring/60";
  const inactiveClass = "text-muted-foreground hover:bg-accent/40 hover:text-foreground";
  return (
    <fieldset className="inline-flex h-[34px] items-center rounded-[10px] border border-border bg-card p-[3px]">
      <legend className="sr-only">Collection layout</legend>
      <button
        type="button"
        aria-label="Grid view"
        aria-pressed={view === "grid"}
        aria-current={view === "grid" ? "page" : undefined}
        onClick={() => onView("grid")}
        className={cn(buttonClass, view === "grid" ? selectedClass : inactiveClass)}
      >
        <HugeiconsIcon
          icon={Grid2x2Icon}
          strokeWidth={view === "grid" ? 2.4 : 1.7}
          className="size-4"
        />
      </button>
      <button
        type="button"
        aria-label="List view"
        aria-pressed={view === "list"}
        aria-current={view === "list" ? "page" : undefined}
        onClick={() => onView("list")}
        className={cn(buttonClass, view === "list" ? selectedClass : inactiveClass)}
      >
        <HugeiconsIcon
          icon={ListViewIcon}
          strokeWidth={view === "list" ? 2.4 : 1.7}
          className="size-4"
        />
      </button>
    </fieldset>
  );
}

/** Non-interactive placeholders that match the #59 header and card geometry. */
function ProfileHeaderPlaceholder({
  view,
  onView,
}: {
  view: PublicView;
  onView: (view: PublicView) => void;
}) {
  return (
    <div className="mt-9 mb-4 flex flex-col gap-3 sm:mb-[22px] sm:flex-row sm:items-center sm:justify-between">
      <div className="flex w-full min-w-0 items-center gap-3 sm:flex-1" aria-hidden="true">
        <span className="size-[34px] shrink-0 rounded-full bg-muted/70" />
        <span className="h-7 w-[min(260px,calc(100%-46px))] rounded-md bg-muted/70" />
      </div>
      <div className="flex w-full items-center justify-between gap-2 sm:w-auto sm:justify-end">
        <LayoutToggle view={view} onView={onView} />
      </div>
    </div>
  );
}

function CollectionPlaceholder({ view }: { view: PublicView }) {
  const bar = "bg-muted/60";
  if (view === "list") {
    return (
      <div
        aria-hidden="true"
        className="overflow-hidden rounded-[14px] border border-border bg-card"
      >
        <table className="w-full text-left text-[13px] table-fixed">
          <thead>
            <tr className="h-10 bg-sidebar text-xs text-muted-foreground">
              <th className="pl-3 font-normal sm:pl-4">Name</th>
              <th className="w-[116px] font-normal">Modified</th>
              <th className="hidden w-[92px] font-normal sm:table-cell">Size</th>
            </tr>
          </thead>
          <tbody>
            {[0, 1, 2, 3].map((index) => (
              <tr key={index} className="h-12 border-t border-border">
                <td className="pl-3 sm:pl-4">
                  <span className={`inline-block h-[19px] w-3/5 rounded ${bar}`} />
                </td>
                <td>
                  <span className={`inline-block h-3 w-12 rounded ${bar}`} />
                </td>
                <td className="hidden sm:table-cell">
                  <span className={`inline-block h-3 w-10 rounded ${bar}`} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  return (
    <div aria-hidden="true" className="flex flex-col gap-y-6">
      <div className="grid grid-cols-1 items-start gap-x-4 gap-y-6 sm:grid-cols-2 lg:grid-cols-4">
        {[0, 1, 2, 3].map((index) => (
          <div
            key={index}
            className="flex flex-col overflow-hidden rounded-[14px] border border-border bg-card"
          >
            <div className={`aspect-[16/10] border-b border-border ${bar}`} />
            <div className="flex items-start gap-2 p-3">
              <span className={`mt-0.5 size-5 shrink-0 rounded ${bar}`} />
              <div className="min-w-0 flex-1">
                <div className={`h-[19px] w-3/4 rounded ${bar}`} />
                <div className={`mt-1.5 h-3 w-1/2 rounded ${bar}`} />
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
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

  if (view === "list") {
    return (
      <div className="overflow-hidden rounded-[14px] border border-border bg-card">
        <table className="w-full text-left text-[13px] table-fixed">
          <thead>
            <tr className="h-10 bg-sidebar text-xs text-muted-foreground">
              <th className="pl-3 font-normal sm:pl-4">Name</th>
              <th className="w-[116px] font-normal">Modified</th>
              <th className="hidden w-[92px] font-normal sm:table-cell">Size</th>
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
                <td className="text-muted-foreground">{relTime(item.updatedAt)}</td>
                <td className="hidden text-muted-foreground tabular-nums sm:table-cell">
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

  // Contiguous runs of folders and files use separate grids so short folder
  // rows never share a grid row with tall file cards.
  const runs: Array<{
    type: PublicProfileItem["type"];
    start: number;
    items: PublicProfileItem[];
  }> = [];
  items.forEach((item, index) => {
    const last = runs.at(-1);
    if (last && last.type === item.type) last.items.push(item);
    else runs.push({ type: item.type, start: index, items: [item] });
  });

  return (
    <div className="flex flex-col gap-y-6">
      {runs.map((run) => (
        <div
          key={`${run.type}-${run.start}`}
          className="grid grid-cols-1 items-start gap-x-4 gap-y-6 sm:grid-cols-2 lg:grid-cols-4"
        >
          {run.items.map((item, offset) => {
            const index = run.start + offset;
            return item.type === "folder" ? (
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
            ) : (
              <Link
                key={item.slug}
                to={itemHref(item.slug)}
                className="flex flex-col overflow-hidden rounded-[14px] border border-border bg-card transition-colors hover:border-input"
              >
                <div
                  className={cn(
                    "grid aspect-[16/10] place-items-center border-b border-border bg-sidebar",
                    item.previewUrl && "dark:bg-foreground",
                  )}
                >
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
            );
          })}
        </div>
      ))}
    </div>
  );
}

export function PublicProfilePage({ ownerHome = false }: { ownerHome?: boolean }) {
  const params = useParams<{ username: string; slug: string }>();
  const [search, setSearch] = useSearchParams();
  const me = useMe();
  const username = ownerHome ? null : (params.username ?? null);
  const view: PublicView = search.get("view") === "list" ? "list" : "grid";
  const [ssrProfile] = useState(() =>
    ownerHome && hasSsrLanding() ? readSsrProfile() : undefined,
  );
  const profile = useQuery({
    queryKey: ["public-profile", username ?? "owner-home"],
    queryFn: () => fetchPublicProfile(username),
    initialData: ssrProfile,
    staleTime: ssrProfile ? 60_000 : undefined,
    // Incomplete hosted members are redirected to onboarding once the session
    // resolves; do not fire a public profile request for them on the landing.
    enabled: !ownerHome || !me.isPending,
    retry: false,
  });
  // On a guest SSR boot, keep the server-rendered collection visible until
  // React has real profile data (or an inline error) to swap in on one commit.
  const keepSsrForHandoff = useRef(ownerHome && hasSsrLanding());
  useLayoutEffect(() => {
    if (keepSsrForHandoff.current && (profile.data || profile.isError)) {
      clearSsrLanding();
      keepSsrForHandoff.current = false;
    }
  }, [profile.data, profile.isError]);

  if (params.slug) {
    return <PublicPublishedItemPage username={params.username ?? ""} slug={params.slug} />;
  }
  if (keepSsrForHandoff.current && !profile.data && !profile.isError) return null;

  // Only the hosted landing page gets the stable hero + placeholder handoff.
  // Named public profiles keep their unavailable page when a profile is missing.
  if (!ownerHome) {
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
  }

  const data = profile.data;
  const signedIn = Boolean(me.data);
  const sessionPending = me.isPending;
  const isCreator = Boolean(me.data && data && me.data.username === data.username);
  const showSkeleton = ownerHome && profile.isPending;
  const showInlineError = ownerHome && !data && profile.isError;
  const tryHref = sessionPending ? null : signedIn ? "/dashboard" : "/login";
  const itemHref = (slug: string) =>
    `/${data?.username ?? ""}/${slug}${view === "list" ? "?view=list" : ""}`;
  const setView = (next: PublicView) => {
    const params = new URLSearchParams(search);
    if (next === "list") params.set("view", "list");
    else params.delete("view");
    setSearch(params);
  };

  return (
    <div className="flex min-h-dvh flex-col bg-background text-foreground">
      <div className="mx-auto flex h-16 w-[min(1056px,calc(100%-32px))] items-center justify-between md:h-20">
        <Link to="/" aria-label="Notable home">
          <NotableLogo />
        </Link>
        {sessionPending ? (
          <span aria-hidden="true" className="inline-block h-5 w-[72px] rounded bg-muted/70" />
        ) : (
          <div className="flex items-center gap-2">
            <Link to={signedIn ? "/dashboard" : "/login"} className="text-sm font-medium">
              {signedIn ? "Dashboard" : "Sign in"}
            </Link>
            <ThemeToggleButton />
          </div>
        )}
      </div>
      <main
        className="mx-auto w-[min(1056px,calc(100%-32px))] flex-1 pt-3.5"
        aria-busy={showSkeleton || undefined}
      >
        <HeroPromo tryHref={tryHref} />
        {showSkeleton ? (
          <>
            <ProfileHeaderPlaceholder view={view} onView={setView} />
            <p role="status" aria-live="polite" className="sr-only">
              Loading public files…
            </p>
            <CollectionPlaceholder view={view} />
          </>
        ) : showInlineError ? (
          <>
            <ProfileHeaderPlaceholder view={view} onView={setView} />
            <div
              role="alert"
              className="flex flex-wrap items-center gap-3 rounded-[14px] border border-border bg-card px-4 py-6 text-sm text-muted-foreground"
            >
              <span>Could not load public files.</span>
              <Button variant="outline" size="sm" onClick={() => void profile.refetch()}>
                Retry
              </Button>
            </div>
          </>
        ) : data ? (
          <>
            <div className="mt-9 mb-4 flex flex-col gap-3 sm:mb-[22px] sm:flex-row sm:items-center sm:justify-between">
              <div className="flex w-full min-w-0 items-center gap-3 sm:flex-1">
                <img
                  src={data.avatarUrl}
                  alt=""
                  className="size-[34px] shrink-0 rounded-full object-cover"
                />
                <h2 className="min-w-0 text-xl font-semibold tracking-[-0.024em]">
                  <span className="break-words">{data.username}&apos;s</span>{" "}
                  <span className="whitespace-nowrap">public files</span>
                </h2>
              </div>
              <div className="flex w-full items-center justify-between gap-2 sm:w-auto sm:justify-end">
                <LayoutToggle view={view} onView={setView} />
                {isCreator ? (
                  <Link
                    to="/files/public"
                    className="inline-flex h-[34px] items-center gap-1.5 rounded-[10px] border border-border bg-card px-3 text-sm font-medium transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-card"
                  >
                    <HugeiconsIcon
                      icon={PencilEdit02Icon}
                      strokeWidth={1.8}
                      className="size-4 shrink-0"
                      aria-hidden="true"
                    />
                    Edit layout
                  </Link>
                ) : null}
              </div>
            </div>
            <PublicCollection items={data.items} view={view} itemHref={itemHref} />
          </>
        ) : null}
      </main>
      <footer className="mx-auto flex w-[min(1056px,calc(100%-32px))] items-center justify-between pt-6 pb-8 text-[13px] text-muted-foreground">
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
  const navigate = useNavigate();
  const [duplicating, setDuplicating] = useState(false);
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
        )
          .then((resp) => {
            if (resp.status === 403) {
              toast.error("Downloads are disabled for this file");
              return;
            }
            if (!resp.ok) {
              toast.error("This page is unavailable");
              return;
            }
            window.location.href = `/api/public/${encodeURIComponent(username)}/files/${encodeURIComponent(slug)}/download`;
          })
          .catch(() => {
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

  if (item.data.kind === "static-site") {
    return (
      <div className="grid min-h-dvh place-items-center bg-background text-muted-foreground">
        Opening site…
      </div>
    );
  }
  return (
    <div className="flex min-h-dvh flex-col bg-background text-foreground">
      <div className="mx-auto flex min-h-20 w-[min(1056px,calc(100%-32px))] flex-wrap items-center justify-between gap-4 py-3">
        <Link to="/" aria-label="Notable home">
          <NotableLogo />
        </Link>
        <div className="flex flex-wrap items-center gap-3">
          <Link
            to={`/${item.data.username}${view === "list" ? "?view=list" : ""}`}
            className="flex min-w-0 max-w-full items-center gap-2 text-sm font-medium"
          >
            <img
              src={item.data.avatarUrl}
              alt=""
              className="size-7 shrink-0 rounded-full object-cover"
            />
            <span className="min-w-0 break-words">{item.data.username}</span>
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
          <div className="flex items-center gap-2">
            <Link to={signedIn ? "/dashboard" : "/login"} className="text-sm font-medium">
              {signedIn ? "Dashboard" : "Sign in"}
            </Link>
            <ThemeToggleButton />
          </div>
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
            <div className="mb-[22px] flex flex-wrap items-center justify-between gap-3">
              <h1 className="min-w-0 text-3xl font-semibold break-words">{item.data.name}</h1>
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
