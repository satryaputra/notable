// Owner-side file routes mounted at `/api/files`.
//
// File shares (`/api/files/:id/shares`) are mounted from the shares
// route module — see `worker/routes/shares.ts`.
//
// R2 layout (historical key prefix `scenes/{id}.json` is preserved —
// see worker/lib/responses.ts and the 0002_files_rename migration):
//   scenes/{id}.json   -- the file blob
//   thumbs/{id}.svg    -- optional SVG thumbnail
//
// Versioning: every successful PUT bumps `version` in D1. Clients
// should send `If-Match: <version>`; mismatch returns 409 with the
// current row.

import { unzipSync } from "fflate";
import { Hono } from "hono";
import * as filesRepo from "../db/repos/files";
import * as foldersRepo from "../db/repos/folders";
import * as sharesRepo from "../db/repos/shares";
import * as tagsRepo from "../db/repos/tags";
import { resolveDeploymentConfig } from "../deployment";
import {
  assertMemberMayCreateKind,
  assertMemberMayUseHtmlSites,
  filePolicyErrorResponse,
  inferImportKind,
  validateImportedDrawio,
  validateImportedMarkdown,
} from "../hosted-file-policy";
import { newId, ownerRenderPayload, signRender } from "../lib/crypto";
import {
  errorResponse,
  jsonResponse,
  r2FileKey,
  r2ThumbKey,
  safeMime,
  serveR2WithCache,
  streamFileResponse,
  streamRawFile,
} from "../lib/responses";
import { now } from "../lib/util";
import { requireSession } from "../middleware/auth";
import { parseJson, parseJsonOrEmpty } from "../middleware/body";
import type { AppEnv } from "../middleware/types";
import {
  createFile,
  createUploadedFile,
  FileBlobConflictError,
  MAX_FILE_BYTES,
  MAX_THUMB_BYTES,
  MAX_UPLOAD_BYTES,
  mirrorRenameIntoExcalidrawBlob,
  normalizeImportedExcalidraw,
  putFileBlob,
  versionMismatchResponse,
} from "../services/file-blob";
import {
  getNoteAttachment,
  listNoteAttachments,
  streamNoteAttachmentResponse,
  uploadNoteAttachmentResponse,
} from "../services/note-attachments";
import { PublicationError } from "../services/publication";
import {
  applyMoveInheritance,
  hostedMode,
  loadEffectiveVisibility,
} from "../services/publication-inherit";
import {
  assertMemberAttachmentSize,
  assertMemberDocumentSize,
  assertMemberUploadSize,
  ensureFileThumbBytes,
  growthBytes,
  largestImageBytes,
  memberQuotaApplies,
  quotaErrorResponse,
  reconcileKnownFile,
  setFileThumbBytesStatement,
  withQuota,
} from "../services/quota";
import {
  applyDelete,
  applyReplaceAll,
  applySetEntry,
  applyUpserts,
  commitManifest,
  contentTypeForPath,
  deletePendingPaths,
  MAX_SITE_ASSET_BYTES,
  MAX_SITE_ASSET_COUNT,
  MAX_SITE_TOTAL_BYTES,
  type PendingAsset,
  readManifest,
  replaceStaticSiteAssets,
  StaticSiteError,
  upsertStaticSiteAssets,
  validateAssetPath,
} from "../services/static-site";
import { trashItems } from "../services/trash";
import type { FileKind, FileMeta, FileRow, StaticSiteFileBlob } from "../types";
import { normalizeFileKind, rowToMeta } from "../types";

const r = new Hono<AppEnv>();

r.use("*", requireSession);

// ─── List ────────────────────────────────────────────────────────────
//
// Query params:
//   folderId=<id>     — direct children of one folder
//   folderId=root     — files at the root level (folder_id IS NULL)
//   recursive=1       — combine with folderId=<id> for the whole subtree
//                       (ignored with folderId=root)
//   tag=<name>        — repeatable, AND-intersect by tag names
//   q=<text>          — case-insensitive name LIKE
//   starred=1         — only starred files, ordered by `starred_at DESC`
//   limit=<1..1000>   — max rows returned (applied after q/tag filters)
// No `folderId` param returns every file the caller owns. Trashed files
// never appear (the repo reads filter them out).
const MAX_LIST_LIMIT = 1000;

