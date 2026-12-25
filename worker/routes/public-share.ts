// Public, token-gated share endpoints mounted at `/api/share`.
//
// Every route here uses the share-token middleware which:
//   * resolves `:token` against the `shares` table
//   * 404s on missing/expired/revoked
//   * narrows by target type (file vs folder) when requested
//   * fires `last_accessed_at` via `ctx.waitUntil`
//
// The middleware exposes the resolved `ShareRow` on `c.var.share`.
// Visitor links are read-only in both editions: every write method is
// rejected after token resolution, and every read re-checks target ownership
// and subtree membership.

import { Hono } from "hono";
import * as filesRepo from "../db/repos/files";
import * as foldersRepo from "../db/repos/folders";
import * as tagsRepo from "../db/repos/tags";
import * as usersRepo from "../db/repos/users";
import { shareRenderPayload, signRender } from "../lib/crypto";
import {
  errorResponse,
  jsonResponse,
  r2ThumbKey,
  serveR2WithCache,
  streamFileResponse,
  streamRawFile,
} from "../lib/responses";
import { requireShareToken } from "../middleware/share-token";
import type { AppEnv } from "../middleware/types";
import { streamNoteAttachmentResponse } from "../services/note-attachments";
import type { FilePreview, FolderRow, ShareRow } from "../types";
import { rowToFolderMeta, rowToMeta } from "../types";

const r = new Hono<AppEnv>();

// Every token read (JSON, blobs, attachments, thumbnails) must not be served
// from a stale browser or edge cache after revocation, expiry or a move out of
// the shared subtree.
r.use("*", async (c, next) => {
  await next();
  c.header("cache-control", "no-store");
  c.header("x-robots-tag", "noindex, nofollow");
});

// ─── Per-route token resolution ────────────────────────────────────
//
// Hono mounts middleware that runs before the matched handler. We
// register `requireShareToken` per-route (rather than `r.use("*", …)`)
// because each endpoint needs slightly different opts (target-type
// narrowing, custom 404 messages).

// ─── /api/share/:token ─────────────────────────────────────────────
// File-share: stream the blob with `x-share-*` headers.
// Folder-share: render the subtree listing with the same headers.
r.get("/:token", requireShareToken(), async (c) => {
  const tk = c.get("share");
  if (tk.target_type === "file") {
    const file = await filesRepo.findById(c.env, tk.owner, tk.target_id);
    if (!file) return errorResponse(404, "file not found");
    if (c.req.query("permission") === "download") return downloadPermission(tk);
    const sharedBy = await usersRepo.displayName(c.env, tk.owner);
    const resp = await streamFileResponse(c.env, file);
    return mergeShareHeaders(resp, tk, sharedBy);
  }
  const sharedBy = await usersRepo.displayName(c.env, tk.owner);
  const resp = await renderFolderShareListing(c.env, tk, sharedBy);
  return mergeShareHeaders(resp, tk, sharedBy);
});

// File-share thumbnail (file-share only).
r.get(
  "/:token/thumb",
  requireShareToken({ target: "file", targetMismatchMessage: "no thumbnail" }),
  async (c) => {
    const tk = c.get("share");
    const file = await filesRepo.findById(c.env, tk.owner, tk.target_id);
    if (!file?.has_thumb) return errorResponse(404, "no thumbnail");
    return await serveR2WithCache(c.env, null, c.req.raw, r2ThumbKey(file.id), { cache: false });
  },
);

// POST /api/share/:token/render-session — mint a short-lived signed
// URL prefix for a static-site file behind a file share. The visitor
// is redirected to `prefix + manifest.entry`. Revoking the share
// immediately kills outstanding sessions (the render route re-checks
// `findActive` on every request).
r.post(
  "/:token/render-session",
  requireShareToken({ target: "file", targetMismatchMessage: "not a file share" }),
  async (c) => {
    const tk = c.get("share");
    const file = await filesRepo.findById(c.env, tk.owner, tk.target_id);
    if (!file) return errorResponse(404, "file not found");
    if (file.kind !== "static-site") return errorResponse(400, "file is not a static-site");
    const signed = await signRender(c.env.SESSION_SECRET, shareRenderPayload(tk.token, file.id));
    return jsonResponse({
      prefix: `/shared/${tk.token}/${signed.sig}/`,
      expiresAt: signed.expiresAt,
    });
  },
);

