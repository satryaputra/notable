// Server-rendered Note HTML for public readers. The source is escaped
// before markup is added so a Note cannot inject tags into the article.

export interface MarkdownRenderOptions {
  imageUrl?: (src: string) => string;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderInline(raw: string, opts: MarkdownRenderOptions): string {
  let text = escapeHtml(raw);
  text = text.replace(/`([^`]+)`/g, "<code>$1</code>");
  text = text.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_m, alt: string, src: string) => {
    const href = opts.imageUrl ? opts.imageUrl(decode(src)) : decode(src);
    return `<img src="${escapeHtml(href)}" alt="${alt}"/>`;
  });
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label: string, href: string) => {
    const url = decode(href);
    if (!isSafeHref(url)) return label;
    return `<a href="${escapeHtml(url)}" rel="noopener noreferrer">${label}</a>`;
  });
  text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/\*([^*]+)\*/g, "<em>$1</em>");
  return text;
}

function decode(value: string): string {
  return value
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">");
}

function isSafeHref(url: string): boolean {
  const trimmed = url.trim();
  if (trimmed.startsWith("/") || trimmed.startsWith("#")) return true;
  return /^https?:\/\//i.test(trimmed);
}

function flushParagraph(lines: string[], opts: MarkdownRenderOptions, out: string[]): void {
  if (lines.length === 0) return;
  out.push(`<p>${renderInline(lines.join(" "), opts)}</p>`);
  lines.length = 0;
}

export function renderMarkdownToHtml(source: string, opts: MarkdownRenderOptions = {}): string {
  const lines = source.replaceAll("\r\n", "\n").split("\n");
  const out: string[] = [];
  const paragraph: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const fence = /^```([\w-]*)\s*$/.exec(line);
    if (fence) {
      flushParagraph(paragraph, opts, out);
      const lang = fence[1] ?? "";
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i] ?? "")) {
        body.push(lines[i] ?? "");
        i += 1;
      }
      const klass = lang ? ` class="language-${escapeHtml(lang)}"` : "";
      const mermaid = lang === "mermaid" ? ' data-diagram="mermaid"' : "";
      out.push(`<pre${mermaid}><code${klass}>${escapeHtml(body.join("\n"))}</code></pre>`);
      i += 1;
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      flushParagraph(paragraph, opts, out);
      const level = heading[1]?.length ?? 1;
      out.push(`<h${level}>${renderInline(heading[2] ?? "", opts)}</h${level}>`);
      i += 1;
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      flushParagraph(paragraph, opts, out);
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i] ?? "")) {
        items.push(`<li>${renderInline((lines[i] ?? "").replace(/^\s*[-*]\s+/, ""), opts)}</li>`);
        i += 1;
      }
      out.push(`<ul>${items.join("")}</ul>`);
      continue;
    }
    if (line.trim() === "") {
      flushParagraph(paragraph, opts, out);
      i += 1;
      continue;
    }
    paragraph.push(line);
    i += 1;
  }
  flushParagraph(paragraph, opts, out);
  return out.join("\n");
}

export function rewriteNoteAttachmentUrl(
  noteId: string,
  publicPrefix: string,
  src: string,
): string {
  const ownerPrefix = `/api/files/${noteId}/attachments/`;
  if (!src.startsWith(ownerPrefix)) return src;
  const id = src.slice(ownerPrefix.length);
  return /^[a-zA-Z0-9_-]+$/.test(id) ? `${publicPrefix}/${id}` : src;
}

export function rewriteMarkdownAttachmentUrls(
  source: string,
  noteId: string,
  publicPrefix: string,
): string {
  const ownerPrefix = `/api/files/${noteId}/attachments/`;
  return source.split(ownerPrefix).join(`${publicPrefix}/`);
}
