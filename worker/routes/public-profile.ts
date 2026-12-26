import { Hono } from "hono";
import * as filesRepo from "../db/repos/files";
import { resolveDeploymentConfig } from "../deployment";
import {
  loadPublicProfile,
  loadPublicPublishedItem,
  loadPublicThumbFile,
  PUBLIC_UNAVAILABLE,
  publicProfileJson,
  resolvePublicProfileOwner,
} from "../hosted-profile";
import { isPublicCanvasKind, publicCanvasDownload } from "../hosted-public-canvas";
import { mintPublicSiteSession } from "../hosted-public-sites";
import { normalizeHostedUsername } from "../hosted-username";
import {
  errorResponse,
  jsonResponse,
  r2ThumbKey,
  serveR2WithCache,
  streamFileResponse,
  streamRawFile,
} from "../lib/responses";
import { requireSession } from "../middleware/auth";
import type { AppEnv } from "../middleware/types";
import { streamNoteAttachmentResponse } from "../services/note-attachments";
import { duplicatePublicFile, publicDuplicateErrorResponse } from "../services/public-duplicate";

const r = new Hono<AppEnv>();

function unavailable() {
  return errorResponse(404, PUBLIC_UNAVAILABLE);
}

async function profileJson(env: AppEnv["Bindings"], username: string | null) {
  const deployment = resolveDeploymentConfig(env);
  if (!deployment.ok || deployment.config.mode !== "hosted") return unavailable();
  const profile = await loadPublicProfile(env, username);
  if (!profile) return unavailable();
  const response = jsonResponse(publicProfileJson(profile));
  response.headers.set("cache-control", "public, max-age=0, must-revalidate");
  return response;
}

r.get("/", async (c) => profileJson(c.env, null));

r.get("/:username/items/:slug", async (c) => {
  const deployment = resolveDeploymentConfig(c.env);
  if (!deployment.ok || deployment.config.mode !== "hosted") return unavailable();
  const item = await loadPublicPublishedItem(
    c.env,
    normalizeHostedUsername(c.req.param("username")),
    c.req.param("slug"),
  );
  if (!item) return unavailable();
  const response = jsonResponse({
    username: item.username,
    avatarUrl: item.avatarUrl,
    slug: item.slug,
    name: item.name,
    type: item.type,
    kind: item.kind,
    canonicalPath: item.canonicalPath,
    allowDownload: item.allowDownload,
    updatedAt: item.updatedAt,
    markdownHtml: item.markdownHtml,
    markdownSource: item.markdownSource,
    whiteboard: item.whiteboard,
    diagramXml: item.diagramXml,
    breadcrumbs: item.breadcrumbs,
    items: item.items.map((child) => ({
      type: child.type,
      name: child.name,
      slug: child.slug,
      kind: child.kind,
      sizeBytes: child.sizeBytes,
      itemCount: child.itemCount,
      updatedAt: child.updatedAt,
      previewUrl: child.hasThumb ? `/api/public/${item.username}/thumbs/${child.id}` : null,
    })),
    parentPath: item.parentPath,
    mime: item.mime,
    sizeBytes: item.sizeBytes,
    siteEntry: item.siteEntry,
  });
  response.headers.set("cache-control", "public, max-age=0, must-revalidate");
  return response;
});

r.get("/:username/notes/:slug/attachments/:attachmentId", async (c) => {
  const deployment = resolveDeploymentConfig(c.env);
  if (!deployment.ok || deployment.config.mode !== "hosted") return unavailable();
  const item = await loadPublicPublishedItem(
    c.env,
    normalizeHostedUsername(c.req.param("username")),
    c.req.param("slug"),
  );
  if (item?.kind !== "notes" || !item.fileId) return unavailable();
  const response = await streamNoteAttachmentResponse(
    c.env,
    item.fileId,
    c.req.param("attachmentId"),
    { request: c.req.raw },
  );
  response.headers.set("cache-control", "public, max-age=0, must-revalidate");
  return response;
});

r.get("/:username/items/:slug/download", async (c) => {
  const deployment = resolveDeploymentConfig(c.env);
  if (!deployment.ok || deployment.config.mode !== "hosted") return unavailable();
  const item = await loadPublicPublishedItem(
    c.env,
    normalizeHostedUsername(c.req.param("username")),
    c.req.param("slug"),
  );
  if (!item?.fileId || !isPublicCanvasKind(item.kind)) return unavailable();
  if (!item.allowDownload) return errorResponse(403, "downloads disabled for this publication");
  if (!item.whiteboard && item.diagramXml === null) return unavailable();
  return publicCanvasDownload(item.name, {
    whiteboard: item.whiteboard,
    diagramXml: item.diagramXml,
  });
});

