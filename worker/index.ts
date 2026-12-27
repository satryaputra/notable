// Inkwell — Cloudflare Worker entry point.
//
// Routing is delegated to Hono. Each resource lives in its own
// `worker/routes/*.ts` module; this file is just the composition root:
// it wires CORS, mounts the per-resource routers, and falls through to
// the static-asset binding (the built React SPA) for everything else.
// It also exports the `scheduled` (cron) handler that purges expired
// Trash — see the `[triggers]` block in wrangler.toml.

import { Hono } from "hono";
import { readClerkSessionToken } from "./clerk-session";
import { isHostAllowed, isOriginAllowed, resolveDeploymentConfig } from "./deployment";
import { runHostedAccountDeletionCleanup } from "./hosted-account";
import { hostedPublicPath, loadPublicProfile, parseProfileView } from "./hosted-profile";
import {
  injectSpaBoot,
  publicHtmlResponse,
  renderGuestShellHtml,
  renderPublicProfileHtml,
  renderUnavailableHtml,
} from "./hosted-profile-html";
import { serveHostedPublicSlug } from "./hosted-public-dispatch";
import { publicSites } from "./hosted-public-sites";
import { errorResponse } from "./lib/responses";
import { cors } from "./middleware/cors";
import type { AppEnv } from "./middleware/types";
import {
  isPreviewDomainAliasHostname,
  NOTABLE_FALLBACK_HEADER,
  NOTABLE_HTML_HEADER,
  PREVIEW_ROBOTS,
  withPreviewResponse,
} from "./preview";
import adminRoutes from "./routes/admin";
import authRoutes from "./routes/auth";
import configRoutes from "./routes/config";
import filesRoutes from "./routes/files";
import foldersRoutes from "./routes/folders";
import invitesRoutes from "./routes/invites";
import itemsRoutes from "./routes/items";
import meRoutes from "./routes/me";
import publicProfileRoutes from "./routes/public-profile";
import publicShareRoutes from "./routes/public-share";
import {
  filePublicationNested,
  folderPublicationNested,
  publicationsRoot,
} from "./routes/publication";
import { ownerSites, sharedSites } from "./routes/render";
import { fileSharesNested, folderSharesNested, sharesRoot } from "./routes/shares";
import tagsRoutes from "./routes/tags";
import trashRoutes from "./routes/trash";
import usernameRoutes from "./routes/usernames";
import { QuotaError, reconcileHostedStorage } from "./services/quota";
import { purgeExpired } from "./services/trash";

const app = new Hono<AppEnv>();

// ─── Middleware ──────────────────────────────────────────────────────
// CORS only kicks in when ALLOWED_ORIGINS is set; same-origin SPA
// usage is unaffected. Restrict to /api/* so the static asset path
// stays uninstrumented.
app.use("/api/*", cors);

// ─── Routes ──────────────────────────────────────────────────────────
app.route("/api/config", configRoutes);
app.route("/api/auth", authRoutes);
app.route("/api/me", meRoutes);
app.route("/api/usernames", usernameRoutes);
app.route("/api/invites", invitesRoutes);
app.route("/api/admin", adminRoutes);
app.route("/api/folders", foldersRoutes);
app.route("/api/files", filesRoutes);
app.route("/api/tags", tagsRoutes);
app.route("/api/items", itemsRoutes);
app.route("/api/trash", trashRoutes);
app.route("/api/shares", sharesRoot);
app.route("/api/publications", publicationsRoot);
app.route("/api/share", publicShareRoutes);
app.route("/api/public", publicProfileRoutes);
// Static-site asset serving (signature-gated, session-less). Mounted
// at top-level paths OUTSIDE `/api/` so the URL the user sees in
// "Open in new tab" looks like a site URL, not an API call:
//
//   /sites/:id/:sig/<path>      — owner-minted
//   /shared/:token/:sig/<path>  — share-token-minted
//
// The worker `fetch` handler below routes `/sites/*` and `/shared/*`
// to Hono alongside `/api/*`. The two flavors are intentionally
// separate Hono routers — see worker/routes/render.ts for the
// access-control invariants that depend on this split.
app.route("/sites", ownerSites);
app.route("/shared", sharedSites);
app.route("/public-sites", publicSites);
// Nested share routers under file/folder owner namespaces. These mount
// AFTER the resource routers so unrelated method+path combos within
// the resource don't get shadowed.
app.route("/api/files/:id/shares", fileSharesNested);
app.route("/api/files/:id/publication", filePublicationNested);
app.route("/api/folders/:id/shares", folderSharesNested);
app.route("/api/folders/:id/publication", folderPublicationNested);

