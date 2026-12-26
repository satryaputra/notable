// File-blob helpers: seeding new files, validating PUT bodies,
// writing/reading R2.
//
// Pulled out of the old `worker/files.ts` so the route module can stay
// declarative. These functions are pure (modulo R2 + crypto.randomUUID
// inside `newId`) — no Drizzle, no Response.

import * as filesRepo from "../db/repos/files";
import * as sharesRepo from "../db/repos/shares";
import * as tagsRepo from "../db/repos/tags";
import {
  assertMemberMayCreateKind,
  assertMemberStoredDocument,
  FilePolicyError,
} from "../hosted-file-policy";
import { newId } from "../lib/crypto";
import { committedBlobKey, errorResponse, jsonResponse, r2FileKey } from "../lib/responses";
import { assertNever, now } from "../lib/util";
import type {
  DrawioFileBlob,
  Env,
  ExcalidrawFileBlob,
  FileBlob,
  FileKind,
  FileMeta,
  FileRow,
  NotesFileBlob,
  StaticSiteFileBlob,
} from "../types";
import { rowToMeta } from "../types";
import {
  assertMemberDocumentSize,
  assertMemberUploadSize,
  growthBytes,
  initFileStorageBytes,
  QuotaError,
  withQuota,
} from "./quota";
import {
  buildSeedAsset,
  deleteAllStaticSiteAssets,
  emptyManifest,
  isStaticSiteBlob,
  validateManifest,
  writeSeedSite,
} from "./static-site";

export const MAX_FILE_BYTES = 25 * 1024 * 1024;
/** Hard cap for generic uploads (`POST /api/files/upload`). Matches the
 *  Cloudflare Workers request-body limit on Free/Pro plans (100 MB). */
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
export const MAX_THUMB_BYTES = 1 * 1024 * 1024;

// ─── Blob construction ──────────────────────────────────────────────
//
// Two-phase seeding:
//   1. `seedManifestForKind(kind, name)` returns the JSON manifest
//      that will be stored at `r2FileKey(id)`. Pure — no R2 writes.
//   2. `writeSeedSite(env, id, name)` (static-site only) writes the
//      seed `index.html` to R2 under `static-sites/<id>/` and then
//      writes the canonical manifest. The other kinds need no extra
//      R2 writes — the manifest IS the seed blob.
//
export function seedManifestForKind(kind: FileKind, name: string): FileBlob {
  switch (kind) {
    case "drawio":
      return { kind: "drawio", xml: emptyDrawioXml(name) };
    case "excalidraw":
      return { elements: [], appState: { name }, files: {} };
    case "notes":
      return { kind: "notes", format: "markdown-v1", source: "" };
    case "static-site":
      // The canonical seed manifest (with one asset entry) is built
      // by `writeSeedSite`; this sentinel keeps the function pure.
      return emptyManifest();
    case "file":
      // Uploaded files have no JSON blob; they are created through
      // `createUploadedFile` and never seeded.
      throw new Error("kind=file has no seed blob");
    default:
      return assertNever(kind);
  }
}

