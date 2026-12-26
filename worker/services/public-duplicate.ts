// Authenticated duplication of eligible Public files
// (`POST /api/public/:username/items/:slug/duplicate`).
//
// The recipient's hosted session authorizes the write; the source is
// authorized by its live Public publication and active author account.
// Access, download permission and recipient capabilities are rechecked at
// action time and guarded again by the final D1 INSERT, so a concurrent
// withdrawal, download toggle, suspension, quota conflict or name collision
// cannot commit a copy. Capacity is reserved once (including thumbnails and
// note attachments); any failure sweeps the new R2 objects before the
// reservation is released. The copy is always a fresh private file owned by
// the recipient, with no publication, share grant, tag or slug of the source.

import * as filesRepo from "../db/repos/files";
import { hostedAccountIsActive } from "../hosted-account";
import {
  assertMemberMayCreateKind,
  assertMemberStoredDocument,
  assertMemberSupportedImage,
  FilePolicyError,
} from "../hosted-file-policy";
import {
  loadPublicPublishedItem,
  PUBLIC_UNAVAILABLE,
  resolvePublicProfileOwner,
} from "../hosted-profile";
import { normalizeHostedUsername } from "../hosted-username";
import { newId } from "../lib/crypto";
import { copyName } from "../lib/items";
import { r2FileKey, r2ThumbKey, readCommittedBlob } from "../lib/responses";
import { now } from "../lib/util";
import type { Env, FileKind, FileRow } from "../types";
import { rowToMeta } from "../types";
import { deleteFileObjects } from "./delete-cascade";
import {
  listNoteAttachments,
  r2NoteAttachmentKey,
  rewriteNoteBlobAttachmentUrls,
} from "./note-attachments";
import {
  assertMemberAttachmentSize,
  assertMemberDocumentSize,
  QuotaError,
  withQuota,
} from "./quota";

/** Document kinds a hosted member can own and use independently. */
export const PUBLIC_DUPLICATE_KINDS = new Set<FileKind>(["notes", "excalidraw", "drawio"]);

export class PublicDuplicateError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "PublicDuplicateError";
  }
}

export interface DuplicatePublicResult {
  files: ReturnType<typeof rowToMeta>[];
  folders: [];
}

export function publicDuplicateErrorResponse(error: unknown): Response | null {
  if (
    error instanceof PublicDuplicateError ||
    error instanceof FilePolicyError ||
    error instanceof QuotaError
  ) {
    return new Response(JSON.stringify({ error: error.message }), {
      status: error.status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }
  return null;
}

interface PublicSource {
  file: FileRow;
  owner: string;
  slug: string;
}

/** Re-resolve the Public projection and the live source row on every attempt. */
export async function resolvePublicDuplicateSource(
  env: Env,
  username: string,
  slug: string,
): Promise<PublicSource> {
  const normalized = normalizeHostedUsername(username);
  const profileOwner = await resolvePublicProfileOwner(env, normalized);
  if (!profileOwner) throw new PublicDuplicateError(404, PUBLIC_UNAVAILABLE);
  const item = await loadPublicPublishedItem(env, profileOwner.username, slug);
  if (item?.type !== "file" || !item.fileId) {
    throw new PublicDuplicateError(404, PUBLIC_UNAVAILABLE);
  }
  if (!item.allowDownload) {
    throw new PublicDuplicateError(403, "downloads disabled for this publication");
  }
  if (!PUBLIC_DUPLICATE_KINDS.has(item.kind as FileKind)) {
    throw new PublicDuplicateError(403, "this file type cannot be duplicated");
  }
  const file = await filesRepo.findById(env, profileOwner.userId, item.fileId);
  if (!file || file.deleted_at !== null || !PUBLIC_DUPLICATE_KINDS.has(file.kind)) {
    throw new PublicDuplicateError(404, PUBLIC_UNAVAILABLE);
  }
  return { file, owner: profileOwner.userId, slug };
}

export async function assertPublicDuplicateRecipient(
  env: Env,
  recipient: string,
  kind: FileKind,
): Promise<void> {
  if (!(await hostedAccountIsActive(env, recipient))) {
    throw new PublicDuplicateError(401, "not authenticated");
  }
  try {
    await assertMemberMayCreateKind(env, recipient, kind);
  } catch (error) {
    if (error instanceof FilePolicyError) {
      throw new PublicDuplicateError(error.status, error.message);
    }
    throw error;
  }
}

/** Rewrite references in the destination blob so it never points at the
 *  source note's attachments or carries the source's Excalidraw title. */
export function rewritePublicCopyBlob(
  kind: FileKind,
  sourceBytes: Uint8Array,
  sourceId: string,
  destId: string,
  destName: string,
): Uint8Array {
  const text = new TextDecoder().decode(sourceBytes);
  if (kind === "notes") {
    const rewritten = rewriteNoteBlobAttachmentUrls(text, sourceId, destId);
    return rewritten === null ? sourceBytes : new TextEncoder().encode(rewritten);
  }
  if (kind === "excalidraw") {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const blob = parsed as Record<string, unknown>;
        const appState =
          blob.appState && typeof blob.appState === "object" && !Array.isArray(blob.appState)
            ? (blob.appState as Record<string, unknown>)
            : {};
        return new TextEncoder().encode(
          JSON.stringify({ ...blob, appState: { ...appState, name: destName } }),
        );
      }
    } catch {
      // Unparseable blob: copy verbatim.
    }
  }
  return sourceBytes;
}