// /api/* fallthrough — anything reaching here is a method/path miss.
// We surface 405 vs 404 on a best-effort basis: Hono returns 404 if
// no route matched at all. Old behavior on unknown paths was 404 with
// {error: "not found"}; on known paths with disallowed methods it was
// 405 with {error: "method not allowed"}. Hono can't easily
// distinguish those without per-route OPTIONS bookkeeping, so we
// preserve the more important case (404) and accept that some 405s
// surface as 404. The SPA never relies on the distinction.
app.onError((err) => {
  if (err instanceof QuotaError) return errorResponse(err.status, err.message);
  console.error(err);
  return new Response("Internal Server Error", { status: 500 });
});

app.notFound(
  () =>
    new Response(JSON.stringify({ error: "not found" }), {
      status: 404,
      headers: { "content-type": "application/json; charset=utf-8" },
    }),
);

function isShareTokenPage(pathname: string): boolean {
  return pathname === "/share" || pathname.startsWith("/share/");
}

async function withShareDiscoveryHeaders(asset: Response): Promise<Response> {
  const headers = new Headers(asset.headers);
  headers.set("x-robots-tag", "noindex, nofollow");
  headers.set("cache-control", "no-store");
  // Conditional asset revalidation is bodyless. Reconstructing a 304 with a
  // body (empty or transformed HTML) throws and turns the check into a 500.
  if (asset.status === 304) {
    return new Response(null, { status: 304, headers });
  }
  const contentType = headers.get("content-type") ?? "";
  if (!contentType.includes("text/html")) {
    return new Response(asset.body, { status: asset.status, headers });
  }
  let html = await asset.text();
  if (!/name=["']robots["']/i.test(html)) {
    html = html.replace(
      /<head([^>]*)>/i,
      `<head$1><meta name="robots" content="noindex, nofollow" />`,
    );
  }
  html = html.replace(/<meta[^>]+property=["']og:[^"']+["'][^>]*>/gi, "");
  return new Response(html, { status: asset.status, headers });
}

/** Marks genuine Notable HTML so preview rewriting never touches embedded content. */
function markNotableHtml(response: Response, fallback = false): Response {
  const headers = new Headers(response.headers);
  headers.set(NOTABLE_HTML_HEADER, "1");
  if (fallback) headers.set(NOTABLE_FALLBACK_HEADER, "1");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function stripNotableMarkers(response: Response): Response {
  if (
    !response.headers.has(NOTABLE_HTML_HEADER) &&
    !response.headers.has(NOTABLE_FALLBACK_HEADER)
  ) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.delete(NOTABLE_HTML_HEADER);
  headers.delete(NOTABLE_FALLBACK_HEADER);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function hostedPublicHtml(
  req: Request,
  env: AppEnv["Bindings"],
  html: string,
  status = 200,
): Promise<Response> {
  try {
    const spa = await env.ASSETS.fetch(new Request(new URL("/", req.url), req));
    if (spa.ok) {
      const contentType = spa.headers.get("content-type") ?? "";
      if (contentType.includes("text/html")) {
        return markNotableHtml(publicHtmlResponse(injectSpaBoot(html, await spa.text()), status));
      }
    }
  } catch {
    // Keep the server-rendered profile usable when the SPA shell is missing.
  }
  return markNotableHtml(publicHtmlResponse(html, status), true);
}

function deploymentFailure(url: URL, status: number, message: string): Response {
  const response = url.pathname.startsWith("/api/")
    ? errorResponse(status, message)
    : new Response(message, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
  response.headers.set("cache-control", "no-store");
  if (isPreviewDomainAliasHostname(url.hostname)) {
    response.headers.set("x-robots-tag", PREVIEW_ROBOTS);
  }
  return response;
}

// ─── Worker entry ────────────────────────────────────────────────────
export default {
  async fetch(req: Request, env: AppEnv["Bindings"], ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);

    // Deployment mode is authoritative before any routing, including
    // static assets. Missing/invalid configuration fails closed instead
    // of silently falling back to self-hosted password auth.
    const deployment = resolveDeploymentConfig(env);
    if (!deployment.ok) {
      return deploymentFailure(url, 503, "deployment configuration invalid");
    }
    if (!isHostAllowed(deployment.config, url, req.headers.get("host"))) {
      return deploymentFailure(url, 403, "host not allowed");
    }
    if (
      url.pathname.startsWith("/api/") &&
      !isOriginAllowed(deployment.config, req.headers.get("origin"))
    ) {
      return deploymentFailure(url, 403, "origin not allowed");
    }

    const response = await (async (): Promise<Response> => {
      if (
        url.pathname.startsWith("/api/") ||
        url.pathname.startsWith("/sites/") ||
        url.pathname.startsWith("/shared/") ||
        url.pathname.startsWith("/public-sites/")
      ) {
        return await app.fetch(req, env, ctx);
      }

      if (deployment.config.mode === "hosted") {
        // A returning browser can paint the public HTML before React knows that
        // onboarding is required. Session hints only choose the anonymous SPA
        // shell here. The API still verifies the session and resolves the member.
        if (
          url.pathname === "/" &&
          (readClerkSessionToken(req) ||
            url.searchParams.has("__clerk_handshake") ||
            /(?:^|;\s*)__client_uat=[1-9]/.test(req.headers.get("cookie") ?? ""))
        ) {
          const shell = await env.ASSETS.fetch(req);
          const headers = new Headers(shell.headers);
          headers.set("cache-control", "private, no-store");
          return markNotableHtml(new Response(shell.body, { status: shell.status, headers }));
        }
        const publicPath = hostedPublicPath(url.pathname);
        if (publicPath) {
          const origin = deployment.config.hostedOrigin ?? url.origin;
          if (publicPath.slug) {
            if (!publicPath.username) {
              return hostedPublicHtml(req, env, renderUnavailableHtml(origin), 404);
            }
            return serveHostedPublicSlug({
              req,
              env,
              username: publicPath.username,
              slug: publicPath.slug,
              origin,
              view: parseProfileView(url.searchParams.get("view")),
              html: hostedPublicHtml,
            });
          }
          const view = parseProfileView(url.searchParams.get("view"));
          // The hosted root must never block the hero on profile data. Give the
          // owner lookup a short budget and fall back to the stable guest shell
          // (hero + SEO links + accessible placeholder) on slow or missing data.
          if (publicPath.username === null) {
            const load = loadPublicProfile(env, null).catch(() => null);
            let timer: ReturnType<typeof setTimeout> | undefined;
            const profile = await Promise.race([
              load,
              new Promise<null>((resolve) => {
                timer = setTimeout(() => resolve(null), 250);
              }),
            ]);
            if (timer) clearTimeout(timer);
            if (!profile) return hostedPublicHtml(req, env, renderGuestShellHtml({ origin, view }));
            return hostedPublicHtml(
              req,
              env,
              renderPublicProfileHtml({ profile, origin, view, isRoot: true }),
            );
          }
          const profile = await loadPublicProfile(env, publicPath.username);
          if (!profile) return hostedPublicHtml(req, env, renderUnavailableHtml(origin), 404);
          return hostedPublicHtml(req, env, renderPublicProfileHtml({ profile, origin, view }));
        }
      }

      // Everything else — serve the SPA via the ASSETS binding. Only this
      // Notable app shell is eligible for preview title rewriting.
      const asset = await env.ASSETS.fetch(req);
      if (isShareTokenPage(url.pathname)) {
        return markNotableHtml(await withShareDiscoveryHeaders(asset));
      }
      const contentType = (asset.headers.get("content-type") ?? "").toLowerCase();
      if (asset.body && contentType.includes("text/html")) return markNotableHtml(asset);
      return asset;
    })();

    // Every preview response gets the robots header. Only marked Notable HTML
    // (app shell and server-rendered pages) receives the [PR #N] title prefix;
    // downloads, API responses and user sites keep their exact bytes.
    const preview = deployment.config.preview;
    return preview
      ? await withPreviewResponse(response, preview.prNumber, {
          sha: env.PREVIEW_SHA,
          method: req.method,
        })
      : stripNotableMarkers(response);
  },

  // Daily cron (`0 4 * * *`): permanently delete Trash entries older than
  // the 30-day retention window, then reconcile a bounded batch of hosted
  // storage counters. `waitUntil` lets the work finish after the handler
  // returns.
  async scheduled(
    _event: ScheduledController,
    env: AppEnv["Bindings"],
    ctx: ExecutionContext,
  ): Promise<void> {
    // Preview deployments have dedicated per-PR D1/R2 bindings but share the
    // Development Clerk instance. Skip destructive scheduled cleanup so a PR
    // Worker can never mutate shared Clerk users or disposable preview data.
    const deployment = resolveDeploymentConfig(env);
    if (!deployment.ok || deployment.config.preview) return;
    ctx.waitUntil(
      purgeExpired(env, Date.now()).catch((e) => console.error("purgeExpired failed", e)),
    );
    ctx.waitUntil(
      reconcileHostedStorage(env).catch((e) => console.error("reconcileHostedStorage failed", e)),
    );
    ctx.waitUntil(
      runHostedAccountDeletionCleanup(env).catch((e) =>
        console.error("runHostedAccountDeletionCleanup failed", e),
      ),
    );
  },
};