function emptyDrawioXml(name: string): string {
  const safeName = escapeXml(name || "Page-1");
  return `<mxfile host="Notable" version="1.0"><diagram id="${newId()}" name="${safeName}"><mxGraphModel dx="1200" dy="800" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="850" pageHeight="1100" math="0" shadow="0"><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram></mxfile>`;
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function isDrawioBlob(blob: FileBlob): blob is DrawioFileBlob {
  return (
    (blob as { kind?: unknown }).kind === "drawio" &&
    typeof (blob as { xml?: unknown }).xml === "string"
  );
}

export function isNotesBlob(blob: FileBlob): blob is NotesFileBlob {
  if ((blob as { kind?: unknown }).kind !== "notes") return false;
  const candidate = blob as { format?: unknown; source?: unknown; blocks?: unknown };
  const markdown =
    candidate.format === "markdown-v1" &&
    typeof candidate.source === "string" &&
    candidate.blocks === undefined;
  const legacy =
    candidate.format === undefined &&
    candidate.source === undefined &&
    Array.isArray(candidate.blocks);
  return markdown || legacy;
}

export function validateBlobForKind(kind: FileKind, parsed: FileBlob): string | null {
  switch (kind) {
    case "drawio":
      if (!isDrawioBlob(parsed)) return "draw.io blob must include kind=drawio and xml";
      if (!parsed.xml.trim()) return "draw.io xml required";
      return null;
    case "excalidraw":
      if (!Array.isArray((parsed as ExcalidrawFileBlob).elements))
        return "elements must be an array";
      return null;
    case "notes":
      if (!isNotesBlob(parsed))
        return "Markdown blob must include source text, or a legacy notes blocks array";
      return null;
    case "static-site":
      // Direct manifest PUTs are not supported — `putFileBlob` short-
      // circuits before reaching here. This branch is a defensive
      // fallback for any future code path that calls the validator
      // directly (e.g. round-trip symmetry tests).
      if (!isStaticSiteBlob(parsed)) return "static-site blob shape invalid";
      return validateManifest(parsed as StaticSiteFileBlob);
    case "file":
      return "uploaded files are immutable; upload a new file instead";
    default:
      return assertNever(kind);
  }
}

// ─── `.excalidraw` import ───────────────────────────────────────────
//
// An uploaded `.excalidraw` file carries an export envelope
// (`type`/`version`/`source`) that the stored blob does not: the seed
// from `seedManifestForKind` — and every autosave the editor writes —
// is just `{elements, appState, files}`. Normalizing here means the
// imported blob is byte-shape-identical to one the editor would have
// produced, so nothing downstream (download, rename mirroring, share
// rendering) needs an import-specific branch.
//
// Both shapes are accepted, because `GET /api/files/:id/download`
// hands the user back Notable's own envelope-free form.
//
// Returns the canonical blob, or an error message string (mirroring
// `validateBlobForKind`).
export function normalizeImportedExcalidraw(
  parsed: unknown,
  name: string,
): ExcalidrawFileBlob | string {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return "expected a .excalidraw JSON object";
  }
  const raw = parsed as Record<string, unknown>;
  // `type` is absent from Notable's own downloads, so only a *present*
  // and *conflicting* value is a rejection.
  if (raw.type !== undefined && raw.type !== "excalidraw") {
    return "not an Excalidraw file";
  }
  if (!Array.isArray(raw.elements)) return "elements must be an array";
  // Element *contents* are otherwise deliberately unvalidated — Excalidraw
  // owns that schema and changes it between versions, so the stored blob
  // round-trips whatever the editor wrote (see `validateBlobForKind`).
  // That reasoning holds for the autosave PUT, which only ever receives
  // editor-produced blobs. It does not hold here: this route accepts a
  // file from disk, so the shape is arbitrary. A `null` entry throws
  // inside Excalidraw's render path and leaves the editor a blank page
  // with no error UI, so reject anything that isn't an object. Measured
  // against Excalidraw 0.18.1: `null` crashes; other non-objects (`42`,
  // `"s"`, `true`) render harmlessly but are never valid elements, so
  // they are rejected too rather than silently dropped.
  if (raw.elements.some((el) => typeof el !== "object" || el === null)) {
    return "elements must be objects";
  }

  const appState = raw.appState;
  if (appState !== undefined && (typeof appState !== "object" || appState === null)) {
    return "appState must be an object";
  }
  const files = raw.files;
  if (files !== undefined && (typeof files !== "object" || files === null)) {
    return "files must be an object";
  }

  // `theme` is dropped for the same reason the editor's
  // `pickPersistableAppState` drops it on every save: theme is an
  // app-level preference controlled via Excalidraw's `theme` prop, and
  // persisting it on the blob would let an imported scene fight the
  // app. `name` is overwritten with the D1 row name, which is the
  // canonical scene name (same invariant `mirrorRenameIntoExcalidrawBlob`
  // maintains on rename).
  const { theme: _theme, ...restAppState } = (appState ?? {}) as Record<string, unknown>;
  return {
    elements: raw.elements,
    appState: { ...restAppState, name },
    files: (files ?? {}) as Record<string, unknown>,
  };
}

// ─── R2 writes ──────────────────────────────────────────────────────
export async function writeR2Blob(
  env: Env,
  id: string,
  body: ArrayBuffer | Uint8Array,
): Promise<R2Object | null> {
  return await env.R2.put(r2FileKey(id), body, {
    httpMetadata: { contentType: "application/json" },
  });
}

class BlobVersionConflictError extends Error {
  constructor() {
    super("file version changed before commit");
    this.name = "BlobVersionConflictError";
  }
}

async function versionMismatchResponse(env: Env, row: FileRow): Promise<Response> {
  const tags = await tagsRepo.listForEntity(env, "file", row.id);
  return jsonResponse(
    { error: "version mismatch", current: rowToMeta(row, tags) },
    { status: 409 },
  );
}

