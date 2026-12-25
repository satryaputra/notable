// Server-rendered hosted profile HTML. Guest chrome only: Sign in and
// Try free never depend on the current session, so shared caches cannot
// leak Dashboard or other member controls.

import type {
  PublicProfile,
  PublicProfileItem,
  PublicProfileView,
  PublicPublishedItem,
} from "./hosted-profile";
import { PUBLIC_UNAVAILABLE } from "./hosted-profile";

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
:root{color-scheme:light dark;--bg:#fff;--fg:#1c1c1c;--muted:#666;--border:#e8e8e8;--card:#fff;--sidebar:#f8f8f8;--input:#d9d9d9;--ink-top:#363635;--ink-bottom:#252525;--ink-fg:#fff;--folder:#9979d0;--brand:#c7aff8}
@media (prefers-color-scheme:dark){:root{--bg:#171717;--fg:#f2f2f2;--muted:#b0b0b0;--border:#323232;--card:#202020;--sidebar:#111;--input:#484848;--ink-top:#fff;--ink-bottom:#fafafa;--ink-fg:#252525}}
*{box-sizing:border-box}html,body{margin:0;background:var(--bg);color:var(--fg);font:400 14px/1.45 Inter,system-ui,sans-serif}
a{color:inherit}img{max-width:100%}
.wrap{width:min(1056px,calc(100% - 32px));margin:0 auto}
header.top{height:80px;display:flex;align-items:center;justify-content:space-between}
.logo{display:inline-flex;align-items:center;gap:9px;font-weight:600;letter-spacing:-.055em;font-size:20px;text-decoration:none}
.logo svg{width:28px;height:28px}
.signin{color:var(--fg);font-weight:520;text-decoration:none}
.signin:hover,.foot a:hover{text-decoration:underline;text-underline-offset:4px}
.banner{display:flex;align-items:stretch;min-height:286px;border:1px solid var(--border);border-radius:14px;overflow:hidden;background:var(--card)}
.banner-copy{flex:1;display:flex;flex-direction:column;justify-content:center;padding:24px 32px}
.banner h1{margin:0;font:600 34px/39px Inter,system-ui,sans-serif;letter-spacing:-.043em}
.banner p{margin:14px 0 24px;font-size:16px;line-height:25px;color:var(--muted)}
.banner p strong{color:var(--fg);font-weight:520}
.ctas{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.btn{display:inline-flex;align-items:center;justify-content:center;height:36px;padding:0 14px;border-radius:8px;border:1px solid transparent;text-decoration:none;font-weight:520}
.btn-ink{background:linear-gradient(var(--ink-top),var(--ink-bottom));color:var(--ink-fg)}
.btn-outline{border-color:var(--input);background:var(--card)}
.btn-ghost{color:var(--fg)}
.diagram{width:min(492px,100%);flex:none;display:flex;align-items:center;justify-content:center;background:var(--sidebar);border-left:1px solid var(--border);padding:24px}
.flow{position:relative;width:468px;max-width:100%;height:204px}
.node{position:absolute;display:flex;align-items:center;justify-content:center;gap:8px;height:54px;border:1px solid var(--border);border-radius:14px;background:var(--card);font-weight:570}
.node.app{left:22px;top:71px;width:62px;height:62px}
.node.workers{left:145px;top:75px;width:133px}
.node.d1,.node.r2{left:363px;width:83px}
.node.d1{top:23px}.node.r2{top:127px}
.identity{display:flex;justify-content:space-between;align-items:center;margin:36px 0 16px;gap:12px}
.who{display:flex;align-items:center;gap:11px}
.who img{width:34px;height:34px;border-radius:999px;object-fit:cover;background:var(--sidebar)}
.who h2{margin:0;font:570 20px/28px Inter,system-ui,sans-serif;letter-spacing:-.024em}
.views{display:inline-flex;border:1px solid var(--border);border-radius:10px;padding:2px;background:var(--card)}
.views a{display:grid;place-items:center;width:32px;height:28px;border-radius:8px;text-decoration:none;color:var(--muted)}
.views a[aria-current=page]{background:#eee;color:var(--fg)}
.folders{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:12px;margin-bottom:16px}
.folder-card,.file-card,.list a{border:1px solid var(--border);border-radius:14px;background:var(--card);text-decoration:none;color:inherit}
.folder-card{display:flex;gap:12px;align-items:center;padding:10px 12px}
.files{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:16px}
.file-card{overflow:hidden;display:flex;flex-direction:column}
.preview{aspect-ratio:16/10;background:var(--sidebar);display:grid;place-items:center;color:var(--muted);border-bottom:1px solid var(--border)}
.meta{padding:12px;display:flex;justify-content:space-between;gap:8px}
.meta .name{font-weight:500}
.sub{color:var(--muted);font-size:12px}
.list{width:100%;border-collapse:collapse}
.list th,.list td{text-align:left;padding:12px 8px;border-bottom:1px solid var(--border);font-weight:400}
.list th{color:var(--muted);font-size:12px}
.empty{padding:48px 8px;color:var(--muted)}
footer.foot{display:flex;justify-content:space-between;gap:12px;padding:24px 0 32px;color:var(--muted);font-size:13px}
.unavailable{min-height:100dvh;display:grid;place-items:center;padding:24px;text-align:center}
@media (max-width:860px){
  .banner{flex-direction:column;min-height:0}
  .diagram{width:100%;border-left:0;border-top:1px solid var(--border)}
  .flow{transform:scale(.86);transform-origin:center}
  header.top{height:64px}
  .banner h1{font-size:28px;line-height:34px}
}
`;

const LOGO = `<svg viewBox="0 0 100 100" aria-hidden="true"><rect x="12" y="20" width="80" height="53" rx="8" fill="currentColor"/><rect x="16" y="5" width="68" height="58" rx="7.5" fill="#c7aff8"/><path fill="currentColor" d="M2 32A9 9 0 0 1 11 23H33C42 23 41 33.5 50 33.5H89A9 9 0 0 1 98 43L94 86A10 10 0 0 1 84 95H16A10 10 0 0 1 6 86Z"/><path d="M25 57 C29 51 39 36 41 45 C42 49 39 63 37 70 C44 54 58 34 62 42 C66 50 51 81 76 61" fill="none" stroke="#fff" stroke-width="5.9" stroke-linejoin="round" stroke-linecap="round" transform="translate(0 10)"/></svg>`;

function documentShell(opts: {
  title: string;
  description: string;
  canonical: string;
  origin: string;
  body: string;
  robots?: string;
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
      <p>Bring <strong>Markdown</strong>, <strong>Excalidraw</strong>, and <strong>draw.io</strong> together.<br/>Use Notable for free or self-host on Cloudflare Workers.</p>
      <div class="ctas">
        <a class="btn btn-ink" href="/login">Try free</a>
        <a class="btn btn-outline" href="https://github.com/satryaputra/notable">Self hosted</a>
        <a class="btn btn-ghost" href="#architecture">View architecture</a>
      </div>
    </div>
    <div class="diagram" id="architecture" role="img" aria-label="Notable runs on Cloudflare Workers. D1 indexes files and R2 stores their contents.">
      <div class="flow">
        <div class="node app">${LOGO}</div>
        <div class="node workers">Workers</div>
        <div class="node d1">D1</div>
        <div class="node r2">R2</div>
      </div>
    </div>
  </section>`;
}

function footer(): string {
  return `<div class="wrap"><footer class="foot"><span>© 2026 Notable</span><span>Built by <a href="https://satryaputra.com">satryaputra</a></span></footer></div>`;
}

function itemHref(username: string, item: PublicProfileItem, view: PublicProfileView): string {
  const viewQuery = view === "list" ? "?view=list" : "";
  return `/${encodeURIComponent(username)}/${encodeURIComponent(item.slug)}${viewQuery}`;
}

function gridItems(profile: PublicProfile, view: PublicProfileView, now: number): string {
  const folders = profile.items.filter((item) => item.type === "folder");
  const files = profile.items.filter((item) => item.type === "file");
  const folderHtml = folders
    .map((item) => {
      const count = item.itemCount ?? 0;
      return `<a class="folder-card" href="${escapeHtml(itemHref(profile.username, item, view))}"><span class="sub">Folder</span><span><span class="name">${escapeHtml(item.name)}</span><div class="sub">${count} ${count === 1 ? "item" : "items"}</div></span></a>`;
    })
    .join("");
  const fileHtml = files
    .map((item) => {
      const preview = item.hasThumb
        ? `<img alt="" src="/api/public/${encodeURIComponent(profile.username)}/thumbs/${encodeURIComponent(item.id)}?v=${item.thumbUpdatedAt}"/>`
        : `<span>${escapeHtml(kindLabel(item.kind))}</span>`;
      return `<a class="file-card" href="${escapeHtml(itemHref(profile.username, item, view))}"><div class="preview">${preview}</div><div class="meta"><div><div class="name">${escapeHtml(item.name)}</div><div class="sub">${escapeHtml(kindLabel(item.kind))}</div></div><div class="sub">${escapeHtml(relTime(item.updatedAt, now))}</div></div></a>`;
    })
    .join("");
  return `${folders.length ? `<div class="folders">${folderHtml}</div>` : ""}<div class="files">${fileHtml}</div>`;
}

function listItems(profile: PublicProfile, view: PublicProfileView, now: number): string {
  const rows = profile.items
    .map((item) => {
      const size =
        item.type === "folder"
          ? `${item.itemCount ?? 0} ${(item.itemCount ?? 0) === 1 ? "item" : "items"}`
          : formatBytes(item.sizeBytes ?? 0);
      return `<tr><td><a href="${escapeHtml(itemHref(profile.username, item, view))}">${escapeHtml(item.name)}</a></td><td>${escapeHtml(relTime(item.updatedAt, now))}</td><td>${escapeHtml(size)}</td></tr>`;
    })
    .join("");
  return `<table class="list"><thead><tr><th>Name</th><th>Modified</th><th>Size</th></tr></thead><tbody>${rows}</tbody></table>`;
}

export function renderPublicProfileHtml(opts: {
  profile: PublicProfile;
  origin: string;
  view: PublicProfileView;
  now?: number;
}): string {
  const now = opts.now ?? Date.now();
  const title = `${opts.profile.username} · Notable`;
  const description = `Public files from ${opts.profile.username} on Notable.`;
  const canonical = `${opts.origin}${opts.profile.canonicalPath}`;
  const viewPath = opts.profile.canonicalPath;
  const collection =
    opts.profile.items.length === 0
      ? `<p class="empty">No public files yet.</p>`
      : opts.view === "list"
        ? listItems(opts.profile, opts.view, now)
        : gridItems(opts.profile, opts.view, now);
  const body = `${header()}
<main class="wrap">
  ${banner()}
  <div class="identity">
    <div class="who">
      <img src="${escapeHtml(opts.profile.avatarUrl)}" alt=""/>
      <h2>${escapeHtml(opts.profile.username)}'s public files</h2>
    </div>
    <div class="views" role="group" aria-label="Collection layout">
      <a href="${escapeHtml(viewPath)}" aria-label="Grid view"${opts.view === "grid" ? ' aria-current="page"' : ""}>▦</a>
      <a href="${escapeHtml(`${viewPath}?view=list`)}" aria-label="List view"${opts.view === "list" ? ' aria-current="page"' : ""}>☰</a>
    </div>
  </div>
  ${collection}
</main>
${footer()}`;
  return documentShell({ title, description, canonical, origin: opts.origin, body });
}

export function renderPublicItemHtml(opts: { item: PublicPublishedItem; origin: string }): string {
  const title = `${opts.item.name} · ${opts.item.username} · Notable`;
  const description = `${opts.item.name} by ${opts.item.username} on Notable.`;
  const canonical = `${opts.origin}${opts.item.canonicalPath}`;
  const body = `${header()}
<main class="wrap">
  <div class="identity">
    <div class="who">
      <img src="${escapeHtml(opts.item.avatarUrl)}" alt=""/>
      <h2><a href="/${escapeHtml(opts.item.username)}">${escapeHtml(opts.item.username)}</a></h2>
    </div>
  </div>
  <article>
    <h1>${escapeHtml(opts.item.name)}</h1>
    <p class="sub">${escapeHtml(kindLabel(opts.item.kind))}</p>
  </article>
</main>
${footer()}`;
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
  html = html.replace(/<body([^>]*)>/i, `<body$1><div id="root">`);
  html = html.replace(/<\/body>/i, `</div>\n${scripts.join("\n")}\n</body>`);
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