/** Build a fresh private row. Never inherits ownership, folder, publication,
 *  share grants, tags, stars or the source's slug. */
export function privateCopyRow(
  src: FileRow,
  recipient: string,
  id: string,
  name: string,
  sizeBytes: number,
  hasThumb: boolean,
  ts: number,
): FileRow {
  return {
    id,
    owner: recipient,
    folder_id: null,
    name,
    kind: src.kind,
    version: 1,
    size_bytes: sizeBytes,
    committed_key: null,
    mime: null,
    has_thumb: hasThumb,
    thumb_updated_at: hasThumb ? ts : 0,
    created_at: ts,
    updated_at: ts,
    deleted_at: null,
    trashed_via: null,
    starred_at: null,
  };
}

interface PreparedAttachment {
  id: string;
  bytes: Uint8Array;
  httpMetadata?: R2HTTPMetadata;
  customMetadata?: Record<string, string>;
}

async function prepareAttachments(
  env: Env,
  recipient: string,
  sourceNoteId: string,
): Promise<PreparedAttachment[]> {
  const attachments = await listNoteAttachments(env, sourceNoteId);
  const out: PreparedAttachment[] = [];
  for (const attachment of attachments) {
    await assertMemberAttachmentSize(env, recipient, attachment.sizeBytes);
    const obj = await env.R2.get(r2NoteAttachmentKey(sourceNoteId, attachment.id));
    if (!obj) throw new PublicDuplicateError(409, "Source attachment changed during duplication");
    const bytes = new Uint8Array(await obj.arrayBuffer());
    try {
      await assertMemberSupportedImage(env, recipient, bytes, attachment.mime);
    } catch (error) {
      if (error instanceof FilePolicyError) {
        throw new PublicDuplicateError(error.status, error.message);
      }
      throw error;
    }
    out.push({
      id: attachment.id,
      bytes,
      httpMetadata: obj.httpMetadata,
      customMetadata: obj.customMetadata,
    });
  }
  return out;
}

async function rootFileNames(env: Env, recipient: string): Promise<Set<string>> {
  const rows = await env.DB.prepare(
    "SELECT name FROM files WHERE owner = ? AND folder_id IS NULL AND deleted_at IS NULL",
  )
    .bind(recipient)
    .all<{ name: string }>();
  return new Set((rows.results ?? []).map((row) => row.name));
}

/** Commit the copy only if the source is still Public, downloadable, live and
 *  active, the recipient is still active, and the chosen name is free. */
function guardedInsertStatements(
  env: Env,
  row: FileRow,
  source: PublicSource,
  recipient: string,
  thumbBytes: number,
  attachmentBytes: number,
) {
  const insertFile = env.DB.prepare(
    `INSERT INTO files (
       id, owner, folder_id, name, kind, version, size_bytes, committed_key, mime,
       has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at
     )
     SELECT ?, ?, NULL, ?, ?, 1, ?, NULL, NULL, ?, ?, ?, ?, NULL, NULL, NULL
     WHERE EXISTS (
       SELECT 1 FROM files src
       JOIN hosted_publications p
         ON p.owner = src.owner AND p.target_type = 'file'
            AND p.target_id = src.id AND p.slug = ? AND p.allow_download = 1
       JOIN users su ON su.id = src.owner
       LEFT JOIN hosted_account_deletions sd ON sd.user_id = su.id
       WHERE src.id = ? AND src.owner = ? AND src.deleted_at IS NULL
         AND src.version = ? AND src.kind IN ('notes', 'excalidraw', 'drawio')
         AND su.disabled = 0 AND sd.user_id IS NULL
         AND (p.source = 'direct' OR EXISTS (
           WITH RECURSIVE ancestors(id, parent_id) AS (
             SELECT f.id, f.parent_id FROM folders f
              WHERE f.id = src.folder_id AND f.owner = src.owner AND f.deleted_at IS NULL
             UNION ALL
             SELECT parent.id, parent.parent_id FROM folders parent
               JOIN ancestors a ON parent.id = a.parent_id
              WHERE parent.owner = src.owner AND parent.deleted_at IS NULL
           )
           SELECT 1 FROM ancestors a
             JOIN hosted_publications fp
               ON fp.owner = src.owner AND fp.target_type = 'folder'
                  AND fp.target_id = a.id AND fp.source = 'direct'
             JOIN folders live
               ON live.id = a.id AND live.owner = src.owner AND live.deleted_at IS NULL
         ))
     )
     AND EXISTS (
       SELECT 1 FROM users ru
         LEFT JOIN hosted_account_deletions rd ON rd.user_id = ru.id
        WHERE ru.id = ? AND ru.disabled = 0 AND rd.user_id IS NULL
     )
     AND NOT EXISTS (
       SELECT 1 FROM files rf
        WHERE rf.owner = ? AND rf.folder_id IS NULL
          AND rf.deleted_at IS NULL AND rf.name = ?
     )`,
  ).bind(
    row.id,
    recipient,
    row.name,
    row.kind,
    row.size_bytes,
    row.has_thumb ? 1 : 0,
    row.thumb_updated_at,
    row.created_at,
    row.updated_at,
    source.slug,
    source.file.id,
    source.owner,
    source.file.version,
    recipient,
    recipient,
    row.name,
  );
  const insertBytes = env.DB.prepare(
    `INSERT INTO file_storage_bytes (file_id, thumb_bytes, attachment_bytes)
     SELECT ?, ?, ? WHERE EXISTS (
       SELECT 1 FROM files WHERE id = ? AND owner = ?
     )`,
  ).bind(row.id, thumbBytes, attachmentBytes, row.id, recipient);
  return [insertFile, insertBytes];
}