// Two-phase commit for an autosave:
//   1. Claim an immutable, version-scoped R2 key with `etagDoesNotMatch: "*"`
//      so two saves racing on the same next version cannot overwrite each
//      other and no anonymous reader ever sees an uncommitted blob.
//   2. Commit the D1 row with CAS on the measured version and size_bytes.
//   3. Best-effort mirror to the canonical key for legacy/copy/rename paths.
// A failed D1 commit deletes the claimed key; the live key and every
// committed version remain untouched.
async function commitFileBlobWrite(
  env: Env,
  row: FileRow,
  body: ArrayBuffer | Uint8Array,
  patch: { version: number; size_bytes: number; updated_at: number },
): Promise<void> {
  const live = r2FileKey(row.id);
  const previousLive = await env.R2.head(live);
  const committed = committedBlobKey(row.id, patch.version);
  const claim = await env.R2.put(committed, body, {
    httpMetadata: { contentType: "application/json" },
    onlyIf: { etagDoesNotMatch: "*" },
  });
  if (claim === null) throw new BlobVersionConflictError();
  try {
    const updated = await filesRepo.updateMetaIfUnchanged(
      env,
      row.owner,
      row.id,
      { version: row.version, size_bytes: row.size_bytes },
      patch,
    );
    if (!updated) throw new BlobVersionConflictError();
  } catch (error) {
    await env.R2.delete(committed).catch(() => {});
    throw error;
  }
  await env.R2.put(live, body, {
    httpMetadata: { contentType: "application/json" },
    ...(previousLive?.etag
      ? { onlyIf: { etagMatches: previousLive.etag } }
      : { onlyIf: { etagDoesNotMatch: "*" } }),
  }).catch(() => {});
}

// ─── Owner PUT pipeline ─────────────────────────────────────────
//
// The owner update endpoint runs body-validate + R2 write + version bump +
// JSON response in one place. `row` must already be loaded; the caller is
// responsible for authorization. Share-token writes are rejected before
// reaching this function.
export async function putFileBlob(env: Env, row: FileRow, req: Request): Promise<Response> {
  // Static-site manifests are server-managed — owners mutate the site
  // through the dedicated /api/files/:id/assets* endpoints, which keep
  // the R2 objects and the manifest in lockstep. Allowing a raw
  // manifest PUT here would let a client desync the two.
  if (row.kind === "file") {
    return errorResponse(415, "uploaded files cannot be edited; upload a replacement instead");
  }
  if (row.kind === "static-site") {
    return errorResponse(400, "static-site files are managed via /api/files/:id/assets endpoints");
  }

  // Optimistic concurrency: if the client supplies If-Match and it
  // doesn't match the current version, refuse and return the current
  // metadata so the client can decide what to do.
  const ifMatch = req.headers.get("if-match");
  if (ifMatch !== null) {
    const wanted = ifMatch.replace(/^"|"$/g, "");
    if (wanted !== String(row.version)) return await versionMismatchResponse(env, row);
  }

  const buf = await req.arrayBuffer();
  if (buf.byteLength === 0) return errorResponse(400, "empty body");
  if (buf.byteLength > MAX_FILE_BYTES) return errorResponse(413, "file too large");

  let parsed: FileBlob;
  try {
    parsed = JSON.parse(new TextDecoder().decode(buf));
  } catch {
    return errorResponse(400, "invalid JSON");
  }
  const validationError = validateBlobForKind(row.kind, parsed);
  if (validationError) return errorResponse(400, validationError);

  const reservedGrowth = growthBytes(buf.byteLength, row.size_bytes);
  try {
    await assertMemberStoredDocument(env, row.owner, parsed);
    await assertMemberDocumentSize(env, row.owner, buf.byteLength, row.size_bytes);
    return await withQuota(
      env,
      row.owner,
      { bytes: reservedGrowth },
      async () => {
        // Recheck under the live quota hold. A concurrent shrink of this file
        // can free space that another upload reserves before this replacement
        // commits with a zero-byte reservation; CAS on both version and
        // size_bytes makes the measured growth and the commit atomic.
        const current = await filesRepo.findById(env, row.owner, row.id);
        if (!current) return errorResponse(404, "file not found");
        if (current.version !== row.version) {
          return await versionMismatchResponse(env, current);
        }
        await assertMemberDocumentSize(env, row.owner, buf.byteLength, current.size_bytes);
        if (growthBytes(buf.byteLength, current.size_bytes) > reservedGrowth) {
          throw new QuotaError(413, "storage quota exceeded");
        }

        const ts = now();
        const nextVersion = current.version + 1;
        try {
          await commitFileBlobWrite(env, current, buf, {
            version: nextVersion,
            size_bytes: buf.byteLength,
            updated_at: ts,
          });
        } catch (error) {
          if (error instanceof BlobVersionConflictError) {
            const latest = await filesRepo.findById(env, row.owner, row.id);
            return await versionMismatchResponse(env, latest ?? current);
          }
          throw error;
        }

        const tags = await tagsRepo.listForEntity(env, "file", row.id);
        const shareMap = await sharesRepo.countActiveByTarget(env, row.owner, "file", [row.id]);
        return jsonResponse({
          id: row.id,
          folderId: current.folder_id ?? null,
          name: current.name,
          kind: current.kind,
          tags,
          version: nextVersion,
          sizeBytes: buf.byteLength,
          mime: current.mime ?? null,
          hasThumb: current.has_thumb,
          thumbUpdatedAt: current.thumb_updated_at,
          activeShareCount: shareMap.get(row.id) ?? 0,
          starredAt: current.starred_at ?? null,
          createdAt: current.created_at,
          updatedAt: ts,
        } satisfies FileMeta);
      },
      [row.id],
    );
  } catch (error) {
    if (error instanceof FilePolicyError) return errorResponse(error.status, error.message);
    if (error instanceof QuotaError) return errorResponse(error.status, error.message);
    throw error;
  }
}