r.get("/", async (c) => {
  const owner = c.get("session").userId;
  const params = new URL(c.req.url).searchParams;

  let limit = MAX_LIST_LIMIT;
  const limitParam = params.get("limit");
  if (limitParam !== null) {
    const n = Number(limitParam);
    if (!Number.isInteger(n) || n < 1 || n > MAX_LIST_LIMIT) {
      return errorResponse(400, `limit must be an integer between 1 and ${MAX_LIST_LIMIT}`);
    }
    limit = n;
  }
  const starred = params.get("starred") === "1";

  const folderParam = params.get("folderId");
  const recursive = params.get("recursive") === "1";
  const tagFilters = params
    .getAll("tag")
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  const q = (params.get("q") || "").trim();
  // Without post-filters the repo can apply `limit` in SQL; otherwise
  // fetch the capped set and trim after filtering.
  const sqlLimit = q || tagFilters.length > 0 ? MAX_LIST_LIMIT : limit;

  let rows: FileRow[];
  if (folderParam === "root") {
    rows = await filesRepo.listAtRoot(c.env, owner);
  } else if (folderParam) {
    if (recursive) {
      const ids = await foldersRepo.descendantIds(c.env, owner, folderParam);
      rows = await foldersRepo.loadFilesInFolders(c.env, owner, ids);
    } else {
      rows = await filesRepo.listInFolder(c.env, owner, folderParam);
    }
  } else {
    rows = await filesRepo.listForOwner(c.env, owner, { starred, limit: sqlLimit });
  }

  if (starred && folderParam) {
    rows = rows
      .filter((r) => r.starred_at !== null)
      .sort((a, b) => (b.starred_at ?? 0) - (a.starred_at ?? 0));
  }

  if (q) {
    const needle = q.toLowerCase();
    rows = rows.filter((r) => r.name.toLowerCase().includes(needle));
  }

  const tagMap = await tagsRepo.collectForMany(
    c.env,
    "file",
    rows.map((r) => r.id),
  );
  if (tagFilters.length > 0) {
    rows = rows.filter((row) => {
      const t = tagMap.get(row.id) ?? [];
      return tagFilters.every((needle) => t.includes(needle));
    });
  }
  if (rows.length > limit) rows = rows.slice(0, limit);

  const shareMap = await sharesRepo.countActiveByTarget(
    c.env,
    owner,
    "file",
    rows.map((r) => r.id),
  );
  const visibilityMap = await loadEffectiveVisibility(
    c.env,
    owner,
    rows.map((row) => ({ type: "file", id: row.id, parentId: row.folder_id ?? null })),
  );

  const out: FileMeta[] = rows.map((row) =>
    rowToMeta(row, tagMap.get(row.id) ?? [], {
      activeShareCount: shareMap.get(row.id) ?? 0,
      ...visibilityMap.get(`file:${row.id}`),
    }),
  );
  return jsonResponse({ files: out });
});

// ─── Create ──────────────────────────────────────────────────────────
interface CreateFileBody {
  name?: string;
  folderId?: string | null;
  tags?: string[];
  kind?: FileKind;
}

r.post("/", async (c) => {
  const owner = c.get("session").userId;
  const body = await parseJsonOrEmpty<CreateFileBody>(c);
  const folderId: string | null = body.folderId ?? null;
  if (folderId !== null) {
    if (!(await foldersRepo.existsForOwner(c.env, owner, folderId))) {
      return errorResponse(404, "folder not found");
    }
  }

  try {
    const meta = await createFile(
      c.env,
      owner,
      folderId,
      body.name || "Untitled",
      normalizeFileKind(body.kind),
      { tags: Array.isArray(body.tags) ? body.tags : undefined },
    );
    return jsonResponse(meta);
  } catch (error) {
    const policy = filePolicyErrorResponse(error);
    if (policy) return policy;
    const quota = quotaErrorResponse(error);
    if (quota) return quota;
    if (error instanceof PublicationError) return errorResponse(error.status, error.message);
    throw error;
  }
});

// ─── Import ──────────────────────────────────────────────────────────
//
// POST /api/files/import?name=<name>&folderId=<id>
//
// Body: the raw `.excalidraw` file, byte-for-byte as the user picked
// it. Creates an `excalidraw` file whose *initial* blob is the uploaded
// scene. Doing it in one request is the point: the create-then-PUT
// alternative would leave an empty file in the explorer whenever the
// PUT failed.
//
// The scene is normalized to Inkwell's stored blob shape (see
// `normalizeImportedExcalidraw`) so every downstream reader — download,
// rename mirroring, share rendering — sees the same shape the editor
// writes.
r.post("/import", async (c) => {
  const owner = c.get("session").userId;
  const params = new URL(c.req.url).searchParams;

  const folderId = params.get("folderId") || null;
  if (folderId !== null && !(await foldersRepo.existsForOwner(c.env, owner, folderId))) {
    return errorResponse(404, "folder not found");
  }

  const buf = await c.req.arrayBuffer();
  if (buf.byteLength === 0) return errorResponse(400, "empty body");
  if (buf.byteLength > MAX_FILE_BYTES) return errorResponse(413, "file too large");

  const name = (params.get("name") || "Untitled drawing").slice(0, 200);
  const kind = inferImportKind(name, params.get("kind"));
  const bytes = new Uint8Array(buf);

  try {
    await assertMemberMayCreateKind(c.env, owner, kind);
    if (kind === "notes") {
      const markdownError = validateImportedMarkdown(bytes);
      if (markdownError) return errorResponse(400, markdownError);
      const source = new TextDecoder().decode(bytes);
      const meta = await createFile(c.env, owner, folderId, name, "notes", {
        seed: { kind: "notes", format: "markdown-v1", source },
      });
      return jsonResponse(meta);
    }
    if (kind === "drawio") {
      const xml = new TextDecoder().decode(bytes);
      const drawioError = validateImportedDrawio(xml);
      if (drawioError) return errorResponse(400, drawioError);
      const meta = await createFile(c.env, owner, folderId, name, "drawio", {
        seed: { kind: "drawio", xml },
      });
      return jsonResponse(meta);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return errorResponse(400, "invalid JSON");
    }
    const blob = normalizeImportedExcalidraw(parsed, name);
    if (typeof blob === "string") return errorResponse(400, blob);
    const meta = await createFile(c.env, owner, folderId, name, "excalidraw", { seed: blob });
    return jsonResponse(meta);
  } catch (error) {
    const policy = filePolicyErrorResponse(error);
    if (policy) return policy;
    const quota = quotaErrorResponse(error);
    if (quota) return quota;
    if (error instanceof PublicationError) return errorResponse(error.status, error.message);
    throw error;
  }
});