// POST /api/share/:token/files/:fileId/render-session — folder-share
// analogue. The folder share must cover the requested file; the file
// itself must be a static-site. URL shape is
// `/shared/:token/files/:fileId/:sig/<relpath>` to disambiguate from
// the file-share URL shape (which has no `files` segment).
r.post(
  "/:token/files/:fileId/render-session",
  requireShareToken({ target: "folder", targetMismatchMessage: "not a folder share" }),
  async (c) => {
    const tk = c.get("share");
    const fileId = c.req.param("fileId");
    if (!fileId) return errorResponse(404, "file not in shared folder");
    if (!(await foldersRepo.fileInSubtree(c.env, tk.owner, fileId, tk.target_id))) {
      return errorResponse(404, "file not in shared folder");
    }
    const file = await filesRepo.findById(c.env, tk.owner, fileId);
    if (!file) return errorResponse(404, "file not found");
    if (file.kind !== "static-site") return errorResponse(400, "file is not a static-site");
    const signed = await signRender(c.env.SESSION_SECRET, shareRenderPayload(tk.token, file.id));
    return jsonResponse({
      prefix: `/shared/${tk.token}/files/${file.id}/${signed.sig}/`,
      expiresAt: signed.expiresAt,
    });
  },
);

// File-share raw bytes of an uploaded file (kind "file"), inline — the
// viewer path (image/PDF/video preview). Read-only; `allow_download` only
// gates the attachment endpoint below. HTML/SVG are CSP-sandboxed.
r.get(
  "/:token/raw",
  requireShareToken({ target: "file", targetMismatchMessage: "not a file share" }),
  async (c) => {
    const tk = c.get("share");
    const file = await filesRepo.findById(c.env, tk.owner, tk.target_id);
    if (!file) return errorResponse(404, "file not found");
    if (file.kind !== "file") return errorResponse(400, "not an uploaded file");
    return await streamRawFile(c.env, file, { request: c.req.raw });
  },
);

// File-share download (file-share only, allow_download required).
r.get(
  "/:token/download",
  requireShareToken({ target: "file", targetMismatchMessage: "not a file share" }),
  async (c) => {
    const tk = c.get("share");
    if (!tk.allow_download) return errorResponse(403, "downloads disabled for this share");
    const file = await filesRepo.findById(c.env, tk.owner, tk.target_id);
    if (!file) return errorResponse(404, "file not found");
    return await streamFileResponse(c.env, file, { download: true });
  },
);

// ─── /api/share/:token/folders (folder-share listing) ────────────
r.get(
  "/:token/folders",
  requireShareToken({ target: "folder", targetMismatchMessage: "not a folder share" }),
  async (c) => {
    const tk = c.get("share");
    const folders = await foldersRepo.loadSubtree(c.env, tk.owner, tk.target_id);
    const folderTags = await tagsRepo.collectForMany(
      c.env,
      "folder",
      folders.map((f) => f.id),
    );
    const out = folders.map((f) =>
      rowToFolderMeta(
        {
          ...f,
          parent_id: f.id === tk.target_id ? null : f.parent_id,
          starred_at: null,
          pinned_at: null,
        },
        { tags: folderTags.get(f.id) ?? [] },
      ),
    );
    return jsonResponse({ folders: out });
  },
);

// ─── /api/share/:token/files/:fileId(/thumb|/download)? ──────────
// Folder-share child file endpoints.
async function ensureFolderShareCoversFile(
  env: AppEnv["Bindings"],
  tk: ShareRow,
  fileId: string,
): Promise<boolean> {
  if (tk.target_type !== "folder") return false;
  return await foldersRepo.fileInSubtree(env, tk.owner, fileId, tk.target_id);
}

// Shared editors resolve only the current note's attachment URLs. Listing
// attachments and making standalone copies remain owner actions.
async function coversNote(env: AppEnv["Bindings"], tk: ShareRow, id: string) {
  const covered =
    tk.target_type === "file"
      ? tk.target_id === id
      : await ensureFolderShareCoversFile(env, tk, id);
  return covered && (await filesRepo.findById(env, tk.owner, id))?.kind === "notes";
}

r.get("/:token/files/:fileId/attachments/:attachmentId", requireShareToken(), async (c) => {
  const { fileId, attachmentId } = c.req.param();
  if (!(await coversNote(c.env, c.get("share"), fileId)))
    return errorResponse(404, "note not found");
  return streamNoteAttachmentResponse(c.env, fileId, attachmentId, { request: c.req.raw });
});