// Create a file: one R2 seed blob plus the D1 row, in that order.
//
// Used by the owner create endpoint and the owner `.excalidraw` import
// endpoint. `folderId === null` creates at the root level.
export async function createFile(
  env: Env,
  owner: string,
  folderId: string | null,
  name: string,
  kind: FileKind = "excalidraw",
  opts: {
    /** Store this blob instead of the empty per-kind seed. The import
     *  route passes the uploaded scene here. */
    seed?: FileBlob;
    /** Applied in the same call so the returned meta carries them. */
    tags?: string[];
  } = {},
): Promise<FileMeta> {
  await assertMemberMayCreateKind(env, owner, kind);
  const { assertMayCreateInFolder } = await import("./publication-inherit");
  await assertMayCreateInFolder(env, owner, folderId, kind);
  if (opts.seed) await assertMemberStoredDocument(env, owner, opts.seed);
  const id = newId();
  const ts = now();
  const safe = (name || "Untitled").slice(0, 200);
  const seedBytes =
    kind === "static-site"
      ? buildSeedAsset(safe).bytes.byteLength
      : new TextEncoder().encode(JSON.stringify(opts.seed ?? seedManifestForKind(kind, safe)))
          .byteLength;

  await assertMemberDocumentSize(env, owner, seedBytes);
  return await withQuota(env, owner, { bytes: seedBytes, files: 1 }, async () => {
    // Static-site uses a two-phase seed: write the seed asset to R2
    // first, then `writeSeedSite` builds the canonical manifest and
    // writes it to the standard blob key. The other kinds bundle the
    // seed and the manifest into one JSON blob.
    let totalBytes: number;
    try {
      if (kind === "static-site") {
        const seeded = await writeSeedSite(env, id, safe);
        totalBytes = seeded.bytes;
      } else {
        const seed = opts.seed ?? seedManifestForKind(kind, safe);
        const encoded = new TextEncoder().encode(JSON.stringify(seed));
        await writeR2Blob(env, id, encoded);
        totalBytes = encoded.byteLength;
      }

      await filesRepo.insert(env, {
        id,
        owner,
        folder_id: folderId,
        name: safe,
        kind,
        version: 1,
        size_bytes: totalBytes,
        mime: null,
        has_thumb: false,
        thumb_updated_at: 0,
        created_at: ts,
        updated_at: ts,
        deleted_at: null,
        trashed_via: null,
        starred_at: null,
      });
    } catch (error) {
      await env.R2.delete(r2FileKey(id)).catch(() => {});
      if (kind === "static-site") await deleteAllStaticSiteAssets(env, id);
      throw error;
    }
    await initFileStorageBytes(env, id);
    const { inheritNewTarget } = await import("./publication-inherit");
    try {
      await inheritNewTarget(env, owner, "file", id);
      const tags = opts.tags
        ? await tagsRepo.replaceForEntity(env, owner, "file", id, opts.tags)
        : [];
      return {
        id,
        folderId,
        name: safe,
        kind,
        tags,
        version: 1,
        sizeBytes: totalBytes,
        mime: null,
        hasThumb: false,
        thumbUpdatedAt: 0,
        activeShareCount: 0,
        starredAt: null,
        createdAt: ts,
        updatedAt: ts,
      };
    } catch (error) {
      try {
        const { purgeItems, trashItems } = await import("./trash");
        await trashItems(env, owner, [{ type: "file", id }]);
        await purgeItems(env, owner, [{ type: "file", id }]);
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          "File creation failed to inherit publication and could not be rolled back.",
        );
      }
      throw error;
    }
  });
}