// ─── Upload (generic file → kind "file") ─────────────────────────────
//
// POST /api/files/upload?name=<name>&folderId=<id>
//
// Body: the raw bytes (NOT multipart). Content-Type is stored as the
// file's `mime` (a `mime=` query param overrides it). `Content-Length`
// is required — the body is streamed to R2 without buffering — and must
// not exceed MAX_UPLOAD_BYTES (100 MB): 411 without it, 413 over the cap.
// Returns the new FileMeta (kind "file").
r.post("/upload", async (c) => {
  const owner = c.get("session").userId;
  const params = new URL(c.req.url).searchParams;

  const folderId = params.get("folderId") || null;
  if (folderId !== null && !(await foldersRepo.existsForOwner(c.env, owner, folderId))) {
    return errorResponse(404, "folder not found");
  }
  const name = (params.get("name") || "").trim();
  if (!name) return errorResponse(400, "name required");

  const lengthHeader = c.req.header("content-length");
  const size = lengthHeader === undefined ? Number.NaN : Number(lengthHeader);
  if (!Number.isInteger(size) || size < 0) return errorResponse(411, "Content-Length required");
  if (size > MAX_UPLOAD_BYTES) {
    return errorResponse(413, `file too large (max ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB)`);
  }

  const mime = safeMime(params.get("mime") || c.req.header("content-type"));
  try {
    await assertMemberMayCreateKind(c.env, owner, "file");
    await assertMemberUploadSize(c.env, owner, size, mime);
  } catch (error) {
    const policy = filePolicyErrorResponse(error);
    if (policy) return policy;
    const quota = quotaErrorResponse(error);
    if (quota) return quota;
    throw error;
  }
  try {
    const meta = await createUploadedFile(c.env, owner, folderId, name, {
      body: size === 0 ? null : c.req.raw.body,
      size,
      mime,
    });
    return jsonResponse(meta);
  } catch (error) {
    const policy = filePolicyErrorResponse(error);
    if (policy) return policy;
    const quota = quotaErrorResponse(error);
    if (quota) return quota;
    if (error instanceof PublicationError) return errorResponse(error.status, error.message);
    throw error;
  }
});

// ─── Read ────────────────────────────────────────────────────────────
// Metadata only — works for every kind (incl. uploaded files, whose blob
// has no JSON form).
r.get("/:id/meta", async (c) => {
  const owner = c.get("session").userId;
  const id = c.req.param("id");
  const row = await filesRepo.findById(c.env, owner, id);
  if (!row) return errorResponse(404, "file not found");
  const tags = await tagsRepo.listForEntity(c.env, "file", id);
  const shareMap = await sharesRepo.countActiveByTarget(c.env, owner, "file", [id]);
  const visibilityMap = await loadEffectiveVisibility(c.env, owner, [
    { type: "file", id, parentId: row.folder_id ?? null },
  ]);
  return jsonResponse(
    rowToMeta(row, tags, {
      activeShareCount: shareMap.get(id) ?? 0,
      ...visibilityMap.get(`file:${id}`),
    }),
  );
});

// Raw bytes of an uploaded file, inline, with the stored Content-Type.
// HTML/SVG/XML are served with `Content-Security-Policy: sandbox`.
r.get("/:id/raw", async (c) => {
  const owner = c.get("session").userId;
  const id = c.req.param("id");
  const row = await filesRepo.findById(c.env, owner, id);
  if (!row) return errorResponse(404, "file not found");
  if (row.kind !== "file") return errorResponse(400, "not an uploaded file");
  return await streamRawFile(c.env, row, { request: c.req.raw });
});

r.get("/:id", async (c) => {
  const owner = c.get("session").userId;
  const id = c.req.param("id");
  const row = await filesRepo.findById(c.env, owner, id);
  if (!row) return errorResponse(404, "file not found");
  if (row.kind === "file") {
    return errorResponse(415, "uploaded file has no JSON blob; use /raw, /download or /meta");
  }
  return await streamFileResponse(c.env, row, { includeFolderId: true });
});

r.get("/:id/download", async (c) => {
  const owner = c.get("session").userId;
  const id = c.req.param("id");
  const row = await filesRepo.findById(c.env, owner, id);
  if (!row) return errorResponse(404, "file not found");
  return await streamFileResponse(c.env, row, { download: true, includeFolderId: true });
});

// ─── Note-owned image attachments ───────────────────────────────────
//
// Stored under `note-attachments/<noteId>/` in R2 (not as `files`
// rows), so explorer lists/counts never include them. Owner-only and
// live-only: trashed notes 404 here while retaining their attachments
// through restore and until permanent deletion.
async function loadLiveNote(
  env: AppEnv["Bindings"],
  owner: string,
  id: string,
): Promise<FileRow | Response> {
  const row = await filesRepo.findById(env, owner, id);
  if (!row) return errorResponse(404, "file not found");
  if (row.kind !== "notes") return errorResponse(400, "file is not a note");
  return row;
}

r.post("/:id/attachments", async (c) => {
  const owner = c.get("session").userId;
  const loaded = await loadLiveNote(c.env, owner, c.req.param("id"));
  if (loaded instanceof Response) return loaded;
  return await uploadNoteAttachmentResponse(c.env, loaded.id, c.req.raw, owner);
});

