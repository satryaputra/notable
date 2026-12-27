// Hosted PR preview isolation contract.
//
// A preview deployment uses the exact versioned hostname
// `https://pr-<positive integer>.notable-preview.satryaputra.com` and must
// never reuse production Clerk live keys. Preview responses are marked
// noindex/nofollow and carry a `[PR #N]` title prefix; preview workers have
// dedicated per-PR D1/R2 bindings but share the Development Clerk instance,
// so they must never run destructive cleanup against shared Clerk.
//
// Production (`notable.satryaputra.com`) and self-hosted deployments do not
// match the preview domain and keep their existing behavior unchanged.

export const PREVIEW_DOMAIN = "notable-preview.satryaputra.com";
export const PREVIEW_ROBOTS = "noindex, nofollow";
/** Internal markers set only by this Worker; stripped before responses leave it. */
export const NOTABLE_HTML_HEADER = "x-notable-preview-html";
export const NOTABLE_FALLBACK_HEADER = "x-notable-preview-fallback";
const PREVIEW_HOST = /^pr-([1-9]\d*)\.notable-preview\.satryaputra\.com$/;
const EXISTING_PR_TITLE = /^\[PR #\d+\]\s*/;
const SHA_HEX = /^[0-9a-f]{40}$/i;

export interface PreviewClerkEnv {
  CLERK_PUBLISHABLE_KEY?: string;
  CLERK_SECRET_KEY?: string;
  CLERK_ISSUER?: string;
}

export interface PreviewTarget {
  prNumber: number;
  host: string;
  origin: string;
  titlePrefix: string;
}

export function parsePreviewPrNumber(hostname: string): number | null {
  const match = PREVIEW_HOST.exec(hostname.trim().toLowerCase());
  if (!match) return null;
  const prNumber = Number(match[1]);
  return Number.isSafeInteger(prNumber) ? prNumber : null;
}

export function isPreviewDomainHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  return lower === PREVIEW_DOMAIN || lower.endsWith(`.${PREVIEW_DOMAIN}`);
}

/** Matches canonical and trailing-dot aliases so they can be rejected explicitly. */
export function isPreviewDomainAliasHostname(hostname: string): boolean {
  return isPreviewDomainHostname(hostname.trim().toLowerCase().replace(/\.$/, ""));
}

export function previewTargetFromHost(hostname: string): PreviewTarget | null {
  const prNumber = parsePreviewPrNumber(hostname);
  if (prNumber === null) return null;
  const host = `pr-${prNumber}.${PREVIEW_DOMAIN}`;
  return {
    prNumber,
    host,
    origin: `https://${host}`,
    titlePrefix: `[PR #${prNumber}] `,
  };
}

/** Preview must use Clerk test keys on a dedicated test issuer, never live keys. */
export function previewClerkKeysValid(env: PreviewClerkEnv): boolean {
  const pk = env.CLERK_PUBLISHABLE_KEY?.trim() ?? "";
  const sk = env.CLERK_SECRET_KEY?.trim() ?? "";
  const issuer = env.CLERK_ISSUER?.trim() ?? "";
  if (!pk.startsWith("pk_test_") || pk.length <= "pk_test_".length) return false;
  if (!sk.startsWith("sk_test_") || sk.length <= "sk_test_".length) return false;
  return /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.clerk\.accounts\.dev$/.test(issuer);
}

const NOTABLE_MANIFEST_PATH = "/manifest.webmanifest";

/**
 * Preview deployments sit behind Cloudflare Access, so Chrome's manifest fetch
 * must include credentials or `/manifest.webmanifest` redirects to Access.
 * Rewrite only the Notable app's own same-origin manifest link; leave external,
 * user-site and other manifest links untouched.
 */
function credentialedNotableManifest(html: string, prNumber: number): string {
  const allowedHrefs = new Set([
    NOTABLE_MANIFEST_PATH,
    `https://pr-${prNumber}.${PREVIEW_DOMAIN}${NOTABLE_MANIFEST_PATH}`,
  ]);
  return html.replace(/<link\b[^>]*>/gi, (tag) => {
    if (!/(?:^|\s)rel\s*=\s*(?:"manifest"|'manifest'|manifest)(?=[\s/>])/i.test(tag)) return tag;
    const href = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    if (!allowedHrefs.has(href?.[1] ?? href?.[2] ?? href?.[3] ?? "")) return tag;
    if (/(?:^|\s)crossorigin\s*=\s*["']use-credentials["'](?=[\s/>])/i.test(tag)) return tag;
    if (/(?:^|\s)crossorigin(?=\s|=|\/|>)/i.test(tag)) {
      return tag.replace(
        /((?:^|\s)crossorigin)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s/>]+))?/i,
        '$1="use-credentials"',
      );
    }
    return tag.replace(/(\s*\/?>)$/, ' crossorigin="use-credentials"$1');
  });
}

