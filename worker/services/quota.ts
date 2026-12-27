// Hosted member quota enforcement.
//
// Self-hosted installs and the hosted Owner keep the existing safety
// caps only. Regular hosted members are also bound by the configured
// MAX_* limits. Trash still counts until purge. Writes reserve capacity
// first so concurrent requests cannot overshoot, and a refused write
// must not mutate existing objects.

import { HOSTED_MEMBER_WRITE_LIMIT } from "../../src/lib/hosted-limits";
import * as identitiesRepo from "../db/repos/hosted-identities";
import { type DeploymentLimits, resolveDeploymentConfig } from "../deployment";
import { resolveOwnerUserId } from "../hosted-identity";
import {
  consumeHostedRateLimit,
  HOSTED_WRITE_LIMIT,
  HOSTED_WRITE_WINDOW_MS,
} from "../hosted-rate-limit";
import { newId } from "../lib/crypto";
import { errorResponse, r2ThumbKey } from "../lib/responses";
import { now } from "../lib/util";
import type { Env } from "../types";

export const MB = 1024 * 1024;
/** Matches `MAX_FILE_BYTES` in `file-blob.ts`. */
export const SAFETY_DOCUMENT_BYTES = 25 * MB;
/** Matches `MAX_UPLOAD_BYTES` in `file-blob.ts`. */
export const SAFETY_UPLOAD_BYTES = 100 * MB;

const HOLD_TTL_MS = 2 * 60 * 1000;
const RESERVE_ATTEMPTS = 5;

export interface QuotaDelta {
  bytes?: number;
  files?: number;
  folders?: number;
}

export interface MeasuredUsage {
  storageBytes: number;
  fileCount: number;
  folderCount: number;
}

export class QuotaError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "QuotaError";
  }
}

export function quotaErrorResponse(error: unknown): Response | null {
  if (error instanceof QuotaError) return errorResponse(error.status, error.message);
  return null;
}

export function mbToBytes(mb: number): number {
  return mb * MB;
}

export function allowsNoGrow(nextBytes: number, previousBytes: number): boolean {
  return nextBytes <= previousBytes;
}

export function memberDocumentCapBytes(limits: DeploymentLimits, safetyCap: number): number {
  return Math.min(mbToBytes(limits.maxDocumentMb), safetyCap);
}

export function memberAttachmentCapBytes(limits: DeploymentLimits, safetyCap: number): number {
  return Math.min(mbToBytes(limits.maxAttachmentMb), safetyCap);
}

export function isImageMime(mime: string | null | undefined): boolean {
  return Boolean(mime?.toLowerCase().startsWith("image/"));
}

export function largestImageBytes(assets: readonly { contentType: string; bytes: Uint8Array }[]) {
  return assets.reduce(
    (max, asset) => (isImageMime(asset.contentType) ? Math.max(max, asset.bytes.byteLength) : max),
    0,
  );
}

export function growthBytes(nextBytes: number, previousBytes: number): number {
  return Math.max(0, nextBytes - previousBytes);
}

export const STORAGE_WARNING_RATIO = 0.8;

export function storageWarningDue(storageBytes: number, maxStorageBytes: number): boolean {
  if (maxStorageBytes <= 0) return false;
  return storageBytes / maxStorageBytes >= STORAGE_WARNING_RATIO;
}

export interface WorkspaceUsageLimits {
  maxStorageBytes: number;
  maxFiles: number;
  maxFolders: number;
  maxDocumentBytes: number;
  maxAttachmentBytes: number;
}

export interface WorkspaceUsage extends MeasuredUsage {
  limits: WorkspaceUsageLimits | null;
}

function hostedLimits(env: Env): DeploymentLimits | null {
  const deployment = resolveDeploymentConfig(env);
  if (!deployment.ok || deployment.config.mode !== "hosted") return null;
  return deployment.config.limits;
}

export async function memberQuotaApplies(env: Env, userId: string): Promise<boolean> {
  const deployment = resolveDeploymentConfig(env);
  if (!deployment.ok || deployment.config.mode !== "hosted") return false;

  const identity = await identitiesRepo.findByUserId(env, userId);
  if (
    identity &&
    deployment.config.ownerGithubId &&
    identity.github_id === deployment.config.ownerGithubId
  ) {
    return false;
  }

  const owner = await resolveOwnerUserId(env);
  if (owner.ok && owner.userId === userId) return false;
  return true;
}