r.post("/:id/attachments/:attachmentId/save", async (c) => {
  const owner = c.get("session").userId;
  const note = await loadLiveNote(c.env, owner, c.req.param("id"));
  if (note instanceof Response) return note;
  const attachment = await getNoteAttachment(c.env, note.id, c.req.param("attachmentId"));
  if (!attachment) return errorResponse(404, "attachment not found");
  const { obj, meta } = attachment;
  try {
    await assertMemberMayCreateKind(c.env, owner, "file");
    const copy = await createUploadedFile(c.env, owner, note.folder_id, meta.name, {
      body: obj.body,
      size: obj.size,
      mime: meta.mime,
    });
    return jsonResponse(copy);
  } catch (error) {
    const policy = filePolicyErrorResponse(error);
    if (policy) return policy;
    const quota = quotaErrorResponse(error);
    if (quota) return quota;
    throw error;
  }
});

r.get("/:id/attachments", async (c) => {
  const owner = c.get("session").userId;
  const loaded = await loadLiveNote(c.env, owner, c.req.param("id"));
  if (loaded instanceof Response) return loaded;
  const attachments = await listNoteAttachments(c.env, loaded.id);
  return jsonResponse({ attachments });
});

r.get("/:id/attachments/:attachmentId", async (c) => {
  const owner = c.get("session").userId;
  const loaded = await loadLiveNote(c.env, owner, c.req.param("id"));
  if (loaded instanceof Response) return loaded;
  return await streamNoteAttachmentResponse(c.env, loaded.id, c.req.param("attachmentId"), {
    request: c.req.raw,
  });
});

// ─── Update (full body) ──────────────────────────────────────────────
//
// Body validation, R2 write, version bump, and JSON response live in
// `services/file-blob.ts#putFileBlob`. Share-token writes are rejected
// in `worker/routes/public-share.ts`.
r.put("/:id", async (c) => {
  const owner = c.get("session").userId;
  const id = c.req.param("id");
  const row = await filesRepo.findById(c.env, owner, id);
  if (!row) return errorResponse(404, "file not found");
  return await putFileBlob(c.env, row, c.req.raw);
});

// ─── Patch (rename / move / retag) ───────────────────────────────────
interface PatchFileBody {
  name?: string;
  folderId?: string | null;
  tags?: string[];
  confirm?: boolean;
}

r.patch("/:id", async (c) => {
  const owner = c.get("session").userId;
  const id = c.req.param("id");
  const row = await filesRepo.findById(c.env, owner, id);
  if (!row) return errorResponse(404, "file not found");

  const body = await parseJson<PatchFileBody>(c);
  if (body instanceof Response) return body;

  let nextName = row.name;
  let nextFolder: string | null = row.folder_id;
  let moving = false;

  if (body.name !== undefined) {
    const trimmed = body.name.trim().slice(0, 200);
    if (!trimmed) return errorResponse(400, "name required");
    nextName = trimmed;
  }
  if (body.folderId !== undefined && body.folderId !== row.folder_id) {
    moving = true;
    if (hostedMode(c.env)) {
      return errorResponse(
        409,
        "Use the safe move preview and commit endpoints to move hosted content.",
      );
    }
    if (body.folderId === null) {
      nextFolder = null;
    } else {
      if (!(await foldersRepo.existsForOwner(c.env, owner, body.folderId))) {
        return errorResponse(404, "folder not found");
      }
      nextFolder = body.folderId;
    }
  }

  // Mirror the new name into the excalidraw blob's `appState.name`
  // before the D1 rename so a quota refusal leaves the previous name
  // and blob in place. We deliberately do NOT bump `files.version`
  // here — version is the autosave optimistic-concurrency token, and
  // bumping it would surface as spurious 409s in an open editor
  // mid-rename.
  // Excalidraw-only by design: drawio blobs carry an `mxfile`/`<diagram
  // name="…">` attribute that isn't surfaced in any Inkwell UI, so we
  // keep D1 as the canonical name and leave the XML untouched. Do NOT
  // add a drawio mirror here without first deciding whether the
  // `<diagram>` attr or any host-app metadata should track renames.
  let nextSizeBytes = row.size_bytes;
  let nextVersion = row.version;
  let nextCommittedKey = row.committed_key;
  if (body.name !== undefined && nextName !== row.name) {
    try {
      const mirrored = await mirrorRenameIntoExcalidrawBlob(c.env, row, nextName);
      nextSizeBytes = mirrored.sizeBytes;
      nextVersion = mirrored.version;
      nextCommittedKey = mirrored.committedKey;
    } catch (error) {
      if (error instanceof FileBlobConflictError) {
        const latest = await filesRepo.findById(c.env, owner, id);
        return await versionMismatchResponse(c.env, latest ?? row);
      }
      throw error;
    }
  }

  const ts = now();
  // Omit an unchanged folder_id: a rename-only PATCH must never write back
  // the previously read parent and undo a concurrent safe move.
  const patch: Partial<FileRow> = { name: nextName, updated_at: ts };
  if (moving) patch.folder_id = nextFolder;
  const renamed = await filesRepo.updateMetaIfUnchanged(
    c.env,
    owner,
    id,
    { version: nextVersion, size_bytes: nextSizeBytes, committed_key: nextCommittedKey },
    patch,
  );
  if (!renamed) {
    const latest = await filesRepo.findById(c.env, owner, id);
    return await versionMismatchResponse(c.env, latest ?? row);
  }
  if (moving) {
    try {
      await applyMoveInheritance(c.env, owner, [{ type: "file", id }]);
    } catch (error) {
      try {
        await c.env.DB.prepare(
          `UPDATE files SET folder_id = ?, updated_at = ?
           WHERE owner = ? AND id = ? AND folder_id IS ? AND deleted_at IS NULL`,
        )
          .bind(row.folder_id, now(), owner, id, nextFolder)
          .run();
        await applyMoveInheritance(c.env, owner, [{ type: "file", id }]);
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          "File move publication failed and could not be rolled back.",
        );
      }
      if (error instanceof PublicationError) return errorResponse(error.status, error.message);
      throw error;
    }
  }

  const tags = Array.isArray(body.tags)
    ? await tagsRepo.replaceForEntity(c.env, owner, "file", id, body.tags)
    : await tagsRepo.listForEntity(c.env, "file", id);
  const current = (await filesRepo.findById(c.env, owner, id)) ?? {
    ...row,
    ...patch,
  };
  const visibilityMap = await loadEffectiveVisibility(c.env, owner, [
    { type: "file", id, parentId: current.folder_id ?? null },
  ]);

  return jsonResponse(rowToMeta(current, tags, visibilityMap.get(`file:${id}`)));
});