export function previewHtml(html: string, prNumber: number): string {
  const prefix = `[PR #${prNumber}] `;
  let out = html.replace(
    /<title([^>]*)>([\s\S]*?)<\/title>/i,
    (_match, attrs: string, text: string) => {
      const base = text.trim().replace(EXISTING_PR_TITLE, "") || "Notable";
      return `<title${attrs}>${prefix}${base}</title>`;
    },
  );
  if (!/<title[\s>]/i.test(out)) {
    out = out.replace(/<head([^>]*)>/i, `<head$1><title>${prefix}Notable</title>`);
  }
  const robotsMeta = `<meta name="robots" content="${PREVIEW_ROBOTS}" />`;
  if (/<meta[^>]+name=["']robots["']/i.test(out)) {
    out = out.replace(/<meta[^>]+name=["']robots["'][^>]*>/i, robotsMeta);
  } else {
    out = out.replace(/<head([^>]*)>/i, `<head$1>${robotsMeta}`);
  }
  return credentialedNotableManifest(out, prNumber);
}

/**
 * Compact accessible badge for the non-React Notable HTML fallback. Only a
 * trusted 40-hex Worker `PREVIEW_SHA` var may produce it; the React app shell
 * renders its own badge from `VITE_PREVIEW_SHA`, so the two never coexist.
 */
export function previewBadgeHtml(prNumber: number, sha: string): string | null {
  if (!Number.isSafeInteger(prNumber) || prNumber < 1 || !SHA_HEX.test(sha)) return null;
  const shortSha = sha.toLowerCase().slice(0, 7);
  const badgeText = `Preview · PR #${prNumber} · ${shortSha}`;
  const href = `https://github.com/satryaputra/notable/pull/${prNumber}`;
  return `<a data-preview-badge="true" data-preview-source="worker" href="${href}" target="_blank" rel="noopener noreferrer" title="Open pull request #${prNumber} on GitHub" aria-label="${badgeText} — open pull request #${prNumber} on GitHub in a new tab" class="fixed bottom-3 left-3 z-[80] inline-flex max-w-[calc(100vw-1.5rem)] items-center gap-1.5 rounded-full border border-white/20 bg-neutral-900/95 px-2.5 py-1 font-mono text-[11px] font-medium leading-tight text-white shadow-lg outline-none transition-colors hover:bg-neutral-800 focus-visible:ring-2 focus-visible:ring-sky-400 focus-visible:ring-offset-2 max-sm:bottom-16" style="position:fixed;bottom:1rem;left:1rem;z-index:80;display:inline-flex;align-items:center;gap:.375rem;max-width:calc(100vw - 1.5rem);padding:.25rem .625rem;border:1px solid rgba(255,255,255,.2);border-radius:9999px;background:rgba(23,23,23,.95);color:#fff;font:500 11px/1.25 ui-monospace,SFMono-Regular,Menlo,monospace;text-decoration:none;box-shadow:0 10px 15px -3px rgba(0,0,0,.3)"><span aria-hidden="true" class="size-1.5 shrink-0 rounded-full bg-amber-400" style="width:.375rem;height:.375rem;border-radius:9999px;background:#fbbf24;flex:none"></span><span class="truncate">${badgeText}</span></a>`;
}

function isNotableDocumentHtml(html: string): boolean {
  return (
    /<title[^>]*>(?:Notable · [^<]+|[^<]*Notable)<\/title>/i.test(html) &&
    /<link[^>]+rel=["']icon["'][^>]*href=["']\/favicon\.svg["']/i.test(html)
  );
}

export interface PreviewResponseOptions {
  /** Trusted Worker var for the non-React fallback badge. */
  sha?: string;
  /** Request method: HEAD responses must never have their bytes rewritten. */
  method?: string;
}

/**
 * Adds the preview robots header to every response without touching bytes of
 * downloads, API responses, user sites, embedded content, HEAD/partial/null
 * bodies or conditional responses. Only explicitly marked Notable app shell /
 * Notable rendered page HTML is rewritten with the [PR #N] title prefix,
 * noindex robots metadata and a credentialed same-origin Notable manifest link.
 */
export async function withPreviewResponse(
  response: Response,
  prNumber: number,
  options: PreviewResponseOptions = {},
): Promise<Response> {
  const headers = new Headers(response.headers);
  const notableHtml = headers.get(NOTABLE_HTML_HEADER) === "1";
  const fallback = headers.get(NOTABLE_FALLBACK_HEADER) === "1";
  headers.delete(NOTABLE_HTML_HEADER);
  headers.delete(NOTABLE_FALLBACK_HEADER);
  headers.set("x-robots-tag", PREVIEW_ROBOTS);

  const contentType = (headers.get("content-type") ?? "").toLowerCase();
  const disposition = (headers.get("content-disposition") ?? "").toLowerCase();
  const canRewrite =
    notableHtml &&
    options.method?.toUpperCase() !== "HEAD" &&
    response.body !== null &&
    response.status !== 204 &&
    response.status !== 206 &&
    response.status !== 304 &&
    contentType.includes("text/html") &&
    !disposition.includes("attachment");

  if (!canRewrite) {
    if (response.status === 304 || response.body === null) {
      return new Response(null, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  const html = await response.text();
  if (!isNotableDocumentHtml(html)) {
    headers.delete("content-length");
    return new Response(html, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
  let out = previewHtml(html, prNumber);
  if (fallback && options.sha && !/data-preview-badge=["']true["']/i.test(out)) {
    const badge = previewBadgeHtml(prNumber, options.sha);
    if (badge) out = out.replace(/<\/body>/i, `${badge}\n</body>`);
  }
  headers.delete("content-length");
  return new Response(out, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