async function requireLimits(env: Env): Promise<DeploymentLimits> {
  const limits = hostedLimits(env);
  if (!limits) {
    throw new QuotaError(503, "hosted quota configuration is unavailable");
  }
  return limits;
}

export async function assertMemberDocumentSize(
  env: Env,
  userId: string,
  nextBytes: number,
  previousBytes = 0,
  safetyCap = SAFETY_DOCUMENT_BYTES,
): Promise<void> {
  if (!(await memberQuotaApplies(env, userId))) return;
  const limits = await requireLimits(env);
  const cap = memberDocumentCapBytes(limits, safetyCap);
  if (nextBytes > cap && !allowsNoGrow(nextBytes, previousBytes)) {
    throw new QuotaError(413, `document too large (max ${limits.maxDocumentMb} MB)`);
  }
}

export async function assertMemberAttachmentSize(
  env: Env,
  userId: string,
  nextBytes: number,
  safetyCap = SAFETY_UPLOAD_BYTES,
): Promise<void> {
  if (!(await memberQuotaApplies(env, userId))) return;
  const limits = await requireLimits(env);
  const cap = memberAttachmentCapBytes(limits, safetyCap);
  if (nextBytes > cap) {
    throw new QuotaError(413, `attachment too large (max ${limits.maxAttachmentMb} MB)`);
  }
}

export async function assertMemberUploadSize(
  env: Env,
  userId: string,
  nextBytes: number,
  mime: string | null | undefined,
): Promise<void> {
  if (!(await memberQuotaApplies(env, userId))) return;
  const limits = await requireLimits(env);
  const docCap = memberDocumentCapBytes(limits, SAFETY_UPLOAD_BYTES);
  if (isImageMime(mime)) {
    const attachmentCap = memberAttachmentCapBytes(limits, SAFETY_UPLOAD_BYTES);
    // Client-supplied MIME on generic uploads is unverified, so never let an
    // `image/*` label grant a larger cap than the per-document limit.
    const cap = Math.min(docCap, attachmentCap);
    if (nextBytes > cap) {
      const limitMb = Math.min(limits.maxDocumentMb, limits.maxAttachmentMb);
      throw new QuotaError(413, `upload too large (max ${limitMb} MB)`);
    }
    return;
  }
  await assertMemberDocumentSize(env, userId, nextBytes, 0, SAFETY_UPLOAD_BYTES);
}

export async function noteAttachmentBytes(env: Env, noteId: string): Promise<number> {
  let total = 0;
  let cursor: string | undefined;
  do {
    const list = await env.R2.list({
      prefix: `note-attachments/${noteId}/`,
      cursor,
      limit: 1000,
    });
    for (const obj of list.objects) total += obj.size;
    cursor = list.truncated ? list.cursor : undefined;
  } while (cursor);
  return total;
}

async function readThumbBytesFromR2(env: Env, fileId: string, _hasThumb: boolean): Promise<number> {
  // Always HEAD R2 even when `has_thumb` is false so a failed first-thumbnail
  // metadata commit cannot permanently cache 0 while the object remains in R2.
  const head = await env.R2.head(r2ThumbKey(fileId));
  return head?.size ?? 0;
}

export async function storageTableReady(env: Env): Promise<boolean> {
  try {
    await env.DB.prepare("SELECT file_id FROM file_storage_bytes LIMIT 1").first();
    return true;
  } catch {
    return false;
  }
}

async function reconcileCursorReady(env: Env): Promise<boolean> {
  try {
    await env.DB.prepare("SELECT id FROM hosted_quota_reconcile_cursor LIMIT 1").first();
    return true;
  } catch {
    return false;
  }
}