// PUT /api/files/:id/tags — replace the tag set.
interface PutTagsBody {
  tags?: unknown;
}

r.put("/:id/tags", async (c) => {
  const owner = c.get("session").userId;
  const id = c.req.param("id");
  const row = await filesRepo.findById(c.env, owner, id);
  if (!row) return errorResponse(404, "file not found");
  const body = await parseJson<PutTagsBody>(c);
  if (body instanceof Response) return body;
  const tags = await tagsRepo.replaceForEntity(c.env, owner, "file", id, body.tags);
  // Bump updated_at so the dashboard re-renders the card.
  const ts = now();
  await filesRepo.updateMeta(c.env, owner, id, { updated_at: ts });
  return jsonResponse({ id, tags, updatedAt: ts });
});

// ─── Delete (→ Trash) ────────────────────────────────────────────────
// Kept for compatibility; now a soft delete. Permanent deletion goes
// through Trash (`/api/items/purge`, `/api/trash`, the daily cron).
r.delete("/:id", async (c) => {
  const owner = c.get("session").userId;
  const id = c.req.param("id");
  const row = await filesRepo.findById(c.env, owner, id);
  if (!row) return errorResponse(404, "file not found");
  await trashItems(c.env, owner, [{ type: "file", id }]);
  return jsonResponse({ ok: true });
});

// ─── Thumbnails ──────────────────────────────────────────────────────
// putThumb: writes the SVG to R2 and advances `thumb_updated_at` on
// every successful upload (not just the first). The token is the
// cache-bust value the client appends to `<img src=...?v=N>`; bumping
// it on every write is what makes content-addressed URLs work.
//
// The R2 object is snapshotted before the overwrite and restored when the
// atomic metadata + byte-counter commit fails. Leaving the new object in R2
// with `thumb_bytes = NULL` would make `measureUsage` count it as zero and
// admit writes past capacity until scheduled reconciliation.
async function writeThumbWithRollback(
  env: AppEnv["Bindings"],
  owner: string,
  id: string,
  body: ArrayBuffer,
  ts: number,
): Promise<void> {
  const live = r2ThumbKey(id);
  const previous = await env.R2.head(live);
  const recoverKey = `write-recover/thumbs/${id}/${newId()}`;
  let hasRecoverCopy = false;
  if (previous) {
    const obj = await env.R2.get(live);
    if (obj) {
      await env.R2.put(recoverKey, obj.body, {
        httpMetadata: obj.httpMetadata,
        customMetadata: obj.customMetadata,
      });
      hasRecoverCopy = true;
    }
  }
  const written = await env.R2.put(live, body, {
    httpMetadata: { contentType: "image/svg+xml" },
  });
  try {
    // One D1 transaction: metadata and cached byte count commit together, so
    // a failed byte-counter update cannot leave a new R2 object uncounted.
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE files SET has_thumb = 1, thumb_updated_at = ? WHERE id = ? AND owner = ?",
      ).bind(ts, id, owner),
      setFileThumbBytesStatement(env, id, body.byteLength),
    ]);
    if (hasRecoverCopy) await env.R2.delete(recoverKey).catch(() => {});
  } catch (error) {
    try {
      if (hasRecoverCopy) {
        const obj = await env.R2.get(recoverKey);
        if (!obj) throw new Error("thumbnail snapshot missing");
        const restored = await env.R2.put(live, obj.body, {
          httpMetadata: obj.httpMetadata,
          customMetadata: obj.customMetadata,
          ...(written?.etag ? { onlyIf: { etagMatches: written.etag } } : {}),
        });
        // `null` means a newer write already replaced `live`; leave it intact.
        if (restored === null) throw new Error("thumbnail changed during rollback");
      } else {
        const current = await env.R2.head(live);
        if (!current || current.etag === written?.etag) await env.R2.delete(live);
      }
      await env.R2.delete(recoverKey).catch(() => {});
    } catch {
      // Keep the recovery object if restore itself failed.
    }
    throw error;
  }
}

r.put("/:id/thumb", async (c) => {
  const owner = c.get("session").userId;
  const id = c.req.param("id");
  const row = await filesRepo.findById(c.env, owner, id);
  if (!row) return errorResponse(404, "file not found");

  const buf = await c.req.raw.arrayBuffer();
  if (buf.byteLength === 0) return errorResponse(400, "empty body");
  if (buf.byteLength > MAX_THUMB_BYTES) return errorResponse(413, "thumbnail too large");

  try {
    if (await memberQuotaApplies(c.env, owner)) {
      await reconcileKnownFile(c.env, owner, row.id);
    }
    const previousBytes = await ensureFileThumbBytes(c.env, row.id, row.has_thumb);
    return await withQuota(
      c.env,
      owner,
      { bytes: growthBytes(buf.byteLength, previousBytes) },
      async () => {
        // Always update the bust token; conditionally flip `has_thumb`. We do
        // not touch `version` or `updated_at` so list ordering and content
        // versioning are unaffected by thumb activity.
        await writeThumbWithRollback(c.env, owner, id, buf, now());
        return jsonResponse({ ok: true });
      },
      [row.id],
    );
  } catch (error) {
    const quota = quotaErrorResponse(error);
    if (quota) return quota;
    throw error;
  }
});