r.get("/:token/files/:fileId", requireShareToken(), async (c) => {
  const tk = c.get("share");
  const fileId = c.req.param("fileId");
  if (!fileId) return errorResponse(404, "file not in shared folder");
  if (!(await ensureFolderShareCoversFile(c.env, tk, fileId))) {
    return errorResponse(404, "file not in shared folder");
  }
  const file = await filesRepo.findById(c.env, tk.owner, fileId);
  if (!file) return errorResponse(404, "file not found");
  if (c.req.query("permission") === "download") return downloadPermission(tk);
  const resp = await streamFileResponse(c.env, file);
  const merged = new Headers(resp.headers);
  merged.set("x-share-permission", "read");
  merged.set("x-share-allow-download", tk.allow_download ? "1" : "0");
  setSharedByHeader(merged, await usersRepo.displayName(c.env, tk.owner));
  setExpiresHeader(merged, tk);
  return new Response(resp.body, { status: resp.status, headers: merged });
});

r.get("/:token/files/:fileId/thumb", requireShareToken(), async (c) => {
  const tk = c.get("share");
  const fileId = c.req.param("fileId");
  if (!fileId) return errorResponse(404, "file not in shared folder");
  if (!(await ensureFolderShareCoversFile(c.env, tk, fileId))) {
    return errorResponse(404, "file not in shared folder");
  }
  const file = await filesRepo.findById(c.env, tk.owner, fileId);
  if (!file?.has_thumb) return errorResponse(404, "no thumbnail");
  return await serveR2WithCache(c.env, null, c.req.raw, r2ThumbKey(file.id), { cache: false });
});

r.get("/:token/files/:fileId/raw", requireShareToken(), async (c) => {
  const tk = c.get("share");
  const fileId = c.req.param("fileId");
  if (!fileId) return errorResponse(404, "file not in shared folder");
  if (!(await ensureFolderShareCoversFile(c.env, tk, fileId))) {
    return errorResponse(404, "file not in shared folder");
  }
  const file = await filesRepo.findById(c.env, tk.owner, fileId);
  if (!file) return errorResponse(404, "file not found");
  if (file.kind !== "file") return errorResponse(400, "not an uploaded file");
  return await streamRawFile(c.env, file, { request: c.req.raw });
});

r.get("/:token/files/:fileId/download", requireShareToken(), async (c) => {
  const tk = c.get("share");
  const fileId = c.req.param("fileId");
  if (!fileId) return errorResponse(404, "file not in shared folder");
  if (!tk.allow_download) return errorResponse(403, "downloads disabled for this share");
  if (!(await ensureFolderShareCoversFile(c.env, tk, fileId))) {
    return errorResponse(404, "file not in shared folder");
  }
  const file = await filesRepo.findById(c.env, tk.owner, fileId);
  if (!file) return errorResponse(404, "file not found");
  return await streamFileResponse(c.env, file, { download: true });
});

// ─── Token-based writes: rejected ─────────────────────────────────
// Read is the only visitor permission. Resolve the token first so
// missing/expired/revoked links stay an opaque 404, then reject every write
// for active links regardless of a legacy stored permission.
const activeShareToken = requireShareToken();
const rejectTokenWrite = () => errorResponse(403, "shared links are read-only");
const registerRejectedWrite = (method: "POST" | "PUT" | "PATCH" | "DELETE", route: string) => {
  r.on(method, route, activeShareToken, rejectTokenWrite);
};

for (const [method, route] of [
  ["PUT", "/:token"],
  ["PATCH", "/:token"],
  ["DELETE", "/:token"],
  ["POST", "/:token/files"],
  ["POST", "/:token/folders"],
  ["POST", "/:token/files/:fileId/attachments"],
  ["PUT", "/:token/files/:fileId"],
  ["DELETE", "/:token/files/:fileId"],
] as const) {
  registerRejectedWrite(method, route);
}
for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
  registerRejectedWrite(method, "/:token/*");
}

// ─── helpers ─────────────────────────────────────────────────────────

type SharedBy = { firstName: string; lastName: string } | null;

function downloadPermission(tk: ShareRow): Response {
  return new Response(null, {
    status: 204,
    headers: {
      "cache-control": "no-store",
      "x-share-allow-download": tk.allow_download ? "1" : "0",
    },
  });
}