async function cleanupFailedCopy(env: Env, id: string, kind: FileKind, cause: unknown) {
  try {
    await deleteFileObjects(env, [{ id, kind }], { strict: true });
  } catch (cleanupError) {
    throw new AggregateError([cause, cleanupError], "Duplicate cleanup failed");
  }
  throw cause;
}

/** Duplicate one eligible Public file into the recipient's private root. */
export async function duplicatePublicFile(
  env: Env,
  recipient: string,
  username: string,
  slug: string,
): Promise<DuplicatePublicResult> {
  const source = await resolvePublicDuplicateSource(env, username, slug);
  await assertPublicDuplicateRecipient(env, recipient, source.file.kind);

  const blob = await readCommittedBlob(env, source.file);
  if (!blob) throw new PublicDuplicateError(404, PUBLIC_UNAVAILABLE);
  const sourceBytes = new Uint8Array(await blob.arrayBuffer());
  const blobText = new TextDecoder().decode(sourceBytes);
  try {
    await assertMemberStoredDocument(env, recipient, blobText);
  } catch (error) {
    if (error instanceof FilePolicyError) {
      throw new PublicDuplicateError(error.status, error.message);
    }
    throw error;
  }

  const destId = newId();
  const destName = copyName(source.file.name, await rootFileNames(env, recipient));
  const destBytes = rewritePublicCopyBlob(
    source.file.kind,
    sourceBytes,
    source.file.id,
    destId,
    destName,
  );
  await assertMemberDocumentSize(env, recipient, destBytes.byteLength);

  const thumb = source.file.has_thumb ? await env.R2.get(r2ThumbKey(source.file.id)) : null;
  const thumbBytes = thumb ? new Uint8Array(await thumb.arrayBuffer()) : null;
  const attachments =
    source.file.kind === "notes" ? await prepareAttachments(env, recipient, source.file.id) : [];
  const attachmentBytes = attachments.reduce((total, item) => total + item.bytes.byteLength, 0);
  const bytes = destBytes.byteLength + (thumbBytes?.byteLength ?? 0) + attachmentBytes;
  const row = privateCopyRow(
    source.file,
    recipient,
    destId,
    destName,
    destBytes.byteLength,
    Boolean(thumb),
    now(),
  );

  return await withQuota(
    env,
    recipient,
    { bytes, files: 1, folders: 0 },
    async () => {
      // Recheck access and capabilities immediately before any R2 write.
      await resolvePublicDuplicateSource(env, username, slug);
      await assertPublicDuplicateRecipient(env, recipient, source.file.kind);
      try {
        await env.R2.put(r2FileKey(destId), destBytes, {
          httpMetadata: {
            contentType:
              source.file.kind === "drawio"
                ? (blob.httpMetadata?.contentType ?? "application/xml")
                : "application/json",
          },
        });
        if (thumb && thumbBytes) {
          await env.R2.put(r2ThumbKey(destId), thumbBytes, {
            httpMetadata: thumb.httpMetadata,
          });
        }
        for (const attachment of attachments) {
          await env.R2.put(r2NoteAttachmentKey(destId, attachment.id), attachment.bytes, {
            httpMetadata: attachment.httpMetadata,
            customMetadata: attachment.customMetadata,
          });
        }
        const [inserted] = await env.DB.batch(
          guardedInsertStatements(
            env,
            row,
            source,
            recipient,
            thumbBytes?.byteLength ?? 0,
            attachmentBytes,
          ),
        );
        if ((inserted?.meta.changes ?? 0) !== 1) {
          throw new PublicDuplicateError(
            409,
            "This file is no longer available to duplicate, or a file with the same name already exists.",
          );
        }
      } catch (error) {
        await cleanupFailedCopy(env, destId, row.kind, error);
      }
      return { files: [rowToMeta(row, [])], folders: [] };
    },
    [],
  );
}