// getThumb: in self-hosted mode the content-addressed URL (`?v=<thumbUpdatedAt>`)
// is immutable and edge-cacheable. In hosted mode suspension must take effect
// immediately on a warmed URL, so the browser and edge cache must not reuse a
// prior response: `serveR2WithCache` returns `no-store` and skips the cache.
//
// The row lookup re-verifies ownership and suspension on every request and
// hides thumbnails of trashed files.
r.get("/:id/thumb", async (c) => {
  const owner = c.get("session").userId;
  const id = c.req.param("id");
  const row = await filesRepo.findById(c.env, owner, id);
  if (!row) return errorResponse(404, "file not found");
  const deployment = resolveDeploymentConfig(c.env);
  const hosted = deployment.ok && deployment.config.mode === "hosted";
  return await serveR2WithCache(
    c.env,
    c.executionCtx ?? null,
    c.req.raw,
    r2ThumbKey(id),
    hosted ? { cache: false } : {},
  );
});

// ─── Static-site asset endpoints ────────────────────────────────────
//
// All four mutators share the same shape:
//   1. Load the file row, verify ownership + kind.
//   2. Read the current manifest from R2.
//   3. (`If-Match` precheck, mirroring the existing PUT contract.)
//   4. Mutate the manifest in memory via a `static-site.ts` helper
//      (throws `StaticSiteError` on validation failure).
//   5. Write any R2 objects (or remove them).
//   6. `commitManifest` writes the new manifest and bumps `version`,
//      `size_bytes`, `updated_at` on the row.
//   7. Return the refreshed `FileMeta` plus the new manifest.

async function loadStaticSite(
  env: AppEnv["Bindings"],
  owner: string,
  id: string,
): Promise<{ row: FileRow; manifest: StaticSiteFileBlob } | Response> {
  const row = await filesRepo.findById(env, owner, id);
  if (!row) return errorResponse(404, "file not found");
  if (row.kind !== "static-site") return errorResponse(400, "file is not a static-site");
  const manifest = await readManifest(env, id);
  if (!manifest) return errorResponse(500, "manifest missing or invalid");
  return { row, manifest };
}

async function rejectMemberSiteWrite(
  env: AppEnv["Bindings"],
  owner: string,
): Promise<Response | null> {
  try {
    await assertMemberMayUseHtmlSites(env, owner);
    return null;
  } catch (error) {
    const policy = filePolicyErrorResponse(error);
    if (policy) return policy;
    throw error;
  }
}

function checkIfMatch(req: Request, row: FileRow): Response | null {
  const ifMatch = req.headers.get("if-match");
  if (ifMatch === null) return null;
  const wanted = ifMatch.replace(/^"|"$/g, "");
  if (wanted !== String(row.version)) {
    return jsonResponse(
      { error: "version mismatch", currentVersion: row.version },
      { status: 409 },
    );
  }
  return null;
}

async function siteResponse(
  env: AppEnv["Bindings"],
  owner: string,
  row: FileRow,
  manifest: StaticSiteFileBlob,
  committed: { version: number; sizeBytes: number; updatedAt: number },
): Promise<Response> {
  const tags = await tagsRepo.listForEntity(env, "file", row.id);
  const shareMap = await sharesRepo.countActiveByTarget(env, owner, "file", [row.id]);
  const meta: FileMeta = {
    id: row.id,
    folderId: row.folder_id ?? null,
    name: row.name,
    visibility: "private",
    visibilityGrant: null,
    kind: row.kind,
    tags,
    version: committed.version,
    sizeBytes: committed.sizeBytes,
    mime: row.mime ?? null,
    hasThumb: row.has_thumb,
    thumbUpdatedAt: row.thumb_updated_at,
    activeShareCount: shareMap.get(row.id) ?? 0,
    starredAt: row.starred_at ?? null,
    createdAt: row.created_at,
    updatedAt: committed.updatedAt,
  };
  return jsonResponse({ meta, manifest });
}

// GET /api/files/:id/manifest — convenience read for the editor tree.
// (The existing GET /api/files/:id already returns the same JSON, but
// this endpoint skips the `x-file-*` header dance and 415-on-binary-body
// expectations.)
r.get("/:id/manifest", async (c) => {
  const owner = c.get("session").userId;
  const id = c.req.param("id");
  const loaded = await loadStaticSite(c.env, owner, id);
  if (loaded instanceof Response) return loaded;
  return jsonResponse(loaded.manifest);
});