// Create a generic uploaded file (`kind = "file"`): the bytes are streamed
// straight into R2 (no buffering) at the standard blob key, then the D1 row
// is inserted. `body` must be a fixed-length stream (the request body of a
// request carrying Content-Length) or a buffer; `size` is that length.
// If the insert fails the R2 object is removed so nothing is orphaned.
export async function createUploadedFile(
  env: Env,
  owner: string,
  folderId: string | null,
  name: string,
  upload: { body: ReadableStream | ArrayBuffer | null; size: number; mime: string },
): Promise<FileMeta> {
  await assertMemberMayCreateKind(env, owner, "file");
  const { assertMayCreateInFolder } = await import("./publication-inherit");
  await assertMayCreateInFolder(env, owner, folderId, "file");
  const id = newId();
  const ts = now();
  const safe = (name || "Untitled").trim().slice(0, 200) || "Untitled";
  await assertMemberUploadSize(env, owner, upload.size, upload.mime);
  return await withQuota(env, owner, { bytes: upload.size, files: 1 }, async () => {
    await env.R2.put(r2FileKey(id), upload.body ?? new Uint8Array(0), {
      httpMetadata: { contentType: upload.mime },
    });
    const row: FileRow = {
      id,
      owner,
      folder_id: folderId,
      name: safe,
      kind: "file",
      version: 1,
      size_bytes: upload.size,
      mime: upload.mime,
      has_thumb: false,
      thumb_updated_at: 0,
      created_at: ts,
      updated_at: ts,
      deleted_at: null,
      trashed_via: null,
      starred_at: null,
    };
    try {
      await filesRepo.insert(env, row);
    } catch (e) {
      await env.R2.delete(r2FileKey(id)).catch(() => {});
      throw e;
    }
    await initFileStorageBytes(env, id);
    const { inheritNewTarget } = await import("./publication-inherit");
    try {
      await inheritNewTarget(env, owner, "file", id);
    } catch (error) {
      try {
        const { purgeItems, trashItems } = await import("./trash");
        await trashItems(env, owner, [{ type: "file", id }]);
        await purgeItems(env, owner, [{ type: "file", id }]);
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          "File upload failed to inherit publication and could not be rolled back.",
        );
      }
      throw error;
    }
    return rowToMeta(row);
  });
}

// ─── Rename: mirror new name into excalidraw appState ───────────────
//
// On rename, mirror the new name into the blob's `appState.name` so the
// R2-backed blob and the D1 row don't drift. This keeps Excalidraw's
// export-dialog filename and any downloaded `.excalidraw` consistent
// with the dashboard label until the next autosave reconciles them.
//
// Best-effort: a missing or unparseable blob is left alone (the D1 row
// remains canonical). Drawio blobs are intentionally left untouched —
// see the long comment in worker/routes/files.ts.
export async function mirrorRenameIntoExcalidrawBlob(
  env: Env,
  row: FileRow,
  nextName: string,
): Promise<number> {
  if (row.kind !== "excalidraw") return row.size_bytes;
  const obj = await env.R2.get(r2FileKey(row.id));
  if (!obj) return row.size_bytes;
  let parsed: FileBlob | null = null;
  try {
    parsed = JSON.parse(await obj.text()) as FileBlob;
  } catch {
    parsed = null;
  }
  if (!parsed) return row.size_bytes;
  const excalidraw = parsed as ExcalidrawFileBlob;
  const nextBlob: FileBlob = {
    ...excalidraw,
    appState: { ...(excalidraw.appState ?? {}), name: nextName },
  };
  const encoded = new TextEncoder().encode(JSON.stringify(nextBlob));
  await assertMemberDocumentSize(env, row.owner, encoded.byteLength, row.size_bytes);
  await withQuota(
    env,
    row.owner,
    { bytes: Math.max(0, encoded.byteLength - row.size_bytes) },
    async () => {
      const metadata = { httpMetadata: { contentType: "application/json" } };
      await env.R2.put(r2FileKey(row.id), encoded, metadata);
      // Committed reads prefer the version-scoped key when one exists, so the
      // mirrored name must land there too without bumping the row version.
      await env.R2.put(committedBlobKey(row.id, row.version), encoded, metadata);
      if (encoded.byteLength !== row.size_bytes) {
        await filesRepo.updateMeta(env, row.owner, row.id, { size_bytes: encoded.byteLength });
      }
    },
    [row.id],
  );
  return encoded.byteLength;
}
