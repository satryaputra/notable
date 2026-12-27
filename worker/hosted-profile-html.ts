// Server-rendered hosted profile HTML. Guest chrome only: Sign in and
// Try free never depend on the current session, so shared caches cannot
// leak Dashboard or other member controls.

import type {
  PublicProfile,
  PublicProfileItem,
  PublicProfileView,
  PublicPublishedItem,
} from "./hosted-profile";
import { PUBLIC_UNAVAILABLE, publicProfileJson } from "./hosted-profile";

const KIND_LABELS: Record<string, string> = {
  notes: "Note",
  excalidraw: "Whiteboard",
  drawio: "Diagram",
  "static-site": "HTML site",
  file: "File",
  folder: "Folder",
};

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

function relTime(ms: number, now: number): string {
  const diff = Math.max(0, now - ms);
  const min = 60_000;
  const hour = 60 * min;
  const day = 24 * hour;
  if (diff < min) return "just now";
  if (diff < hour) return `${Math.floor(diff / min)}m ago`;
  if (diff < day) return `${Math.floor(diff / hour)}h ago`;
  if (diff < 2 * day) return "yesterday";
  return new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function kindLabel(kind: string): string {
  return KIND_LABELS[kind] ?? "File";
}

const PAGE_CSS = `
:root{color-scheme:light dark;--bg:#fff;--fg:#1c1c1c;--muted:#666;--border:#e8e8e8;--card:#fff;--sidebar:#f8f8f8;--paper:var(--sidebar);--accent:#eee;--ring:#9a7cdd;--input:#d9d9d9;--ink-top:#363635;--ink-bottom:#252525;--ink-fg:#fff;--folder:#9979d0;--brand:#c7aff8;--tile-violet-bg:#ede9fe;--tile-violet-fg:#6d28d9;--tile-slate-bg:#f3f3f3;--tile-slate-fg:#57534e}
@media (prefers-color-scheme:dark){:root{--bg:#171717;--fg:#f2f2f2;--muted:#b0b0b0;--border:#323232;--card:#202020;--sidebar:#111;--paper:var(--fg);--accent:#303030;--ring:#c1a4f8;--input:#484848;--ink-top:#fff;--ink-bottom:#fafafa;--ink-fg:#252525;--tile-violet-bg:#3b2a58;--tile-violet-fg:#c4b5fd;--tile-slate-bg:#292929;--tile-slate-fg:#d6d3d1}}
.light{color-scheme:light;--bg:#fff;--fg:#1c1c1c;--muted:#666;--border:#e8e8e8;--card:#fff;--sidebar:#f8f8f8;--paper:var(--sidebar);--accent:#eee;--ring:#9a7cdd;--input:#d9d9d9;--ink-top:#363635;--ink-bottom:#252525;--ink-fg:#fff;--tile-violet-bg:#ede9fe;--tile-violet-fg:#6d28d9;--tile-slate-bg:#f3f3f3;--tile-slate-fg:#57534e}
.dark{color-scheme:dark;--bg:#171717;--fg:#f2f2f2;--muted:#b0b0b0;--border:#323232;--card:#202020;--sidebar:#111;--paper:var(--fg);--accent:#303030;--ring:#c1a4f8;--input:#484848;--ink-top:#fff;--ink-bottom:#fafafa;--ink-fg:#252525;--tile-violet-bg:#3b2a58;--tile-violet-fg:#c4b5fd;--tile-slate-bg:#292929;--tile-slate-fg:#d6d3d1}
*{box-sizing:border-box}html{margin:0;font-size:16px}body{margin:0;background:var(--bg);color:var(--fg);font:400 14px/1.45 "Inter Variable",Inter,system-ui,sans-serif}
@layer base{a{color:inherit}}img{max-width:100%}
.wrap{width:min(1056px,calc(100% - 32px));margin:0 auto}
main.wrap{padding-top:14px}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.avatar-skeleton{width:34px;height:34px;flex:none;border-radius:999px;background:var(--accent)}
.heading-skeleton{height:28px;width:min(260px,calc(100% - 46px));border-radius:6px;background:var(--accent)}
.skeleton-bar{background:var(--accent);border-radius:4px}
header.top{height:80px;display:flex;align-items:center;justify-content:space-between}
.logo{display:inline-flex;align-items:center;gap:9px;font-weight:600;letter-spacing:-.055em;font-size:20px;text-decoration:none}
.logo svg{width:28px;height:28px}
.signin{color:var(--fg);font-weight:520;text-decoration:none}
.signin:hover,.foot a:hover{text-decoration:underline;text-underline-offset:4px}
.banner{display:flex;flex-direction:column;align-items:stretch;border:1px solid var(--border);border-radius:14px;overflow:hidden;background:var(--card)}
.banner-copy{flex:1;display:flex;flex-direction:column;justify-content:center;padding:28px 24px}
.banner h1{margin:0;font:600 28px/34px "Inter Variable",Inter,system-ui,sans-serif;letter-spacing:-.043em}
.banner p{margin:14px 0 24px;font-size:15px;line-height:25px;letter-spacing:-.012em;color:var(--muted)}
.banner p br{display:none}
.banner p strong{color:var(--fg);font-weight:520;white-space:nowrap}
.banner p svg{display:inline-block;vertical-align:middle;position:relative;top:-1px;margin-right:5px}
.ctas{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:40px;padding:0 14px;border-radius:8px;border:1px solid transparent;text-decoration:none;font-weight:520}
.btn-ink{background:linear-gradient(var(--ink-top),var(--ink-bottom));color:var(--ink-fg)}
.btn-outline{border-color:var(--input);background:var(--card)}
.btn-ghost{color:var(--fg)}
.diagram{position:relative;width:100%;flex:none;display:flex;align-items:center;justify-content:center;background-color:var(--sidebar);background-image:radial-gradient(circle,var(--input) .9px,transparent 1px);background-size:14px 14px;background-position:center;border-top:1px solid var(--border);padding:24px 16px}
.diagram-inner{width:100%;max-width:468px}
.cf-strip{margin-left:25.2%;width:21.4%;margin-bottom:calc(8px - 100% * 15.45 / 468)}
.cf-strip svg{display:block;width:100%;height:auto}
.flow{position:relative;width:100%;aspect-ratio:468/204;container-type:inline-size;font-weight:570;letter-spacing:-.018em}
.connections{position:absolute;inset:0;width:100%;height:100%;display:block}
.node{position:absolute;display:flex;align-items:center;justify-content:center;gap:1.7cqw;height:26.5%;border:1px solid var(--border);border-radius:3cqw;background:var(--card);font-size:3cqw;font-weight:570;box-shadow:0 2px 3px rgba(20,20,20,.04),0 5px 12px rgba(20,20,20,.035)}
.node svg{display:block;flex:none;height:auto}
.node.app{left:4.7%;top:34.8%;width:13.25%;aspect-ratio:1;padding:2.4cqw}
.node.app svg{width:100%}
.node.workers{left:31%;top:36.8%;width:28.4%}
.node.workers svg{width:6.2cqw;color:#df6808}
.node.d1,.node.r2{left:77.6%;width:17.7%}
.node.d1{top:11.3%}.node.r2{top:62.3%}
.node.d1 svg{width:5.8cqw;color:#6546af}
.node.r2 svg{width:5.4cqw;color:#2176a2}
.identity{display:flex;flex-direction:column;align-items:stretch;margin:36px 0 16px;gap:12px}
.who{display:flex;width:100%;min-width:0;align-items:center;gap:12px}
.who img{width:34px;height:34px;flex:none;border-radius:999px;object-fit:cover;background:var(--sidebar)}
.who h2{min-width:0;margin:0;font:570 20px/28px "Inter Variable",Inter,system-ui,sans-serif;letter-spacing:-.024em}
.who h2 .username{overflow-wrap:break-word}
.who h2 .suffix{white-space:nowrap}
.views{display:inline-flex;height:34px;align-items:center;border:1px solid var(--border);border-radius:10px;padding:3px;background:var(--card)}
.views a{display:grid;place-items:center;width:32px;height:28px;border-radius:8px;text-decoration:none;color:var(--muted);outline:none}
.views a:hover{background:color-mix(in srgb,var(--accent) 40%,transparent);color:var(--fg)}
.views a:focus-visible{outline:2px solid var(--ring);outline-offset:1px}
.views a[aria-current=page]{background:var(--accent);color:var(--fg);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ring) 60%,transparent)}
.views svg{width:16px;height:16px}
.views a[aria-current=page] svg{stroke-width:2.4}
.collections{display:flex;flex-direction:column;gap:24px}
.collection{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));column-gap:16px;row-gap:24px;align-items:start}
.folder-card,.file-card{display:flex;border:1px solid var(--border);border-radius:14px;background:var(--card);text-decoration:none;color:inherit}
.folder-card{height:58px;align-items:center;gap:12px;padding:0 12px}
.folder-card:hover,.file-card:hover{border-color:var(--input)}
.folder-icon{width:36px;height:36px;flex:none;display:grid;place-items:center;border-radius:10px;background:var(--tile-violet-bg);color:var(--tile-violet-fg)}
.folder-icon svg{width:18px;height:18px}
.folder-icon.neutral{background:var(--tile-slate-bg);color:var(--tile-slate-fg)}
.folder-card .name{font-size:13.5px;font-weight:500;letter-spacing:-.015em;line-height:19px}
.file-card{overflow:hidden;flex-direction:column}
.preview{aspect-ratio:16/10;background:var(--sidebar);display:grid;place-items:center;color:var(--muted);border-bottom:1px solid var(--border)}
.preview.preview-paper{background:var(--paper)}
.preview img{width:100%;height:100%;object-fit:cover}
.meta{padding:12px;display:flex;align-items:flex-start;gap:8px}
.meta-lines{min-width:0;flex:1}
.meta .name{font-size:13.5px;font-weight:500;letter-spacing:-.015em;line-height:19px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sub{color:var(--muted);font-size:12px}
.meta-foot{display:flex;justify-content:space-between;gap:8px;margin-top:2px}
.type-icon{width:24px;height:24px;flex:none;display:inline-block;border-radius:6px;background-color:#ffedbe}
.type-icon.notes{background-color:#ffedbe;background-image:url("/create.webp");background-position:0% 0%;background-size:200% 200%}
.type-icon.excalidraw{background-color:#e9d8fa;background-image:url("/create.webp");background-position:100% 0%;background-size:200% 200%}
.type-icon.drawio{background-color:#ffdfc9;background-image:url("/create.webp");background-position:0% 100%;background-size:200% 200%}
.type-icon.static-site{background-color:#c5e6fd;background-image:url("/create.webp");background-position:100% 100%;background-size:200% 200%}
.type-icon.sm{width:20px;height:20px;border-radius:5px}
.type-icon.art-lg{width:48px;height:48px;border-radius:22%}
.type-icon.folder{display:grid;place-items:center;background:var(--tile-slate-bg);color:var(--tile-slate-fg)}
.type-icon.folder.accent{background:var(--tile-violet-bg);color:var(--tile-violet-fg)}
.type-icon svg{width:14px;height:14px}
.list-box{overflow:hidden;border:1px solid var(--border);border-radius:14px;background:var(--card)}
.list{width:100%;border-collapse:collapse}
.list thead tr{height:40px;background:var(--sidebar)}
.list th{color:var(--muted);font-size:12px;font-weight:400;padding:0 16px}
.list th:first-child{text-align:left}
.list th.modified,.list td.modified{width:116px;text-align:left;padding-left:0;padding-right:12px}
.list th.size,.list td.size{width:92px;text-align:left;padding-left:0;padding-right:0}
.list tbody tr{height:48px;border-top:1px solid var(--border)}
.list td{padding:0 16px;font-size:13px}
.list td a{display:flex;align-items:center;gap:12px;font-weight:500;text-decoration:none}
.list td a:hover{text-decoration:underline;text-underline-offset:4px}
.list td.modified,.list td.size{color:var(--muted)}
.empty{padding:48px 8px;color:var(--muted)}
footer.foot{display:flex;justify-content:space-between;gap:12px;padding:24px 0 32px;color:var(--muted);font-size:13px}
footer.foot a{font-weight:500;color:var(--fg)}
.unavailable{min-height:100dvh;display:grid;place-items:center;padding:24px;text-align:center}
article{max-width:72ch}article h1{font-size:32px;line-height:1.2;margin:0 0 8px}
article p,article li{font-size:16px;line-height:1.65}article img{display:block;margin:16px 0;border-radius:10px}
.canvas-shell{min-height:60dvh;border:1px solid var(--border);border-radius:14px;padding:16px;background:var(--sidebar)}
article pre{overflow:auto;padding:12px 14px;border:1px solid var(--border);border-radius:10px;background:var(--sidebar)}
article code{font-family:ui-monospace,Menlo,monospace;font-size:13px}
@media (max-width:1023px){
  .collection{grid-template-columns:repeat(2,minmax(0,1fr))}
}
@media (max-width:767px){
  header.top{height:64px}
}
@media (min-width:640px){
  .btn{height:36px}
  .banner p br{display:inline}
  .identity{flex-direction:row;align-items:center;justify-content:space-between;margin-bottom:22px}
}
@media (min-width:1024px){
  .banner{flex-direction:row;height:286px}
  .banner-copy{padding:24px 32px}
  .banner h1{font-size:34px;line-height:39px}
  .banner p{font-size:16px;line-height:25px}
  .diagram{width:492px;border-left:1px solid var(--border);border-top:0;padding:24px}
}
@media (max-width:639px){
  .collection{grid-template-columns:minmax(0,1fr)}
  .list th.size,.list td.size{display:none}
  .list th,.list td{padding-left:12px}
  .list td a{gap:10px}
}
`;

const LOGO = `<svg viewBox="0 0 100 100" aria-hidden="true"><rect x="12" y="20" width="80" height="53" rx="8" fill="currentColor"/><rect x="16" y="5" width="68" height="58" rx="7.5" fill="#c7aff8"/><path fill="currentColor" d="M2 32A9 9 0 0 1 11 23H33C42 23 41 33.5 50 33.5H89A9 9 0 0 1 98 43L94 86A10 10 0 0 1 84 95H16A10 10 0 0 1 6 86Z"/><path d="M25 57 C29 51 39 36 41 45 C42 49 39 63 37 70 C44 54 58 34 62 42 C66 50 51 81 76 61" fill="none" stroke="#fff" stroke-width="5.9" stroke-linejoin="round" stroke-linecap="round" transform="translate(0 10)"/></svg>`;

const FOLDER_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg>`;

const SERVER_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/></svg>`;

const GRID_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><rect x="14" y="14" width="6" height="6" rx="1"/></svg>`;

const LIST_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01"/></svg>`;

const MARKDOWN_MARK = `<svg xmlns="http://www.w3.org/2000/svg" aria-hidden="true" width="21" height="14" viewBox="0 0 208 128"><g fill="currentColor"><path clip-rule="evenodd" d="m15 10c-2.7614 0-5 2.2386-5 5v98c0 2.761 2.2386 5 5 5h178c2.761 0 5-2.239 5-5v-98c0-2.7614-2.239-5-5-5zm-15 5c0-8.28427 6.71573-15 15-15h178c8.284 0 15 6.71573 15 15v98c0 8.284-6.716 15-15 15h-178c-8.28427 0-15-6.716-15-15z" fill-rule="evenodd"/><path d="m30 98v-68h20l20 25 20-25h20v68h-20v-39l-20 25-20-25v39zm125 0-30-33h20v-35h20v35h20z"/></g></svg>`;

const EXCALIDRAW_MARK = `<svg xmlns="http://www.w3.org/2000/svg" aria-hidden="true" width="18" height="18" viewBox="0 0 107 101"><path style="fill:none" d="M24 17h121v121H24z" transform="matrix(.8843 0 0 .83471 -21.223 -14.19)"/><path d="M119.81 105.98a.549.549 0 0 0-.53-.12c-4.19-6.19-9.52-12.06-14.68-17.73l-.85-.93c0-.11-.05-.21-.12-.3a.548.548 0 0 0-.34-.2l-.17-.18-.12-.09c-.15-.32-.53-.56-.95-.35-1.58.81-3 1.97-4.4 3.04-1.87 1.43-3.7 2.92-5.42 4.52-.7.65-1.39 1.33-1.97 2.09-.28.37-.07.72.27.87-1.22 1.2-2.45 2.45-3.68 3.74-.11.12-.17.28-.16.44.01.16.09.31.22.41l2.16 1.65s.01.03.03.04c3.09 3.05 8.51 7.28 14.25 11.76.85.67 1.71 1.34 2.57 2.01.39.47.76.94 1.12 1.4.19.25.55.3.8.11.13.1.26.21.39.31a.57.57 0 0 0 .8-.1c.07-.09.1-.2.11-.31.04 0 .07.03.1.03.15 0 .31-.06.42-.18l10.18-11.12a.56.56 0 0 0-.04-.8l.01-.01Zm-29.23-3.85c.07.09.14.17.21.25 1.16.98 2.4 2.04 3.66 3.12l-5.12-3.91s-.32-.22-.52-.36c-.11-.08-.21-.16-.31-.24l-.38-.32s.07-.07.1-.11l.35-.35c1.72-1.74 4.67-4.64 6.19-6.06-1.61 1.62-4.87 6.37-4.17 7.98h-.01Zm17.53 13.81-4.22-3.22c-1.65-1.71-3.43-3.4-5.24-5.03 2.28 1.76 4.23 3.25 4.52 3.51 2.21 1.97 2.11 1.61 3.63 2.91l1.83 1.33c-.18.16-.36.33-.53.49l.01.01Zm1.06.81-.08-.06c.16-.13.33-.25.49-.38l-.4.44h-.01ZM42.24 51.45c.14.72.27 1.43.4 2.11.69 3.7 1.33 7.03 2.55 9.56l.48 1.92c.19.73.46 1.64.71 1.83 2.85 2.52 7.22 6.28 11.89 9.82.21.16.5.15.7-.01.01.02.03.03.04.04.11.1.24.15.38.15.16 0 .31-.06.42-.19 5.98-6.65 10.43-12.12 13.6-16.7.2-.25.3-.54.29-.84.2-.24.41-.48.6-.68a.558.558 0 0 0-.1-.86.578.578 0 0 0-.17-.36c-1.39-1.34-2.42-2.31-3.46-3.28-1.84-1.72-3.74-3.5-7.77-7.51-.02-.02-.05-.04-.07-.06a.555.555 0 0 0-.22-.14c-1.11-.39-3.39-.78-6.26-1.28-4.22-.72-10-1.72-15.2-3.27h-.04v-.01s-.02 0-.03.02h-.01l.04-.02s-.31.01-.37.04c-.08.04-.14.09-.19.15-.05.06-.09.12-.47.2-.38.08.08 0 .11 0h-.11v.03c.07.34.05.58.16.97-.02.1.21 1.02.24 1.11l1.83 7.26h.03Zm30.95 6.54s-.03.04-.04.05l-.64-.71c.22.21.44.42.68.66Zm-7.09 9.39s-.07.08-.1.12l-.02-.02c.04-.03.08-.07.13-.1h-.01Zm-7.07 8.47Zm3.02-28.57c.35.35 1.74 1.65 2.06 1.97-1.45-.66-5.06-2.34-6.74-2.88 1.65.29 3.93.66 4.68.91Zm-19.18-2.77c.84 1.44 1.5 6.49 2.16 11.4-.37-1.58-.69-3.12-.99-4.6-.52-2.56-1-4.85-1.67-6.88.14.01.31.03.49.05 0 .01 0 .02.02.03h-.01Zm-.29-1.21c-.23-.02-.44-.04-.62-.05-.02-.04-.03-.08-.04-.12l.66.18v-.01Zm-2.22.45v-.02.02ZM118.9 42.57c.04-.23-1.1-1.24-.74-1.26.85-.04.86-1.35 0-1.31-1.13.06-2.27.32-3.37.53-1.98.37-3.95.78-5.92 1.21-4.39.94-8.77 1.93-13.1 3.11-1.36.37-2.86.7-4.11 1.36-.42.22-.4.67-.17.95-.09.05-.18.08-.28.09-.37.07-.74.13-1.11.19a.566.566 0 0 0-.39.86c-2.32 3.1-4.96 6.44-7.82 9.95-2.81 3.21-5.73 6.63-8.72 10.14-9.41 11.06-20.08 23.6-31.9 34.64-.23.21-.24.57-.03.8.05.06.12.1.19.13-.16.15-.32.3-.48.44-.1.09-.14.2-.16.32-.08.08-.16.17-.23.25-.21.23-.2.59.03.8.23.21.59.2.8-.03.04-.04.08-.09.12-.13a.84.84 0 0 1 1.22 0c.69.74 1.34 1.44 1.95 2.09l-1.38-1.15a.57.57 0 0 0-.8.07c-.2.24-.17.6.07.8l14.82 12.43c.11.09.24.13.37.13.15 0 .29-.06.4-.17l.36-.36a.56.56 0 0 0 .63-.12c20.09-20.18 36.27-35.43 54.8-49.06.17-.12.25-.32.23-.51a.57.57 0 0 0 .48-.39c3.42-10.46 4.08-19.72 4.28-24.27 0-.03.01-.05.02-.07.02-.05.03-.1.04-.14.03-.11.05-.19.05-.19.26-.78.17-1.53-.15-2.15v.02ZM82.98 58.94c.9-1.03 1.79-2.04 2.67-3.02-5.76 7.58-15.3 19.26-28.81 33.14 9.2-10.18 18.47-20.73 26.14-30.12Zm-32.55 52.81-.03-.03c.11.02.19.04.2.04a.47.47 0 0 0-.17 0v-.01Zm6.9 6.42-.05-.04.03-.03c.02 0 .03.02.04.02 0 .02-.02.03-.03.05h.01Zm8.36-7.21 1.38-1.44c.01.01.02.03.03.05-.47.46-.94.93-1.42 1.39h.01Zm2.24-2.21c.26-.3.56-.65.87-1.02.01-.01.02-.03.04-.04 3.29-3.39 6.68-6.82 10.18-10.25.02-.02.05-.04.07-.06.86-.66 1.82-1.39 2.72-2.08-4.52 4.32-9.11 8.78-13.88 13.46v-.01Zm21.65-55.88c-1.86 2.42-3.9 5.56-5.63 8.07-5.46 7.91-23.04 27.28-23.43 27.65-2.71 2.62-10.88 10.46-16.09 15.37-.14.13-.25.24-.34.35a.794.794 0 0 1 .03-1.13c24.82-23.4 39.88-42.89 46-51.38-.13.33-.24.69-.55 1.09l.01-.02Zm16.51 7.1-.01.02c0-.02-.02-.07.01-.02Zm-.91-5.13Zm-5.89 9.45c-2.26-1.31-3.32-3.27-2.71-5.25l.19-.66c.08-.19.17-.38.28-.57.59-.98 1.49-1.85 2.52-2.36.05-.02.1-.03.15-.04a.795.795 0 0 1-.04-.43c.05-.31.25-.58.66-.58.67 0 2.75.62 3.54 1.3.24.19.47.4.68.63.3.35.74.92.96 1.33.13.06.23.62.38.91.14.46.2.93.18 1.4 0 .02 0 .02.01.03-.03.07 0 .37-.04.4-.1.72-.36 1.43-.75 2.05-.04.05-.07.11-.11.16 0 .01-.02.02-.03.04-.3.43-.65.83-1.08 1.13-1.26.89-2.73 1.16-4.2.79a6.33 6.33 0 0 1-.57-.25l-.02-.03Zm16.27-1.63c-.49 2.05-1.09 4.19-1.8 6.38-.03.08-.03.16-.03.23-.1.01-.19.05-.27.11-4.44 3.26-8.73 6.62-12.98 10.11 3.67-3.32 7.39-6.62 11.23-9.95a6.409 6.409 0 0 0 2.11-3.74l.56-3.37.03-.1c.25-.71 1.34-.4 1.17.33h-.02Z" style="fill:#6965db;fill-rule:nonzero" transform="matrix(1 0 0 1 -26.41 -29.49)"/></svg>`;

const DRAWIO_MARK = `<svg xmlns="http://www.w3.org/2000/svg" aria-hidden="true" width="16" height="16" viewBox="0 0 225 225"><path fill="#F08705" d="M225,215.4c0,5.3-4.3,9.6-9.5,9.6l0,0H9.6c-5.3,0-9.6-4.3-9.6-9.5l0,0V9.6C0,4.3,4.3,0,9.5,0l0,0h205.9 c5.3,0,9.6,4.3,9.6,9.5l0,0V215.4z"/><path fill="#DF6C0C" d="M225,215.4c0,5.3-4.3,9.6-9.5,9.6l0,0H77.1l-44.8-45.5L60.2,134l82.7-102.7l82.1,84.5V215.4z"/><path fill="#FFFFFF" d="M184.6,125.8h-23.7l-25-42.7c5.7-1.2,9.8-6.2,9.7-12V39c0-6.8-5.4-12.3-12.2-12.3h-0.1H91.6 c-6.8,0-12.3,5.4-12.3,12.2V39v32.1c0,5.8,4,10.8,9.7,12l-25,42.7H40.4c-6.8,0-12.3,5.4-12.3,12.2v0.1v32.1 c0,6.8,5.4,12.3,12.2,12.3h0.1h41.7c6.8,0,12.3-5.4,12.3-12.2v-0.1v-32.1c0-6.8-5.4-12.3-12.2-12.3h-0.1h-4l24.8-42.4h19.3 l24.9,42.4H143c-6.8,0-12.3,5.4-12.3,12.2v0.1v32.1c0,6.8,5.4,12.3,12.2,12.3h0.1h41.7c6.8,0,12.3-5.4,12.3-12.2v-0.1v-32.1 c0-6.8-5.4-12.3-12.2-12.3C184.7,125.8,184.7,125.8,184.6,125.8z"/></svg>`;

const WORKERS_MARK = `<svg xmlns="http://www.w3.org/2000/svg" aria-hidden="true" viewBox="0 0 48 49"><path fill="currentColor" d="m18.63 37.418-9.645-12.9 9.592-12.533-1.852-2.527L5.917 23.595l-.015 1.808 10.86 14.542z"/><path fill="currentColor" d="M21.997 6.503h-3.712l13.387 18.3-13.072 17.7h3.735L35.4 24.81z"/><path fill="currentColor" d="M29.175 6.503h-3.758l13.598 18.082-13.598 17.918h3.765l12.908-17.01v-1.808z"/></svg>`;

const D1_MARK = `<svg xmlns="http://www.w3.org/2000/svg" aria-hidden="true" viewBox="0 0 65 64"><path fill="currentColor" d="m23.6 22.2 3.03 1.75v3.5L23.6 29.2l-3.03-1.75v-3.5zM20.06 49l3.54-3.54L27.14 49l-3.54 3.54zm3.54-14.7c.593 0 1.17.176 1.67.506.493.33.878.798 1.1 1.35a3 3 0 0 1-.65 3.27c-.42.42-.954.705-1.54.821a3 3 0 0 1-1.73-.171 3.04 3.04 0 0 1-1.35-1.1 3 3 0 0 1-.506-1.67c0-.796.316-1.56.879-2.12a3 3 0 0 1 2.12-.879zM10.3 11.2l6.42-4.89 1.21-.37h29l1.19.39 6.61 4.89.82 1.61v38L55 52.21l-4.83 5.11-1.46.63h-31.7l-1.37-.54-5.48-5.11-.64-1.47v-38zm3.21 25.4 4.47 4.94h.056v4h-1.83l-2.7-3v7.39l4.26 4h30l3.7-3.91V42.3l-3.67 3.24h-18.6v-4h17.2l5.19-4.61v-7.44l-3.67 3.25h-18.7v-4h17.2l5.19-4.6v-6.92l-3.67 3.26h-31.6l-2.74-2.8v6.12l4.47 4.94h.056v4h-1.83l-2.7-3zm32.7-26.7h-27.6l-4.07 3.11 3.4 3.48h28.4l4-3.56z"/></svg>`;

const R2_MARK = `<svg xmlns="http://www.w3.org/2000/svg" aria-hidden="true" viewBox="0 0 40 40"><path fill="currentColor" fill-rule="evenodd" d="M30.289 6.423c-2.43-.813-5.958-1.362-9.977-1.362-4.018 0-7.545.549-9.976 1.362-1.228.41-2.033.842-2.48 1.195q-.14.111-.204.18c.052.171.196.395.562.67.524.394 1.372.783 2.563 1.119 2.368.666 5.731 1.023 9.536 1.023s7.167-.357 9.535-1.023c1.191-.336 2.04-.725 2.563-1.119.366-.275.51-.499.562-.67a2 2 0 0 0-.204-.18c-.447-.353-1.252-.784-2.48-1.195m-20.24 5.624c-.885-.25-1.71-.552-2.424-.922v4.393c0 .196.097.514.625.941.535.433 1.391.869 2.576 1.252 2.36.764 5.71 1.222 9.486 1.222 3.778 0 7.128-.458 9.487-1.222 1.185-.383 2.041-.82 2.576-1.252.528-.427.625-.745.625-.94v-4.394c-.715.37-1.539.673-2.424.922-2.7.76-6.336 1.124-10.264 1.124s-7.564-.364-10.263-1.124m25.576 3.471V7.622c0-2.829-6.856-5.122-15.313-5.122C11.857 2.5 5 4.793 5 7.622v24.756c0 2.829 6.856 5.122 15.313 5.122 8.456 0 15.312-2.293 15.312-5.122zM33 19.134c-.7.393-1.505.726-2.375 1.008-2.708.877-6.358 1.352-10.313 1.352-3.954 0-7.604-.475-10.312-1.352-.87-.282-1.676-.615-2.375-1.008v4.28c0 .196.097.514.625.942.535.432 1.391.868 2.576 1.252 2.36.763 5.71 1.221 9.486 1.221 3.778 0 7.128-.458 9.487-1.221 1.185-.384 2.041-.82 2.576-1.252.528-.428.625-.746.625-.941v-4.28Zm-23 8.904c-.87-.281-1.676-.615-2.375-1.007v5.143c.044.048.116.117.231.208.447.353 1.252.785 2.48 1.195 2.43.813 5.958 1.362 9.976 1.362s7.546-.549 9.977-1.362c1.228-.41 2.033-.842 2.48-1.195a2 2 0 0 0 .231-.208v-5.143c-.7.392-1.505.726-2.375 1.007-2.708.877-6.358 1.352-10.313 1.352-3.954 0-7.604-.475-10.312-1.352m23.06 4.06-.01.016zm-25.495 0 .01.016zm3.997-15.726c.725 0 1.313-.573 1.313-1.28s-.588-1.281-1.313-1.281c-.724 0-1.312.573-1.312 1.28s.588 1.281 1.313 1.281Zm1.313 6.83c0 .706-.588 1.28-1.313 1.28-.724 0-1.312-.574-1.312-1.28 0-.708.588-1.281 1.313-1.281.724 0 1.312.573 1.312 1.28Zm-1.313 9.176c.725 0 1.313-.573 1.313-1.28s-.588-1.28-1.313-1.28c-.724 0-1.312.572-1.312 1.28 0 .707.588 1.28 1.313 1.28Z" clip-rule="evenodd"/></svg>`;

const CLOUDFLARE_MARK = `<svg role="img" aria-label="Cloudflare" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 215 26"><g transform="scale(.1666667)" fill="none"><path d="M275.125 68.25C311.507 68.25 341 97.9335 341 134.55C341 141.077 340.063 147.385 338.317 153.343C337.848 154.943 336.363 156 334.706 156H243.056C241.697 156 240.76 154.628 241.247 153.351L242.999 148.76C248.595 134.03 264.56 121.963 279.331 121.256L307.33 119.813C308.826 119.736 310 118.492 310 116.985C310 115.485 308.838 114.245 307.351 114.157L281.059 112.601C266.924 111.877 260.018 99.2932 263.82 86.179L268.195 71.0866C268.64 69.5514 269.971 68.4343 271.557 68.3476C272.738 68.2831 273.928 68.25 275.125 68.25Z" fill="#ff9910"/><path d="M184.062 0C222 0 253.868 26.1297 262.882 61.4824C263.26 62.967 263.142 64.5333 262.601 65.9662L255.383 85.0897C249.787 99.8196 235.406 112.593 219.134 112.593L93.7928 114.043C92.2801 114.061 91.063 115.3 91.0625 116.823C91.0625 118.344 92.2776 119.585 93.789 119.605L217.365 121.248C231.531 121.248 238.406 134.556 234.606 147.671L233.011 153.189C232.53 154.855 231.014 156 229.291 156H3.90889C1.98075 156 0.330745 154.574 0.17634 152.64C0.0594555 151.175 0 149.695 0 148.2C0 119.723 21.6617 96.3403 49.306 93.8266C48.7387 91.2419 48.4375 88.5564 48.4375 85.8C48.4375 65.3379 64.919 48.75 85.25 48.75C93.3413 48.75 100.822 51.3789 106.897 55.8321C117.716 23.3806 148.176 0 184.062 0Z" fill="#ff5f08"/></g><g transform="translate(69 9) scale(.20339)" fill="currentColor"><path d="M77.102 1.1h15.6v42.5h27.1v13.6h-42.7V1.1ZM135.898 29.3v-.1c0-16.1 13-29.2 30.3-29.2s30.1 12.9 30.1 29v.2c0 16.1-13 29.2-30.3 29.2-17.2-.1-30.1-13-30.1-29.1Zm44.6 0v-.1c0-8.1-5.8-15.1-14.4-15.1-8.5 0-14.2 6.9-14.2 15v.2c0 8.1 5.8 15.1 14.3 15.1 8.6-.1 14.3-7 14.3-15.1ZM215.398 32.6V1.1h15.8v31.2c0 8.1 4.1 11.9 10.3 11.9s10.3-3.7 10.3-11.5V1.1h15.8v31.1c0 18.1-10.3 26-26.3 26-15.9.1-25.9-8-25.9-25.6ZM291.398 1.1h21.7c20 0 31.7 11.5 31.7 27.7v.2c0 16.2-11.8 28.2-32 28.2h-21.3l-.1-56.1Zm21.9 42.3c9.3 0 15.5-5.1 15.5-14.2V29c0-9-6.2-14.2-15.5-14.2h-6.3v28.5l6.3.1ZM367.297 1.1h44.9v13.7h-29.4v9.5h26.6v12.9h-26.6v20h-15.5V1.1ZM433.797 1.1h15.5v42.5h27.2v13.6h-42.7V1.1ZM517.097.7h15l23.9 56.5h-16.7l-4.1-10h-21.6l-4 10h-16.3L517.097.7Zm13.7 34.4-6.2-15.9-6.3 15.9h12.5ZM576 1.1h26.5c8.6 0 14.5 2.2 18.3 6.1 3.3 3.2 5 7.5 5 13.1v.2c0 8.6-4.6 14.3-11.5 17.2l13.4 19.6h-18l-11.3-17h-6.8v17h-15.5L576 1.1Zm25.8 27c5.3 0 8.3-2.6 8.3-6.6v-.3c0-4.4-3.2-6.6-8.4-6.6h-10.2v13.5h10.3ZM648.203 1.1h45.1v13.3h-29.7v8.4h26.9v12.3h-26.9V44h30.1v13.2h-45.5V1.1ZM43.1 35.9c-2.2 4.9-6.8 8.4-12.8 8.4-8.5 0-14.3-7.1-14.3-15.1V29c0-8.1 5.7-15 14.2-15 6.4 0 11.3 3.9 13.3 9.3h16.4C57.3 9.9 45.5 0 30.3 0 13 0 0 13.1 0 29.2v.2c0 16.1 12.8 29 30.1 29 14.8 0 26.4-9.6 29.4-22.4l-16.4-.1Z"/></g></svg>`;

function escapeJsonForScript(value: string): string {
  return value
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

/** Only public profile fields, escaped for an inert JSON script element. */
function publicProfileBootstrap(profile: PublicProfile | null): string {
  if (!profile) return "";
  return `<script type="application/json" id="ssr-profile">${escapeJsonForScript(
    JSON.stringify(publicProfileJson(profile)),
  )}</script>`;
}

function documentShell(opts: {
  title: string;
  description: string;
  canonical: string;
  origin: string;
  body: string;
  robots?: string;
  bootstrap?: string;
}): string {
  const ogImage = `${opts.origin}/apple-touch-icon.png`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>${escapeHtml(opts.title)}</title>
  <meta name="description" content="${escapeHtml(opts.description)}"/>
  <link rel="canonical" href="${escapeHtml(opts.canonical)}"/>
  <meta property="og:title" content="${escapeHtml(opts.title)}"/>
  <meta property="og:description" content="${escapeHtml(opts.description)}"/>
  <meta property="og:url" content="${escapeHtml(opts.canonical)}"/>
  <meta property="og:type" content="website"/>
  <meta property="og:image" content="${escapeHtml(ogImage)}"/>
  ${opts.robots ? `<meta name="robots" content="${escapeHtml(opts.robots)}"/>` : ""}
  <link rel="icon" type="image/svg+xml" href="/favicon.svg"/>
  ${opts.bootstrap ?? ""}
  <script>
    (() => {
      try {
        const stored = localStorage.getItem("inkwell:theme");
        const mode = stored === "light" || stored === "dark" || stored === "system" ? stored : "system";
        const resolved = mode === "system"
          ? (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")
          : mode;
        document.documentElement.classList.add(resolved);
      } catch (_) {
        /* localStorage unavailable — ThemeProvider will recover. */
      }
    })();
  </script>
  <style>${PAGE_CSS}</style>
</head>
<body>
${opts.body}
</body>
</html>`;
}

function header(): string {
  return `<div class="wrap"><header class="top"><a class="logo" href="/">${LOGO}<span>Notable</span></a><a class="signin" href="/login">Sign in</a></header></div>`;
}

function banner(): string {
  return `<section class="banner" aria-label="Try Notable">
    <div class="banner-copy">
      <h1>Your engineering tools,<br/>in one workspace.</h1>
      <p>Bring <strong>${MARKDOWN_MARK}Markdown</strong>, <strong>${EXCALIDRAW_MARK}Excalidraw</strong>, and <strong>${DRAWIO_MARK}draw.io</strong> together.<br/> Use Notable for free or self-host on Cloudflare Workers.</p>
      <div class="ctas">
        <a class="btn btn-ink" href="/login">Try free</a>
        <a class="btn btn-outline" href="https://github.com/satryaputra/notable">Self hosted</a>
      </div>
    </div>
    <div class="diagram" id="architecture">
      <div class="diagram-inner">
        <div class="cf-strip">${CLOUDFLARE_MARK}</div>
        <div class="flow" role="img" aria-label="Notable runs on Cloudflare Workers. D1 indexes files and R2 stores their contents.">
          <svg class="connections" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 468 204" fill="none" aria-hidden="true">
            <rect x="118" y="16" width="344" height="182" rx="20" stroke="color-mix(in srgb,currentColor 30%,transparent)" stroke-width="1.1" stroke-dasharray="5 5"/>
            <g stroke="var(--folder)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <path d="M84 102H144 M138 97L144 102L138 107"/>
              <path d="M278 102H302 M302 102Q316 102 316 88V64Q316 50 330 50H362 M356 45L362 50L356 55 M302 102Q316 102 316 116V140Q316 154 330 154H362 M356 149L362 154L356 159"/>
            </g>
          </svg>
          <div class="node app">${LOGO}</div>
          <div class="node workers">${WORKERS_MARK}Workers</div>
          <div class="node d1">${D1_MARK}D1</div>
          <div class="node r2">${R2_MARK}R2</div>
        </div>
      </div>
    </div>
  </section>`;
}

function footer(): string {
  return `<div class="wrap"><footer class="foot"><span>© 2026 Notable</span><span>Built by <a href="https://satryaputra.com">satryaputra</a></span></footer></div>`;
}

function viewsHtml(path: string, view: PublicProfileView): string {
  return `<div class="views" role="group" aria-label="Collection layout">
    <a href="${escapeHtml(path)}" aria-label="Grid view"${view === "grid" ? ' aria-current="page"' : ""}>${GRID_ICON}</a>
    <a href="${escapeHtml(`${path}?view=list`)}" aria-label="List view"${view === "list" ? ' aria-current="page"' : ""}>${LIST_ICON}</a>
  </div>`;
}

function itemHref(username: string, item: PublicProfileItem, view: PublicProfileView): string {
  const viewQuery = view === "list" ? "?view=list" : "";
  return `/${encodeURIComponent(username)}/${encodeURIComponent(item.slug)}${viewQuery}`;
}

function typeIcon(item: PublicProfileItem, index: number, size: "sm" | "md" = "sm"): string {
  if (item.type === "folder") {
    const accent = index === 0;
    return `<span class="type-icon folder${accent ? " accent" : ""}">${accent ? SERVER_ICON : FOLDER_ICON}</span>`;
  }
  const kind = item.kind in KIND_LABELS ? item.kind : "file";
  return `<span class="type-icon ${escapeHtml(kind)}${size === "sm" ? "" : " sm"}"></span>`;
}

// Contiguous runs of folders and files render in separate grids so short
// folder rows never share a grid row with tall file cards.
function gridRuns(
  items: PublicProfileItem[],
): Array<{ type: PublicProfileItem["type"]; start: number; items: PublicProfileItem[] }> {
  const runs: Array<{
    type: PublicProfileItem["type"];
    start: number;
    items: PublicProfileItem[];
  }> = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const last = runs.at(-1);
    if (last && last.type === item.type) last.items.push(item);
    else runs.push({ type: item.type, start: index, items: [item] });
  }
  return runs;
}

function gridItems(
  username: string,
  items: PublicProfileItem[],
  view: PublicProfileView,
  now: number,
): string {
  const grids = gridRuns(items)
    .map((run) => {
      const cards = run.items
        .map((item, offset) => {
          const index = run.start + offset;
          if (item.type === "folder") {
            const count = item.itemCount ?? 0;
            return `<a class="folder-card" href="${escapeHtml(itemHref(username, item, view))}">${typeIcon(item, index, "md")}<span><span class="name">${escapeHtml(item.name)}</span><div class="sub">${count} ${count === 1 ? "item" : "items"}</div></span></a>`;
          }
          const thumb = item.hasThumb
            ? `/api/public/${encodeURIComponent(username)}/thumbs/${encodeURIComponent(item.id)}?v=${item.thumbUpdatedAt}`
            : null;
          const preview = thumb
            ? `<img alt="" src="${escapeHtml(thumb)}"/>`
            : `<span class="type-icon ${escapeHtml(item.kind)} art-lg"></span>`;
          return `<a class="file-card" href="${escapeHtml(itemHref(username, item, view))}"><div class="preview${thumb ? " preview-paper" : ""}">${preview}</div><div class="meta">${typeIcon(item, 0)}<div class="meta-lines"><div class="name">${escapeHtml(item.name)}</div><div class="meta-foot"><span class="sub">${escapeHtml(kindLabel(item.kind))}</span><span class="sub">${escapeHtml(relTime(item.updatedAt, now))}</span></div></div></div></a>`;
        })
        .join("");
      return `<div class="collection">${cards}</div>`;
    })
    .join("");
  return `<div class="collections">${grids}</div>`;
}

function listItems(
  username: string,
  items: PublicProfileItem[],
  view: PublicProfileView,
  now: number,
): string {
  const rows = items
    .map(
      (item, index) =>
        `<tr><td><a href="${escapeHtml(itemHref(username, item, view))}">${typeIcon(item, index)}<span>${escapeHtml(item.name)}</span></a></td><td class="modified">${escapeHtml(relTime(item.updatedAt, now))}</td><td class="size">${escapeHtml(
          item.type === "folder"
            ? `${item.itemCount ?? 0} ${(item.itemCount ?? 0) === 1 ? "item" : "items"}`
            : formatBytes(item.sizeBytes ?? 0),
        )}</td></tr>`,
    )
    .join("");
  return `<div class="list-box"><table class="list"><thead><tr><th>Name</th><th class="modified">Modified</th><th class="size">Size</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

function collectionHtml(
  username: string,
  items: PublicProfileItem[],
  view: PublicProfileView,
  now: number,
): string {
  if (items.length === 0) return `<p class="empty">No public files yet.</p>`;
  return view === "list"
    ? listItems(username, items, view, now)
    : gridItems(username, items, view, now);
}

export function renderPublicProfileHtml(opts: {
  profile: PublicProfile;
  origin: string;
  view: PublicProfileView;
  now?: number;
  /** Only the hosted root seeds React's query cache; named pages stay SSR-only. */
  isRoot?: boolean;
}): string {
  const now = opts.now ?? Date.now();
  const title = `${opts.profile.username} · Notable`;
  const description = `Public files from ${opts.profile.username} on Notable.`;
  const canonical = `${opts.origin}${opts.profile.canonicalPath}`;
  const viewPath = opts.profile.canonicalPath;
  const body = `${header()}
<main class="wrap">
  ${banner()}
  <div class="identity">
    <div class="who">
      <img src="${escapeHtml(opts.profile.avatarUrl)}" alt=""/>
      <h2><span class="username">${escapeHtml(opts.profile.username)}'s</span> <span class="suffix">public files</span></h2>
    </div>
    ${viewsHtml(viewPath, opts.view)}
  </div>
  ${collectionHtml(opts.profile.username, opts.profile.items, opts.view, now)}
</main>
${footer()}`;
  return documentShell({
    title,
    description,
    canonical,
    origin: opts.origin,
    body,
    bootstrap: opts.isRoot ? publicProfileBootstrap(opts.profile) : "",
  });
}

/** Stable guest shell for the hosted root when profile data is slow or absent. */
export function renderGuestShellHtml(opts: { origin: string; view: PublicProfileView }): string {
  const placeholder =
    opts.view === "list"
      ? `<div class="list-box" aria-hidden="true"><table class="list"><thead><tr><th>Name</th><th class="modified">Modified</th><th class="size">Size</th></tr></thead><tbody>${[
          0, 1, 2, 3,
        ]
          .map(
            () =>
              `<tr><td><span class="skeleton-bar" style="display:inline-block;width:60%;height:19px"></span></td><td class="modified"><span class="skeleton-bar" style="display:inline-block;width:48px;height:12px"></span></td><td class="size"><span class="skeleton-bar" style="display:inline-block;width:40px;height:12px"></span></td></tr>`,
          )
          .join("")}</tbody></table></div>`
      : `<div class="collections" aria-hidden="true"><div class="collection">${[0, 1, 2, 3]
          .map(
            () =>
              `<div class="file-card"><div class="preview"><span class="skeleton-bar" style="width:100%;height:100%;border-radius:0"></span></div><div class="meta"><span class="skeleton-bar" style="width:20px;height:20px;flex:none"></span><div class="meta-lines"><div class="skeleton-bar" style="width:75%;height:19px"></div><div class="meta-foot"><span class="skeleton-bar" style="width:50%;height:12px"></span></div></div></div></div>`,
          )
          .join("")}</div></div>`;
  const body = `${header()}
<main class="wrap">
  ${banner()}
  <div class="identity">
    <div class="who" aria-hidden="true">
      <span class="avatar-skeleton"></span>
      <span class="heading-skeleton"></span>
    </div>
    ${viewsHtml("/", opts.view)}
  </div>
  <div role="status" aria-live="polite" aria-busy="true">
    <span class="sr-only">Loading public files…</span>
    ${placeholder}
  </div>
</main>
${footer()}`;
  return documentShell({
    title: "Notable · Your engineering tools, in one workspace",
    description: "Bring Markdown, Excalidraw, and draw.io together in one workspace on Notable.",
    canonical: `${opts.origin}/`,
    origin: opts.origin,
    body,
  });
}

function breadcrumbHtml(item: PublicPublishedItem, view: PublicProfileView): string {
  if (item.breadcrumbs.length === 0) return "";
  const query = view === "list" ? "?view=list" : "";
  const links = item.breadcrumbs
    .map(
      (crumb) =>
        `<a href="/${encodeURIComponent(item.username)}/${encodeURIComponent(crumb.slug)}${query}">${escapeHtml(crumb.name)}</a>`,
    )
    .join(" / ");
  return `<nav class="sub" aria-label="Folder">${links}</nav>`;
}

function publicDownloadHref(item: PublicPublishedItem): string | null {
  if (!item.allowDownload) return null;
  if (item.kind === "notes") {
    return `/api/public/${encodeURIComponent(item.username)}/notes/${encodeURIComponent(item.slug)}/download`;
  }
  if (item.kind === "excalidraw" || item.kind === "drawio") {
    return `/api/public/${encodeURIComponent(item.username)}/items/${encodeURIComponent(item.slug)}/download`;
  }
  if (item.kind === "file") {
    return `/api/public/${encodeURIComponent(item.username)}/files/${encodeURIComponent(item.slug)}/download`;
  }
  return null;
}

function publicFilePreview(item: PublicPublishedItem): string {
  if (item.kind !== "file") return "";
  const raw = `/api/public/${encodeURIComponent(item.username)}/files/${encodeURIComponent(item.slug)}/raw`;
  const mime = (item.mime ?? "").toLowerCase();
  if (mime.startsWith("image/")) {
    return `<p><img src="${escapeHtml(raw)}" alt="${escapeHtml(item.name)}"/></p>`;
  }
  if (mime === "application/pdf" || mime.startsWith("video/") || mime.startsWith("audio/")) {
    return `<p><iframe title="${escapeHtml(item.name)}" src="${escapeHtml(raw)}" style="width:100%;min-height:70vh;border:0"></iframe></p>`;
  }
  return `<p class="sub"><a href="${escapeHtml(raw)}">Open preview</a></p>`;
}

function renderPublicCanvasBody(item: PublicPublishedItem): string {
  return `<section class="canvas-shell" data-public-kind="${escapeHtml(item.kind)}">
    ${breadcrumbHtml(item, "grid")}
    <h1>${escapeHtml(item.name)}</h1>
    <p class="sub">${escapeHtml(kindLabel(item.kind))} · Updated ${escapeHtml(new Date(item.updatedAt).toISOString())}</p>
    <p class="sub">Open this page with JavaScript to pan, zoom and enter fullscreen.</p>
  </section>`;
}

export function renderPublicItemHtml(opts: {
  item: PublicPublishedItem;
  origin: string;
  view?: PublicProfileView;
}): string {
  const title = `${opts.item.name} · ${opts.item.username} · Notable`;
  const description = `${opts.item.name} by ${opts.item.username} on Notable.`;
  const canonical = `${opts.origin}${opts.item.canonicalPath}`;
  const view = opts.view ?? "grid";
  const downloadHref = publicDownloadHref(opts.item);
  const download = downloadHref
    ? `<a class="btn btn-outline" href="${escapeHtml(downloadHref)}">Download</a>`
    : "";
  const back = opts.item.parentPath
    ? `<a class="btn btn-ghost" href="${escapeHtml(`${opts.item.parentPath}${view === "list" ? "?view=list" : ""}`)}">Back</a>`
    : "";
  const canvas = opts.item.kind === "excalidraw" || opts.item.kind === "drawio";
  const content =
    opts.item.type === "folder"
      ? `${breadcrumbHtml(opts.item, view)}
  <h1>${escapeHtml(opts.item.name)}</h1>
  <div class="identity">${viewsHtml(opts.item.canonicalPath, view)}</div>
  ${collectionHtml(opts.item.username, opts.item.items, view, Date.now())}`
      : canvas
        ? renderPublicCanvasBody(opts.item)
        : `<article>
    ${breadcrumbHtml(opts.item, view)}
    <h1>${escapeHtml(opts.item.name)}</h1>
    <p class="sub">${escapeHtml(kindLabel(opts.item.kind))} · Updated ${escapeHtml(new Date(opts.item.updatedAt).toISOString())}</p>
    ${opts.item.markdownHtml || (opts.item.kind === "file" ? publicFilePreview(opts.item) : `<p class="sub">${escapeHtml(kindLabel(opts.item.kind))}</p>`)}
  </article>`;
  const body = `${header()}
<main class="wrap">
  <div class="identity">
    <div class="who">
      <img src="${escapeHtml(opts.item.avatarUrl)}" alt=""/>
      <h2><a href="/${escapeHtml(opts.item.username)}${view === "list" ? "?view=list" : ""}">${escapeHtml(opts.item.username)}</a></h2>
    </div>
    <div class="ctas">
      ${back}
      <a class="btn btn-outline" href="${escapeHtml(opts.item.canonicalPath)}">Copy link</a>
      ${download}
    </div>
  </div>
  ${content}
</main>`;
  return documentShell({ title, description, canonical, origin: opts.origin, body });
}

export function renderUnavailableHtml(origin: string): string {
  return documentShell({
    title: "Unavailable · Notable",
    description: PUBLIC_UNAVAILABLE,
    canonical: `${origin}/`,
    origin,
    robots: "noindex, nofollow",
    body: `<main class="unavailable"><div><h1>${PUBLIC_UNAVAILABLE}</h1><p><a href="/">Back to Notable</a></p></div></main>`,
  });
}

export function injectSpaBoot(ssrHtml: string, spaHtml: string): string {
  const headBits: string[] = [];
  const scripts: string[] = [];
  for (const match of spaHtml.matchAll(/<script\b[\s\S]*?<\/script>/gi)) {
    scripts.push(match[0]);
  }
  for (const match of spaHtml.matchAll(/<link\b[^>]*>/gi)) {
    const tag = match[0];
    if (/rel=["'](?:stylesheet|modulepreload|manifest)["']/i.test(tag)) headBits.push(tag);
  }
  let html = ssrHtml;
  if (headBits.length) html = html.replace("</head>", `${headBits.join("\n  ")}\n</head>`);
  // Keep the server-rendered landing outside React's root so module loading
  // does not wipe it. App removes #ssr-landing in a layout effect on the same
  // commit that paints the real landing, avoiding splash/blank frames and CLS.
  html = html.replace(/<body([^>]*)>/i, `<body$1><div id="ssr-landing">`);
  html = html.replace(/<\/body>/i, `</div>\n<div id="root"></div>\n${scripts.join("\n")}\n</body>`);
  return html;
}

export function publicHtmlResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "public, max-age=0, must-revalidate",
      "x-content-type-options": "nosniff",
    },
  });
}