// POST /api/files/:id/assets — multipart upload of one or more files.
//
// Each `file` part's `filename` is treated as the asset relpath
// (browsers can use `formData.append("file", file, file.webkitRelativePath)`
// to preserve folder structure when the user drops a directory).
//
// Replace-or-append semantics per path. Validation runs against the
// *post-mutation* manifest before any R2 write so a 413/400 reply
// leaves R2 unchanged.
r.post("/:id/assets", async (c) => {
  const owner = c.get("session").userId;
  const blocked = await rejectMemberSiteWrite(c.env, owner);
  if (blocked) return blocked;
  const id = c.req.param("id");
  const loaded = await loadStaticSite(c.env, owner, id);
  if (loaded instanceof Response) return loaded;
  const { row, manifest } = loaded;

  const mismatch = checkIfMatch(c.req.raw, row);
  if (mismatch) return mismatch;

  // Cheap precheck: refuse outsized request bodies before parsing.
  const cl = Number(c.req.header("content-length") || "0");
  if (cl > MAX_SITE_TOTAL_BYTES) {
    return errorResponse(413, `upload exceeds ${MAX_SITE_TOTAL_BYTES} bytes`);
  }

  let parsed: Awaited<ReturnType<typeof c.req.parseBody>>;
  try {
    parsed = await c.req.parseBody({ all: true });
  } catch {
    return errorResponse(400, "invalid multipart body");
  }

  const pending: PendingAsset[] = [];
  // `c.req.parseBody({ all: true })` returns arrays for repeated keys.
  // Accept any field that resolves to a File-ish value.
  for (const value of Object.values(parsed)) {
    const items = Array.isArray(value) ? value : [value];
    for (const item of items) {
      if (!(item instanceof File)) continue;
      const path = item.name;
      const err = validateAssetPath(path);
      if (err) return errorResponse(400, `asset "${path}": ${err}`);
      if (item.size > MAX_SITE_ASSET_BYTES) {
        return errorResponse(413, `asset "${path}" exceeds ${MAX_SITE_ASSET_BYTES} bytes`);
      }
      const bytes = new Uint8Array(await item.arrayBuffer());
      pending.push({
        path,
        bytes,
        contentType: contentTypeForPath(path),
      });
    }
  }
  if (pending.length === 0) return errorResponse(400, "no files in request");
  if (pending.length > MAX_SITE_ASSET_COUNT) {
    return errorResponse(413, `too many files (max ${MAX_SITE_ASSET_COUNT})`);
  }

  let nextManifest: StaticSiteFileBlob;
  try {
    nextManifest = applyUpserts(manifest, pending);
  } catch (e) {
    if (e instanceof StaticSiteError) return errorResponse(e.status, e.message);
    throw e;
  }

  const nextBytes = nextManifest.assets.reduce((sum, asset) => sum + asset.size, 0);
  try {
    const imageBytes = largestImageBytes(pending);
    if (imageBytes) await assertMemberAttachmentSize(c.env, owner, imageBytes);
    await assertMemberDocumentSize(c.env, owner, nextBytes, row.size_bytes);
    return await withQuota(
      c.env,
      owner,
      { bytes: Math.max(0, nextBytes - row.size_bytes) },
      async () => {
        const committed = await upsertStaticSiteAssets(c.env, row, pending, nextManifest);
        return siteResponse(c.env, owner, row, nextManifest, committed);
      },
      [row.id],
    );
  } catch (error) {
    const quota = quotaErrorResponse(error);
    if (quota) return quota;
    throw error;
  }
});

// POST /api/files/:id/assets/zip — raw ZIP body, replace mode.
//
// The whole prior asset set is dropped; any single top-level directory
// in the ZIP is stripped so `mybundle/index.html` becomes `index.html`.
// If the existing `entry` survives the upload it stays as entry;
// otherwise the shallowest .html file in the new bundle is picked.
r.post("/:id/assets/zip", async (c) => {
  const owner = c.get("session").userId;
  const blocked = await rejectMemberSiteWrite(c.env, owner);
  if (blocked) return blocked;
  const id = c.req.param("id");
  const loaded = await loadStaticSite(c.env, owner, id);
  if (loaded instanceof Response) return loaded;
  const { row, manifest } = loaded;

  const mismatch = checkIfMatch(c.req.raw, row);
  if (mismatch) return mismatch;

  const cl = Number(c.req.header("content-length") || "0");
  if (cl > MAX_SITE_TOTAL_BYTES) {
    return errorResponse(413, `upload exceeds ${MAX_SITE_TOTAL_BYTES} bytes`);
  }

  const buf = await c.req.raw.arrayBuffer();
  if (buf.byteLength === 0) return errorResponse(400, "empty body");

  let raw: Record<string, Uint8Array>;
  try {
    raw = unzipSync(new Uint8Array(buf));
  } catch {
    return errorResponse(400, "invalid ZIP");
  }

  // Drop ZIP directory entries (paths ending in `/`) and any empty
  // keys before any further processing. Many `zip -r` flavors emit
  // explicit directory entries; treating them as files would either
  // trip path validation or pollute the common-prefix scan.
  const entries: Record<string, Uint8Array> = {};
  for (const [path, bytes] of Object.entries(raw)) {
    if (!path || path.endsWith("/")) continue;
    entries[path] = bytes;
  }

  // Strip a single common top-level directory, if any. This matches
  // richdoc's export shape (`out.zip` containing `out/index.html`).
  const stripped = stripCommonPrefix(entries);

  const pending: PendingAsset[] = [];
  for (const [path, bytes] of Object.entries(stripped)) {
    if (!path) continue;
    const err = validateAssetPath(path);
    if (err) return errorResponse(400, `entry "${path}": ${err}`);
    pending.push({
      path,
      bytes,
      contentType: contentTypeForPath(path),
    });
  }

  let nextManifest: StaticSiteFileBlob;
  try {
    // Try to preserve the existing entry, else `applyReplaceAll`
    // picks the shallowest .html.
    nextManifest = applyReplaceAll(pending, manifest.entry);
  } catch (e) {
    if (e instanceof StaticSiteError) return errorResponse(e.status, e.message);
    throw e;
  }

  const nextBytes = nextManifest.assets.reduce((sum, asset) => sum + asset.size, 0);
  try {
    const imageBytes = largestImageBytes(pending);
    if (imageBytes) await assertMemberAttachmentSize(c.env, owner, imageBytes);
    await assertMemberDocumentSize(c.env, owner, nextBytes, row.size_bytes);
    return await withQuota(
      c.env,
      owner,
      { bytes: Math.max(0, nextBytes - row.size_bytes) },
      async () => {
        const committed = await replaceStaticSiteAssets(
          c.env,
          row,
          manifest,
          pending,
          nextManifest,
        );
        return siteResponse(c.env, owner, row, nextManifest, committed);
      },
      [row.id],
    );
  } catch (error) {
    const quota = quotaErrorResponse(error);
    if (quota) return quota;
    throw error;
  }
});