async function readStorageRow(
  env: Env,
  fileId: string,
): Promise<{ thumb_bytes: number | null; attachment_bytes: number | null } | null> {
  if (!(await storageTableReady(env))) return null;
  return await env.DB.prepare(
    "SELECT thumb_bytes, attachment_bytes FROM file_storage_bytes WHERE file_id = ?",
  )
    .bind(fileId)
    .first<{ thumb_bytes: number | null; attachment_bytes: number | null }>();
}

async function ensureStorageRow(env: Env, fileId: string): Promise<void> {
  await env.DB.prepare(
    "INSERT OR IGNORE INTO file_storage_bytes (file_id, thumb_bytes, attachment_bytes) VALUES (?, NULL, NULL)",
  )
    .bind(fileId)
    .run();
}

async function casUnknownBytes(
  env: Env,
  fileId: string,
  column: "thumb_bytes" | "attachment_bytes",
  bytes: number,
): Promise<number> {
  await ensureStorageRow(env, fileId);
  await env.DB.prepare(
    `UPDATE file_storage_bytes SET ${column} = ? WHERE file_id = ? AND ${column} IS NULL`,
  )
    .bind(bytes, fileId)
    .run();
  const row = await env.DB.prepare(
    `SELECT ${column} AS bytes FROM file_storage_bytes WHERE file_id = ?`,
  )
    .bind(fileId)
    .first<{ bytes: number | null }>();
  return Number(row?.bytes ?? bytes);
}

export async function initFileStorageBytes(env: Env, fileId: string): Promise<void> {
  // The file already exists. A missing cache row is backfilled on the next
  // measurement, so a cache failure must not report a failed file creation.
  await env.DB.prepare(
    "INSERT OR IGNORE INTO file_storage_bytes (file_id, thumb_bytes, attachment_bytes) VALUES (?, 0, 0)",
  )
    .bind(fileId)
    .run()
    .catch(() => {});
}

export async function deleteFileStorageBytes(env: Env, fileIds: readonly string[]): Promise<void> {
  if (fileIds.length === 0 || !(await storageTableReady(env))) return;
  for (let i = 0; i < fileIds.length; i += 50) {
    const batch = fileIds.slice(i, i + 50);
    const placeholders = batch.map(() => "?").join(", ");
    await env.DB.prepare(`DELETE FROM file_storage_bytes WHERE file_id IN (${placeholders})`)
      .bind(...batch)
      .run();
  }
}

export async function markThumbBytesUnknown(env: Env, fileId: string): Promise<void> {
  if (!(await storageTableReady(env))) return;
  await ensureStorageRow(env, fileId);
  await env.DB.prepare("UPDATE file_storage_bytes SET thumb_bytes = NULL WHERE file_id = ?")
    .bind(fileId)
    .run();
}

export async function markAttachmentBytesUnknown(env: Env, fileId: string): Promise<void> {
  if (!(await storageTableReady(env))) return;
  await ensureStorageRow(env, fileId);
  await env.DB.prepare("UPDATE file_storage_bytes SET attachment_bytes = NULL WHERE file_id = ?")
    .bind(fileId)
    .run();
}

export async function ensureFileThumbBytes(
  env: Env,
  fileId: string,
  hasThumb: boolean,
): Promise<number> {
  if (!(await storageTableReady(env))) return await readThumbBytesFromR2(env, fileId, hasThumb);
  const row = await readStorageRow(env, fileId);
  if (row?.thumb_bytes !== null && row?.thumb_bytes !== undefined) return row.thumb_bytes;
  const measured = await readThumbBytesFromR2(env, fileId, hasThumb);
  return await casUnknownBytes(env, fileId, "thumb_bytes", measured);
}

export async function ensureNoteAttachmentBytes(env: Env, noteId: string): Promise<number> {
  if (!(await storageTableReady(env))) return await noteAttachmentBytes(env, noteId);
  const row = await readStorageRow(env, noteId);
  if (row?.attachment_bytes !== null && row?.attachment_bytes !== undefined) {
    return row.attachment_bytes;
  }
  const measured = await noteAttachmentBytes(env, noteId);
  return await casUnknownBytes(env, noteId, "attachment_bytes", measured);
}

