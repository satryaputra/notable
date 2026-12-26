// Public HTML-site rendering for hosted publications.
//
// Canonical `/:username/:slug` addresses redirect into a signed, cookie-less
// `/public-sites/:username/:slug/:sig/<relpath>` context so relative assets
// resolve. Every asset request rechecks live publication access. Responses
// are sandboxed without `allow-same-origin` so site scripts cannot use the
// workspace session, and `cache-control: no-store` so withdrawal, Trash and
// suspension take effect on the next request.

import { Hono } from "hono";
import * as filesRepo from "./db/repos/files";
import { loadPublicPublishedItem, resolvePublicProfileOwner } from "./hosted-profile";
import { publicRenderPayload, signRender, verifyRender } from "./lib/crypto";
import { errorResponse } from "./lib/responses";
import type { AppEnv } from "./middleware/types";
import { r2StaticSiteAssetKey, readManifest } from "./services/static-site";
import type { Env, FileRow, StaticSiteFileBlob } from "./types";

function encodeAssetPath(relpath: string): string {
  return relpath
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export async function mintPublicSiteLocation(
  env: Env,
  username: string,
  slug: string,
  fileId: string,
): Promise<string | null> {
  const manifest = await readManifest(env, fileId);
  if (!manifest) return null;
  const signed = await signRender(env.SESSION_SECRET, publicRenderPayload(username, slug, fileId));
  const entry = encodeAssetPath(manifest.entry) || encodeAssetPath("index.html");
  return `/public-sites/${encodeURIComponent(username)}/${encodeURIComponent(slug)}/${signed.sig}/${entry}`;
}

export async function mintPublicSiteSession(
  env: Env,
  username: string,
  slug: string,
): Promise<{ prefix: string; expiresAt: number; entry: string } | null> {
  const item = await loadPublicPublishedItem(env, username, slug);
  if (item?.kind !== "static-site" || !item.fileId) return null;
  const manifest = await readManifest(env, item.fileId);
  if (!manifest) return null;
  const signed = await signRender(
    env.SESSION_SECRET,
    publicRenderPayload(username, slug, item.fileId),
  );
  return {
    prefix: `/public-sites/${encodeURIComponent(username)}/${encodeURIComponent(slug)}/${signed.sig}/`,
    expiresAt: signed.expiresAt,
    entry: manifest.entry,
  };
}

const publicSites = new Hono<AppEnv>();

publicSites.use("*", async (c, next) => {
  await next();
  c.header("cache-control", "no-store");
});

publicSites.get("/:username/:slug/:sig/:path{.*}", async (c) => {
  const username = c.req.param("username");
  const slug = c.req.param("slug");
  const sig = c.req.param("sig");
  const relpath = c.req.param("path") ?? "";
  if (!username || !slug || !sig) return errorResponse(404, "not found");

  const item = await loadPublicPublishedItem(c.env, username, slug);
  if (item?.kind !== "static-site" || !item.fileId) return errorResponse(404, "not found");

  const owner = await resolvePublicProfileOwner(c.env, username);
  if (!owner) return errorResponse(404, "not found");
  const row = await filesRepo.findById(c.env, owner.userId, item.fileId);
  if (row?.kind !== "static-site") return errorResponse(404, "not found");

  const ok = await verifyRender(
    c.env.SESSION_SECRET,
    sig,
    publicRenderPayload(username, slug, row.id),
  );
  if (!ok) return errorResponse(404, "not found");

  return await servePublicAsset(c.env, row, relpath);
});

async function servePublicAsset(env: Env, row: FileRow, relpath: string): Promise<Response> {
  const manifest = await readManifest(env, row.id);
  if (!manifest) return errorResponse(404, "not found");
  const resolved = resolveAssetPath(manifest, relpath);
  if (!resolved) return errorResponse(404, "asset not found");
  const obj = await env.R2.get(r2StaticSiteAssetKey(row.id, resolved.path));
  if (!obj) return errorResponse(404, "asset missing in R2");

  const headers = new Headers();
  headers.set("content-type", resolved.contentType);
  headers.set("cache-control", "no-store");
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-frame-options", "SAMEORIGIN");
  headers.set("referrer-policy", "no-referrer");
  headers.set(
    "content-security-policy",
    "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads allow-pointer-lock; " +
      "default-src 'self' data: blob: https:; " +
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob: https:; " +
      "style-src 'self' 'unsafe-inline' data: blob: https:; " +
      "img-src 'self' data: blob: https:; " +
      "font-src 'self' data: blob: https:; " +
      "frame-ancestors 'self'",
  );
  // The sandboxed document has an opaque origin. Module scripts and fonts
  // need CORS; these signed assets are public and never use credentials.
  headers.set("access-control-allow-origin", "*");
  if (obj.httpEtag) headers.set("etag", obj.httpEtag);
  return new Response(obj.body, { headers });
}

function resolveAssetPath(
  manifest: StaticSiteFileBlob,
  relpath: string,
): { path: string; contentType: string } | null {
  let p = relpath.replace(/^\/+/, "");
  const byPath = new Map(manifest.assets.map((a) => [a.path, a]));
  if (p === "" || p === "/") {
    const hit = byPath.get(manifest.entry);
    return hit ? { path: hit.path, contentType: hit.contentType } : null;
  }
  if (p.endsWith("/")) p = `${p}index.html`;
  const hit = byPath.get(p);
  return hit ? { path: hit.path, contentType: hit.contentType } : null;
}

export { publicSites };