// "Shared by" travels as `x-share-shared-by`: URI-encoded JSON
// `{"firstName","lastName"}` (names may be non-ASCII, same encoding as
// `x-file-name`). Omitted when the owner has no display name. Never
// carries the email.
function setSharedByHeader(headers: Headers, sharedBy: SharedBy): void {
  if (sharedBy) headers.set("x-share-shared-by", encodeURIComponent(JSON.stringify(sharedBy)));
}

// `x-share-expires-at`: unix-ms when the link stops working, "" = never.
function setExpiresHeader(headers: Headers, tk: ShareRow): void {
  headers.set("x-share-expires-at", tk.expires_at === null ? "" : String(tk.expires_at));
}

function mergeShareHeaders(resp: Response, tk: ShareRow, sharedBy: SharedBy): Response {
  const merged = new Headers(resp.headers);
  merged.set("x-share-target-type", tk.target_type);
  merged.set("x-share-permission", "read");
  merged.set("x-share-allow-download", tk.allow_download ? "1" : "0");
  setSharedByHeader(merged, sharedBy);
  setExpiresHeader(merged, tk);
  return new Response(resp.body, { status: resp.status, headers: merged });
}

async function renderFolderShareListing(
  env: AppEnv["Bindings"],
  tk: ShareRow,
  sharedBy: SharedBy,
): Promise<Response> {
  const owner = tk.owner;
  const rootId = tk.target_id;
  const folders = await foldersRepo.loadSubtree(env, owner, rootId);
  if (folders.length === 0) return errorResponse(404, "folder not found");
  // The first row is the root folder per `loadSubtree` ordering, but we
  // don't rely on order — find by id.
  const rootRow: FolderRow = folders.find((f) => f.id === rootId) || folders[0];
  const folderIds = folders.map((f) => f.id);
  const files = await foldersRepo.loadFilesInFolders(env, owner, folderIds);
  const fileTags = await tagsRepo.collectForMany(
    env,
    "file",
    files.map((s) => s.id),
  );
  const folderTags = await tagsRepo.collectForMany(env, "folder", folderIds);

  // Compute per-folder top-3 previews (most recently updated files).
  // The full files array is already in memory — doing it client-side
  // here is cheaper than another DB query.
  const previewsByFolder = new Map<string, FilePreview[]>();
  const sortedFiles = [...files].sort((a, b) => b.updated_at - a.updated_at);
  for (const s of sortedFiles) {
    if (!s.folder_id) continue;
    const arr = previewsByFolder.get(s.folder_id) ?? [];
    if (arr.length >= 3) continue;
    arr.push({
      id: s.id,
      kind: s.kind,
      hasThumb: s.has_thumb,
      thumbUpdatedAt: s.thumb_updated_at,
    });
    previewsByFolder.set(s.folder_id, arr);
  }

  // Scrub parent_id on the root so the public client doesn't see the
  // owner's outer hierarchy.
  const folderOut = folders.map((f) => {
    const parent = f.id === rootId ? null : f.parent_id;
    return rowToFolderMeta(
      { ...f, parent_id: parent, starred_at: null, pinned_at: null },
      {
        tags: folderTags.get(f.id) ?? [],
        fileCount: files.filter((s) => s.folder_id === f.id).length,
        subfolderCount: folders.filter((c) => c.parent_id === f.id).length,
        previews: previewsByFolder.get(f.id) ?? [],
      },
    );
  });

  return jsonResponse({
    share: {
      token: tk.token,
      permission: "read",
      allowDownload: tk.allow_download,
      label: tk.label,
      sharedBy,
      expiresAt: tk.expires_at,
    },
    root: rowToFolderMeta(
      { ...rootRow, parent_id: null, starred_at: null, pinned_at: null },
      {
        tags: folderTags.get(rootRow.id) ?? [],
        fileCount: files.filter((s) => s.folder_id === rootRow.id).length,
        subfolderCount: folders.filter((c) => c.parent_id === rootRow.id).length,
        previews: previewsByFolder.get(rootRow.id) ?? [],
      },
    ),
    folders: folderOut,
    // Stars are the owner's private state: visitors always see `null`.
    files: files.map((s) => rowToMeta({ ...s, starred_at: null }, fileTags.get(s.id) ?? [])),
  });
}

export default r;