r.get("/:username/notes/:slug/download", async (c) => {
  const deployment = resolveDeploymentConfig(c.env);
  if (!deployment.ok || deployment.config.mode !== "hosted") return unavailable();
  const item = await loadPublicPublishedItem(
    c.env,
    normalizeHostedUsername(c.req.param("username")),
    c.req.param("slug"),
  );
  if (item?.kind !== "notes" || !item.fileId) return unavailable();
  if (!item.allowDownload) return errorResponse(403, "downloads disabled for this publication");
  const owner = await resolvePublicProfileOwner(
    c.env,
    normalizeHostedUsername(c.req.param("username")),
  );
  if (!owner) return unavailable();
  const file = await filesRepo.findById(c.env, owner.userId, item.fileId);
  if (!file) return unavailable();
  const response = await streamFileResponse(c.env, file, { download: true });
  response.headers.set("cache-control", "no-store");
  return response;
});

// Authenticated private duplication of an eligible Public file. Never
// registered in self-hosted mode; the session middleware enforces an active
// hosted member before the service rechecks Public access and capabilities.
r.post(
  "/:username/items/:slug/duplicate",
  async (c, next) => {
    const deployment = resolveDeploymentConfig(c.env);
    if (!deployment.ok || deployment.config.mode !== "hosted") return unavailable();
    return await requireSession(c, next);
  },
  async (c) => {
    const owner = c.get("session").userId;
    const username = normalizeHostedUsername(c.req.param("username"));
    const slug = c.req.param("slug");
    try {
      const result = await duplicatePublicFile(c.env, owner, username, slug);
      const response = jsonResponse(result);
      response.headers.set("cache-control", "no-store");
      return response;
    } catch (error) {
      const handled = publicDuplicateErrorResponse(error);
      if (handled) return handled;
      throw error;
    }
  },
);

r.post("/:username/:slug/render-session", async (c) => {
  const deployment = resolveDeploymentConfig(c.env);
  if (!deployment.ok || deployment.config.mode !== "hosted") return unavailable();
  const session = await mintPublicSiteSession(
    c.env,
    normalizeHostedUsername(c.req.param("username")),
    c.req.param("slug"),
  );
  if (!session) return unavailable();
  const response = jsonResponse(session);
  response.headers.set("cache-control", "no-store");
  return response;
});

r.get("/:username/files/:slug/raw", async (c) => {
  const deployment = resolveDeploymentConfig(c.env);
  if (!deployment.ok || deployment.config.mode !== "hosted") return unavailable();
  const item = await loadPublicPublishedItem(
    c.env,
    normalizeHostedUsername(c.req.param("username")),
    c.req.param("slug"),
  );
  if (item?.kind !== "file" || !item.fileId) return unavailable();
  const owner = await resolvePublicProfileOwner(
    c.env,
    normalizeHostedUsername(c.req.param("username")),
  );
  if (!owner) return unavailable();
  const file = await filesRepo.findById(c.env, owner.userId, item.fileId);
  if (file?.kind !== "file") return unavailable();
  const response = await streamRawFile(c.env, file, { request: c.req.raw });
  response.headers.delete("x-file-id");
  response.headers.set("cache-control", "no-store");
  return response;
});

r.get("/:username/files/:slug/download", async (c) => {
  const deployment = resolveDeploymentConfig(c.env);
  if (!deployment.ok || deployment.config.mode !== "hosted") return unavailable();
  const item = await loadPublicPublishedItem(
    c.env,
    normalizeHostedUsername(c.req.param("username")),
    c.req.param("slug"),
  );
  if (item?.kind !== "file" || !item.fileId) return unavailable();
  if (!item.allowDownload) return errorResponse(403, "downloads disabled for this publication");
  const owner = await resolvePublicProfileOwner(
    c.env,
    normalizeHostedUsername(c.req.param("username")),
  );
  if (!owner) return unavailable();
  const file = await filesRepo.findById(c.env, owner.userId, item.fileId);
  if (file?.kind !== "file") return unavailable();
  const response = await streamRawFile(c.env, file, { download: true, request: c.req.raw });
  response.headers.delete("x-file-id");
  response.headers.set("cache-control", "no-store");
  return response;
});

r.get("/:username/thumbs/:fileId", async (c) => {
  const deployment = resolveDeploymentConfig(c.env);
  if (!deployment.ok || deployment.config.mode !== "hosted") return unavailable();
  const file = await loadPublicThumbFile(
    c.env,
    normalizeHostedUsername(c.req.param("username")),
    c.req.param("fileId"),
  );
  if (!file) return unavailable();
  return serveR2WithCache(c.env, null, c.req.raw, r2ThumbKey(file.id), { cache: false });
});

r.get("/:username", async (c) =>
  profileJson(c.env, normalizeHostedUsername(c.req.param("username"))),
);

export default r;