// DELETE /api/files/:id/assets/:path{.+} — remove one asset by
// relpath. Hono's bare `*` wildcard isn't exposed as a route
// parameter, so we use a regex-named param `:path{.+}` which
// matches "any non-empty remainder including slashes."
r.delete("/:id/assets/:path{.+}", async (c) => {
  const owner = c.get("session").userId;
  const id = c.req.param("id");
  // `c.req.param('path')` returns the captured tail with slashes
  // preserved. Already URL-decoded by Hono.
  const path = c.req.param("path") ?? "";
  const pathErr = validateAssetPath(path);
  if (pathErr) return errorResponse(400, pathErr);

  const blocked = await rejectMemberSiteWrite(c.env, owner);
  if (blocked) return blocked;
  const loaded = await loadStaticSite(c.env, owner, id);
  if (loaded instanceof Response) return loaded;
  const { row, manifest } = loaded;

  const mismatch = checkIfMatch(c.req.raw, row);
  if (mismatch) return mismatch;

  let nextManifest: StaticSiteFileBlob;
  try {
    nextManifest = applyDelete(manifest, path);
  } catch (e) {
    if (e instanceof StaticSiteError) return errorResponse(e.status, e.message);
    throw e;
  }

  const committed = await commitManifest(c.env, row, nextManifest);
  await deletePendingPaths(c.env, id, [path]);
  return siteResponse(c.env, owner, row, nextManifest, committed);
});

// POST /api/files/:id/render-session — mint a short-lived signed URL
// prefix the owner's editor (or any preview iframe) can use to serve
// the site through `/sites/:id/:sig/<relpath>`.
//
// No payload is required — the owner is taken from the session and
// the signature is bound to (file id, owner id). The returned prefix
// has a trailing slash so the caller can concat `manifest.entry`.
r.post("/:id/render-session", async (c) => {
  const owner = c.get("session").userId;
  const id = c.req.param("id");
  const row = await filesRepo.findById(c.env, owner, id);
  if (!row) return errorResponse(404, "file not found");
  if (row.kind !== "static-site") return errorResponse(400, "file is not a static-site");
  const signed = await signRender(c.env.SESSION_SECRET, ownerRenderPayload(row.id, row.owner));
  return jsonResponse({
    prefix: `/sites/${row.id}/${signed.sig}/`,
    expiresAt: signed.expiresAt,
  });
});

// PUT /api/files/:id/entry — set the entry asset.
r.put("/:id/entry", async (c) => {
  const owner = c.get("session").userId;
  const blocked = await rejectMemberSiteWrite(c.env, owner);
  if (blocked) return blocked;
  const id = c.req.param("id");
  const body = await parseJson<{ path?: unknown }>(c);
  if (body instanceof Response) return body;
  if (typeof body.path !== "string") return errorResponse(400, "path required");

  const loaded = await loadStaticSite(c.env, owner, id);
  if (loaded instanceof Response) return loaded;
  const { row, manifest } = loaded;

  const mismatch = checkIfMatch(c.req.raw, row);
  if (mismatch) return mismatch;

  let nextManifest: StaticSiteFileBlob;
  try {
    nextManifest = applySetEntry(manifest, body.path);
  } catch (e) {
    if (e instanceof StaticSiteError) return errorResponse(e.status, e.message);
    throw e;
  }

  const committed = await commitManifest(c.env, row, nextManifest);
  return siteResponse(c.env, owner, row, nextManifest, committed);
});

/**
 * If every key in `entries` shares the same top-level directory,
 * strip it. Otherwise return `entries` unchanged. Helps users who
 * `zip -r mybundle.zip mybundle/` end up with a flat layout.
 */
function stripCommonPrefix(entries: Record<string, Uint8Array>): Record<string, Uint8Array> {
  const keys = Object.keys(entries).filter((k) => k.length > 0);
  if (keys.length === 0) return entries;
  const first = keys[0];
  const slash = first.indexOf("/");
  if (slash < 0) return entries;
  const prefix = first.slice(0, slash + 1);
  for (const k of keys) {
    if (!k.startsWith(prefix)) return entries;
  }
  const out: Record<string, Uint8Array> = {};
  for (const [k, v] of Object.entries(entries)) {
    out[k.slice(prefix.length)] = v;
  }
  return out;
}

// ─── Internal helpers exposed to other route modules ────────────────
//
// `r2FileKey` is exported from lib/responses; share routes import it
// directly. We re-export here only to keep the file-blob R2 layout
// constants in one mental place when reading this module.
export { r2FileKey, r2ThumbKey };

export default r;
