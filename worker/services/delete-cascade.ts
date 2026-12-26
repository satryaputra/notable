// Permanent deletes and their R2 cleanup.
//
// Owner-facing "delete" is a soft delete now (see `services/trash.ts`);
// rows only disappear for real through Trash purge (`purgeItems`,
// `emptyTrash`, the daily `purgeExpired` cron) and user deletion. Both
// funnel their R2 cleanup through `deleteFileObjects` below so there is
// exactly one definition of "every R2 object a file owns".
//
// D1 honors FKs only with `PRAGMA foreign_keys = ON` (per connection),
// which Drizzle does NOT set. So we cascade explicitly.

import { eq } from "drizzle-orm";
import { getDb, t } from "../db/client";
import { chunk, inIds } from "../db/filters";
import * as filesRepo from "../db/repos/files";
import {
  deleteCommittedBlobs,
  deleteKeysWithPrefix,
  r2FileKey,
  r2ThumbKey,
  thumbRecoveryPrefix,
} from "../lib/responses";
import type { Env, FileKind } from "../types";
import { deleteAllNoteAttachments, r2NoteAttachmentPrefix } from "./note-attachments";
import { storageTableReady } from "./quota";
import { deleteAllStaticSiteAssets, r2StaticSitePrefix } from "./static-site";

// R2's multi-key delete accepts up to 1000 keys per call.
const R2_DELETE_BATCH = 1000;

/**
 * Best-effort removal of every R2 object owned by the given files: the
 * blob (`scenes/{id}.json`), committed staging blobs (`committed/{id}/`),
 * thumbnail recovery snapshots (`write-recover/thumbs/{id}/`), the thumbnail,
 * note attachment prefixes and — for static sites — the whole
 * `static-sites/{id}/` prefix. When
 * `kind` is unknown the prefixes are listed anyway (a no-op for
 * non-sites/non-notes) so callers can't under-clean.
 *
 * Blob + thumb keys go out in multi-key deletes so a large purge stays
 * well under the Worker subrequest budget; only prefix-owned objects
 * need the per-file list call. Best-effort by default: D1 is the source
 * of truth and a leftover object is merely wasted storage. `strict`
 * propagates actual R2 list/delete failures so hosted purge can abort
 * before dropping D1 rows and freeing usage for an uncleaned object.
 */
export interface DeleteFileObjectsOptions {
  strict?: boolean;
}

export async function deleteFileObjects(
  env: Env,
  files: readonly { id: string; kind?: FileKind }[],
  opts: DeleteFileObjectsOptions = {},
): Promise<void> {
  if (files.length === 0) return;
  const strict = opts.strict === true;
  const keys = files.flatMap((f) => [r2FileKey(f.id), r2ThumbKey(f.id)]);
  const tasks: Promise<unknown>[] = chunk(keys, R2_DELETE_BATCH).map((batch) =>
    strict
      ? env.R2.delete(batch)
      : env.R2.delete(batch).catch(() => Promise.allSettled(batch.map((k) => env.R2.delete(k)))),
  );
  for (const f of files) {
    // Sweep every committed staging object and thumbnail recovery snapshot,
    // including orphans left by failed cleanup on earlier saves.
    tasks.push(deleteCommittedBlobs(env, f.id));
    tasks.push(deleteKeysWithPrefix(env, thumbRecoveryPrefix(f.id)));
    if (f.kind === undefined || f.kind === "static-site") {
      tasks.push(
        strict
          ? deleteKeysWithPrefix(env, r2StaticSitePrefix(f.id))
          : deleteAllStaticSiteAssets(env, f.id),
      );
    }
    if (f.kind === undefined || f.kind === "notes") {
      tasks.push(
        strict
          ? deleteKeysWithPrefix(env, r2NoteAttachmentPrefix(f.id))
          : deleteAllNoteAttachments(env, f.id),
      );
    }
  }
  if (strict) await Promise.all(tasks);
  else await Promise.allSettled(tasks);
}

// Delete a user and everything they own: files (rows + R2 + thumbs),
// folders, tags + taggings, shares, and invites they created. Trashed
// files are included — they still own R2 objects.
// Best-effort on R2: a partial failure leaves orphan objects but D1
// stays consistent.
export async function deleteUserCascade(env: Env, userId: string): Promise<void> {
  const db = getDb(env);
  const fileRefs = await filesRepo.listAllIdsIncludingTrashed(env, userId);

  const fileIds = fileRefs.map((file) => file.id);
  const cleanupStorage = fileIds.length > 0 && (await storageTableReady(env));

  // Wipe owner-scoped rows from organization tables. Order matters
  // only for FK-honoring engines; with `PRAGMA foreign_keys = ON` D1
  // would cascade most of these. We run them explicitly so behavior
  // is the same on a connection without the pragma.
  await db.batch([
    db.delete(t.shares).where(eq(t.shares.owner, userId)),
    db.delete(t.taggings).where(eq(t.taggings.owner, userId)),
    db.delete(t.tags).where(eq(t.tags.owner, userId)),
    ...(cleanupStorage
      ? chunk(fileIds, 50).map((ids) =>
          db.delete(t.fileStorageBytes).where(inIds(t.fileStorageBytes.file_id, ids)),
        )
      : []),
    db.delete(t.files).where(eq(t.files.owner, userId)),
  ]);

  await deleteFileObjects(env, fileRefs);

  // Folders go after files (folders may be referenced by files via
  // ON DELETE SET NULL; with all the user's files gone it's a clean drop).
  // Then invites created by the user, then the user row itself.
  await db.batch([
    db.delete(t.folders).where(eq(t.folders.owner, userId)),
    db.delete(t.invites).where(eq(t.invites.created_by, userId)),
    db.delete(t.users).where(eq(t.users.id, userId)),
  ]);
}
