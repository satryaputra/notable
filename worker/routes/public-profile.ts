import { Hono } from "hono";
import * as filesRepo from "../db/repos/files";
import { resolveDeploymentConfig } from "../deployment";
import {
  loadPublicProfile,
  loadPublicPublishedItem,
  PUBLIC_UNAVAILABLE,
  publicProfileJson,
} from "../hosted-profile";
import { errorResponse, jsonResponse, r2ThumbKey, serveR2WithCache } from "../lib/responses";
import type { AppEnv } from "../middleware/types";

const r = new Hono<AppEnv>();

r.get("/:username/items/:slug", async (c) => {
  const deployment = resolveDeploymentConfig(c.env);
  if (!deployment.ok || deployment.config.mode !== "hosted") {
    return errorResponse(404, PUBLIC_UNAVAILABLE);
  }
  const item = await loadPublicPublishedItem(c.env, c.req.param("username"), c.req.param("slug"));
  if (!item) return errorResponse(404, PUBLIC_UNAVAILABLE);
  const response = jsonResponse({
    username: item.username,
    avatarUrl: item.avatarUrl,
    slug: item.slug,
    name: item.name,
    type: item.type,
    kind: item.kind,
    canonicalPath: item.canonicalPath,
  });
  response.headers.set("cache-control", "public, max-age=0, must-revalidate");
  return response;
});

r.get("/:username", async (c) => {
  const deployment = resolveDeploymentConfig(c.env);
  if (!deployment.ok || deployment.config.mode !== "hosted") {
    return errorResponse(404, PUBLIC_UNAVAILABLE);
  }
  const raw = c.req.param("username");
  const profile = await loadPublicProfile(c.env, raw === "home" ? null : raw);
  if (!profile) return errorResponse(404, PUBLIC_UNAVAILABLE);
  const response = jsonResponse(publicProfileJson(profile));
  response.headers.set("cache-control", "public, max-age=0, must-revalidate");
  return response;
});

r.get("/:username/thumbs/:fileId", async (c) => {
  const deployment = resolveDeploymentConfig(c.env);
  if (!deployment.ok || deployment.config.mode !== "hosted") {
    return errorResponse(404, PUBLIC_UNAVAILABLE);
  }
  const profile = await loadPublicProfile(c.env, c.req.param("username"));
  if (!profile) return errorResponse(404, PUBLIC_UNAVAILABLE);
  const fileId = c.req.param("fileId");
  const published = await c.env.DB.prepare(
    `SELECT p.owner AS owner FROM hosted_publications p
     JOIN files f ON f.id = ? AND f.owner = p.owner AND f.deleted_at IS NULL
     WHERE (p.target_type = 'file' AND p.target_id = f.id)
        OR (p.target_type = 'folder' AND p.target_id = f.folder_id)
     LIMIT 1`,
  )
    .bind(fileId)
    .first<{ owner: string }>();
  if (!published) return errorResponse(404, PUBLIC_UNAVAILABLE);
  const file = await filesRepo.findById(c.env, published.owner, fileId);
  if (!file?.has_thumb) return errorResponse(404, PUBLIC_UNAVAILABLE);
  return serveR2WithCache(c.env, null, c.req.raw, r2ThumbKey(file.id), { cache: false });
});

export default r;