export async function addNoteAttachmentBytes(
  env: Env,
  noteId: string,
  size: number,
): Promise<void> {
  if (!(await storageTableReady(env))) return;
  // Increment only after the caller has initialized a known counter.
  // Listing R2 here would race with the object that was just written.
  const updated = await env.DB.prepare(
    `UPDATE file_storage_bytes SET attachment_bytes = attachment_bytes + ?
     WHERE file_id = ? AND attachment_bytes IS NOT NULL`,
  )
    .bind(size, noteId)
    .run();
  if (!updated.meta.changes) {
    await markAttachmentBytesUnknown(env, noteId);
    throw new Error("attachment byte metadata update failed");
  }
}

export function setFileThumbBytesStatement(
  env: Env,
  fileId: string,
  bytes: number,
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO file_storage_bytes (file_id, thumb_bytes, attachment_bytes) VALUES (?, ?, NULL)
     ON CONFLICT(file_id) DO UPDATE SET thumb_bytes = excluded.thumb_bytes`,
  ).bind(fileId, bytes);
}

export async function setFileThumbBytes(env: Env, fileId: string, bytes: number): Promise<void> {
  if (!(await storageTableReady(env))) return;
  await setFileThumbBytesStatement(env, fileId, bytes).run();
}

const SCHEDULED_RECONCILE_LIMIT = 200;

type ReconcileFileRow = {
  owner: string;
  id: string;
  kind: string;
  has_thumb: number;
  thumb_bytes: number | null;
  attachment_bytes: number | null;
  revision: number;
  live_hold: number;
};

type ReconcileCursor = { last_owner: string | null; last_file_id: string | null };

// Read counters, revision and holds in one snapshot so every later write
// can detect a concurrent upload or save.
const RECONCILE_FILE_SELECT = `SELECT f.owner, f.id, f.kind, f.has_thumb, s.thumb_bytes, s.attachment_bytes,
       COALESCE(u.revision, 0) AS revision,
       EXISTS (
         SELECT 1 FROM hosted_quota_holds q WHERE q.user_id = f.owner AND q.expires_at > ?
       ) AS live_hold
     FROM files f
     LEFT JOIN file_storage_bytes s ON s.file_id = f.id
     LEFT JOIN hosted_quota_usage u ON u.user_id = f.owner`;

async function readReconcileCursor(
  env: Env,
): Promise<{ last_owner: string | null; last_file_id: string | null }> {
  await env.DB.prepare(
    "INSERT OR IGNORE INTO hosted_quota_reconcile_cursor (id, last_owner, last_file_id) VALUES (1, NULL, NULL)",
  ).run();
  const row = await env.DB.prepare(
    "SELECT last_owner, last_file_id FROM hosted_quota_reconcile_cursor WHERE id = 1",
  ).first<{ last_owner: string | null; last_file_id: string | null }>();
  return {
    last_owner: row?.last_owner ?? null,
    last_file_id: row?.last_file_id ?? null,
  };
}

function reconcileCursorUpdate(
  env: Env,
  previous: ReconcileCursor,
  next: ReconcileCursor,
): D1PreparedStatement {
  return env.DB.prepare(
    `UPDATE hosted_quota_reconcile_cursor
     SET last_owner = ?, last_file_id = ?
     WHERE id = 1 AND last_owner IS ? AND last_file_id IS ?`,
  ).bind(next.last_owner, next.last_file_id, previous.last_owner, previous.last_file_id);
}

async function writeReconcileCursor(
  env: Env,
  previous: ReconcileCursor,
  next: ReconcileCursor,
): Promise<boolean> {
  const updated = await reconcileCursorUpdate(env, previous, next).run();
  return Boolean(updated.meta.changes);
}

async function nextReconcileFiles(
  env: Env,
  cursor: ReconcileCursor,
  limit: number,
  end?: ReconcileCursor,
): Promise<ReconcileFileRow[]> {
  const rows = await env.DB.prepare(
    `${RECONCILE_FILE_SELECT}
     INNER JOIN hosted_identities h ON h.user_id = f.owner
     WHERE ((? IS NULL AND ? IS NULL)
        OR f.owner > ?
        OR (f.owner = ? AND f.id > ?))
       AND (? IS NULL OR f.owner < ? OR (f.owner = ? AND f.id <= ?))
     ORDER BY f.owner, f.id
     LIMIT ?`,
  )
    .bind(
      now(),
      cursor.last_owner,
      cursor.last_file_id,
      cursor.last_owner,
      cursor.last_owner,
      cursor.last_file_id,
      end?.last_owner ?? null,
      end?.last_owner ?? null,
      end?.last_owner ?? null,
      end?.last_file_id ?? null,
      limit,
    )
    .all<ReconcileFileRow>();
  return rows.results ?? [];
}

async function reconcileStorageUpdate(
  env: Env,
  row: ReconcileFileRow,
): Promise<D1PreparedStatement | null> {
  // Skip live writers so an in-flight upload cannot lose a committed
  // increment to a stale R2 list. The next wraparound retries the file.
  if (row.live_hold) return null;
  const revision = Number(row.revision);
  const previousThumb = row.thumb_bytes ?? null;
  const previousAttachment = row.attachment_bytes ?? null;
  const thumbBytes = await readThumbBytesFromR2(env, row.id, Boolean(row.has_thumb));
  const attachmentBytes =
    row.kind === "notes" ? await noteAttachmentBytes(env, row.id) : previousAttachment;
  if (thumbBytes === previousThumb && attachmentBytes === previousAttachment) return null;

  return env.DB.prepare(
    `INSERT INTO file_storage_bytes (file_id, thumb_bytes, attachment_bytes)
     SELECT f.id, ?, ?
     FROM files f
     WHERE f.id = ? AND f.owner = ?
       AND NOT EXISTS (
         SELECT 1 FROM hosted_quota_holds WHERE user_id = ? AND expires_at > ?
       )
       AND COALESCE(
         (SELECT revision FROM hosted_quota_usage WHERE user_id = ?), 0
       ) = ?
     ON CONFLICT(file_id) DO UPDATE SET
       thumb_bytes = excluded.thumb_bytes,
       attachment_bytes = excluded.attachment_bytes
     WHERE file_storage_bytes.thumb_bytes IS ?
       AND file_storage_bytes.attachment_bytes IS ?`,
  ).bind(
    thumbBytes,
    attachmentBytes,
    row.id,
    row.owner,
    row.owner,
    now(),
    row.owner,
    revision,
    previousThumb,
    previousAttachment,
  );
}

export async function reconcileKnownFile(env: Env, userId: string, fileId: string): Promise<void> {
  if (!(await storageTableReady(env))) return;
  const row = await env.DB.prepare(
    `${RECONCILE_FILE_SELECT}
     WHERE f.owner = ? AND f.id = ?`,
  )
    .bind(now(), userId, fileId)
    .first<ReconcileFileRow>();
  if (!row) return;
  const update = await reconcileStorageUpdate(env, row);
  if (update) await update.run();
}

export async function reconcileHostedStorage(env: Env): Promise<void> {
  const deployment = resolveDeploymentConfig(env);
  if (!deployment.ok || deployment.config.mode !== "hosted") return;
  if (!(await storageTableReady(env))) return;
  if (!(await reconcileCursorReady(env))) return;

  let cursor = await readReconcileCursor(env);
  const start = cursor;
  let remaining = SCHEDULED_RECONCILE_LIMIT;
  let wrapped = false;

  while (remaining > 0) {
    const batch = await nextReconcileFiles(env, cursor, remaining, wrapped ? start : undefined);
    if (batch.length === 0) {
      if (wrapped || (cursor.last_owner === null && cursor.last_file_id === null)) return;
      const reset = { last_owner: null, last_file_id: null };
      if (!(await writeReconcileCursor(env, cursor, reset))) return;
      if (start.last_owner === null && start.last_file_id === null) return;
      cursor = reset;
      wrapped = true;
      continue;
    }

    for (const row of batch) {
      const next = { last_owner: row.owner, last_file_id: row.id };
      let update: D1PreparedStatement | null = null;
      try {
        update = await reconcileStorageUpdate(env, row);
      } catch (error) {
        console.error("hosted storage reconcile failed", row.owner, row.id, error);
      }

      let advanced = false;
      if (update) {
        try {
          const results = await env.DB.batch([update, reconcileCursorUpdate(env, cursor, next)]);
          advanced = Boolean(results[1]?.meta.changes);
        } catch (error) {
          console.error("hosted storage reconcile failed", row.owner, row.id, error);
          advanced = await writeReconcileCursor(env, cursor, next);
        }
      } else {
        advanced = await writeReconcileCursor(env, cursor, next);
      }
      if (!advanced) return;
      cursor = next;
      remaining -= 1;
      if (remaining === 0) return;
    }
  }
}

export async function measureUsage(env: Env, userId: string): Promise<MeasuredUsage> {
  if (!(await storageTableReady(env))) {
    throw new QuotaError(503, "hosted quota store is unavailable");
  }

  const files = await env.DB.prepare(
    `SELECT COALESCE(SUM(
              f.size_bytes + COALESCE(s.thumb_bytes, 0) + COALESCE(s.attachment_bytes, 0)
            ), 0) AS storage_bytes,
            COUNT(*) AS file_count
     FROM files f
     LEFT JOIN file_storage_bytes s ON s.file_id = f.id
     WHERE f.owner = ?`,
  )
    .bind(userId)
    .first<{ storage_bytes: number; file_count: number }>();
  const folders = await env.DB.prepare(
    `SELECT COUNT(*) AS folder_count FROM folders WHERE owner = ?`,
  )
    .bind(userId)
    .first<{ folder_count: number }>();

  return {
    storageBytes: Number(files?.storage_bytes ?? 0),
    fileCount: Number(files?.file_count ?? 0),
    folderCount: Number(folders?.folder_count ?? 0),
  };
}

export async function workspaceUsage(
  env: Env,
  userId: string,
): Promise<WorkspaceUsage | undefined> {
  const deployment = resolveDeploymentConfig(env);
  if (!deployment.ok || deployment.config.mode !== "hosted") return undefined;
  const measured = await measureUsage(env, userId);
  if (!(await memberQuotaApplies(env, userId))) {
    return { ...measured, limits: null };
  }
  const limits = await requireLimits(env);
  return {
    ...measured,
    limits: {
      maxStorageBytes: mbToBytes(limits.maxStorageMb),
      maxFiles: limits.maxFiles,
      maxFolders: limits.maxFolders,
      maxDocumentBytes: mbToBytes(limits.maxDocumentMb),
      maxAttachmentBytes: mbToBytes(limits.maxAttachmentMb),
    },
  };
}

function positive(delta: QuotaDelta): Required<QuotaDelta> {
  return {
    bytes: Math.max(0, delta.bytes ?? 0),
    files: Math.max(0, delta.files ?? 0),
    folders: Math.max(0, delta.folders ?? 0),
  };
}

// The revision changes in the same D1 transaction as every hold insertion
// and release. A stale measurement cannot claim space after another write.
async function reserve(
  env: Env,
  userId: string,
  delta: Required<QuotaDelta>,
  fileIds: readonly string[],
): Promise<string> {
  const limits = await requireLimits(env);
  await env.DB.prepare("INSERT OR IGNORE INTO hosted_quota_usage (user_id) VALUES (?)")
    .bind(userId)
    .run();

  for (let attempt = 0; attempt < RESERVE_ATTEMPTS; attempt++) {
    const snapshot = await env.DB.prepare(
      `SELECT u.revision, COUNT(h.id) AS count, COALESCE(SUM(h.bytes), 0) AS bytes,
              COALESCE(SUM(h.files), 0) AS files, COALESCE(SUM(h.folders), 0) AS folders
       FROM hosted_quota_usage u LEFT JOIN hosted_quota_holds h
       ON h.user_id = u.user_id AND h.expires_at > ?
       WHERE u.user_id = ? GROUP BY u.user_id, u.revision`,
    )
      .bind(now(), userId)
      .first<Required<QuotaDelta> & { count: number; revision: number }>();
    if (!snapshot) throw new QuotaError(503, "hosted quota store is unavailable");
    if (snapshot.count >= HOSTED_MEMBER_WRITE_LIMIT) {
      throw new QuotaError(429, "too many concurrent writes");
    }

    for (const fileId of fileIds) {
      await reconcileKnownFile(env, userId, fileId);
    }
    const measured = await measureUsage(env, userId);
    if (delta.files && measured.fileCount + snapshot.files + delta.files > limits.maxFiles) {
      throw new QuotaError(413, `file quota exceeded (max ${limits.maxFiles})`);
    }
    if (
      delta.folders &&
      measured.folderCount + snapshot.folders + delta.folders > limits.maxFolders
    ) {
      throw new QuotaError(413, `folder quota exceeded (max ${limits.maxFolders})`);
    }
    if (
      delta.bytes &&
      measured.storageBytes + snapshot.bytes + delta.bytes > mbToBytes(limits.maxStorageMb)
    ) {
      throw new QuotaError(413, `storage quota exceeded (max ${limits.maxStorageMb} MB)`);
    }

    const holdId = newId();
    const ts = now();
    const [, inserted] = await env.DB.batch([
      env.DB.prepare("DELETE FROM hosted_quota_holds WHERE user_id = ? AND expires_at <= ?").bind(
        userId,
        ts,
      ),
      env.DB.prepare(
        `INSERT INTO hosted_quota_holds (id, user_id, bytes, files, folders, created_at, expires_at)
         SELECT ?, user_id, ?, ?, ?, ?, ? FROM hosted_quota_usage
         WHERE user_id = ? AND revision = ?`,
      ).bind(
        holdId,
        delta.bytes,
        delta.files,
        delta.folders,
        ts,
        ts + HOLD_TTL_MS,
        userId,
        snapshot.revision,
      ),
      env.DB.prepare(
        "UPDATE hosted_quota_usage SET revision = revision + 1 WHERE user_id = ? AND revision = ?",
      ).bind(userId, snapshot.revision),
    ]);
    if (inserted.meta.changes) return holdId;
  }
  throw new QuotaError(429, "concurrent quota changes, please retry");
}

async function releaseHold(env: Env, userId: string, holdId: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM hosted_quota_holds WHERE id = ? AND user_id = ?").bind(
      holdId,
      userId,
    ),
    env.DB.prepare("UPDATE hosted_quota_usage SET revision = revision + 1 WHERE user_id = ?").bind(
      userId,
    ),
  ]);
}

export async function withQuota<T>(
  env: Env,
  userId: string,
  delta: QuotaDelta,
  fn: () => Promise<T>,
  fileIds: readonly string[] = [],
): Promise<T> {
  if (!(await memberQuotaApplies(env, userId))) return await fn();

  const allowed = await consumeHostedRateLimit(
    env,
    `write:${userId}`,
    HOSTED_WRITE_LIMIT,
    HOSTED_WRITE_WINDOW_MS,
  );
  if (!allowed) throw new QuotaError(429, "too many writes");

  const needed = positive(delta);
  const holdId = await reserve(env, userId, needed, fileIds);
  // Keep live uploads and copies reserved. An interrupted request loses its
  // timer, so the hold can still expire without manual intervention.
  // Renew only unexpired holds and bump revision atomically so concurrent
  // reservations cannot snapshot this hold as expired and still commit.
  const renewal = setInterval(() => {
    const ts = now();
    void env.DB.batch([
      env.DB.prepare(
        "UPDATE hosted_quota_holds SET expires_at = ? WHERE id = ? AND user_id = ? AND expires_at > ?",
      ).bind(ts + HOLD_TTL_MS, holdId, userId, ts),
      env.DB.prepare(
        `UPDATE hosted_quota_usage SET revision = revision + 1
         WHERE user_id = ? AND EXISTS (
           SELECT 1 FROM hosted_quota_holds WHERE id = ? AND user_id = ? AND expires_at > ?
         )`,
      ).bind(userId, holdId, userId, ts),
    ]).catch(() => {
      // Retry at the next interval before the lease expires.
    });
  }, HOLD_TTL_MS / 3);
  try {
    return await fn();
  } finally {
    clearInterval(renewal);
    // An expired hold is ignored on the next reservation. Cleanup failure
    // must not turn a committed write into a retry or mask the original error.
    await releaseHold(env, userId, holdId).catch(() => {});
  }
}
