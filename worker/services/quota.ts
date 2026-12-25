// Hosted member quota enforcement.
//
// Self-hosted installs and the hosted Owner keep the existing safety
// caps only. Regular hosted members are also bound by the configured
// MAX_* limits. Trash still counts until purge. Writes reserve capacity
// first so concurrent requests cannot overshoot, and a refused write
// must not mutate existing objects.

import * as filesRepo from "../db/repos/files";
import * as identitiesRepo from "../db/repos/hosted-identities";
import { type DeploymentLimits, resolveDeploymentConfig } from "../deployment";
import { resolveOwnerUserId } from "../hosted-identity";
import { newId } from "../lib/crypto";
import { errorResponse } from "../lib/responses";
import { now } from "../lib/util";
import type { Env } from "../types";

export const MB = 1024 * 1024;
/** Matches `MAX_FILE_BYTES` in `file-blob.ts`. */
export const SAFETY_DOCUMENT_BYTES = 25 * MB;
/** Matches `MAX_UPLOAD_BYTES` in `file-blob.ts`. */
export const SAFETY_UPLOAD_BYTES = 100 * MB;

const HOLD_TTL_MS = 2 * 60 * 1000;
const MAX_CONCURRENT_WRITES = 2;
const MEASURE_NOTE_CONCURRENCY = 4;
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
  if (isImageMime(mime)) {
    await assertMemberAttachmentSize(env, userId, nextBytes, SAFETY_UPLOAD_BYTES);
    return;
  }
  await assertMemberDocumentSize(env, userId, nextBytes, 0, SAFETY_UPLOAD_BYTES);
}

async function mapLimit<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++];
      await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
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

export async function measureUsage(env: Env, userId: string): Promise<MeasuredUsage> {
  const files = await env.DB.prepare(
    `SELECT COALESCE(SUM(size_bytes), 0) AS storage_bytes, COUNT(*) AS file_count
     FROM files WHERE owner = ?`,
  )
    .bind(userId)
    .first<{ storage_bytes: number; file_count: number }>();
  const folders = await env.DB.prepare(
    `SELECT COUNT(*) AS folder_count FROM folders WHERE owner = ?`,
  )
    .bind(userId)
    .first<{ folder_count: number }>();

  const owned = await filesRepo.listAllIdsIncludingTrashed(env, userId);
  const notes = owned.filter((file) => file.kind === "notes");
  let attachmentBytes = 0;
  await mapLimit(notes, MEASURE_NOTE_CONCURRENCY, async (note) => {
    attachmentBytes += await noteAttachmentBytes(env, note.id);
  });

  return {
    storageBytes: Number(files?.storage_bytes ?? 0) + attachmentBytes,
    fileCount: Number(files?.file_count ?? 0),
    folderCount: Number(folders?.folder_count ?? 0),
  };
}

async function quotaTablesReady(env: Env): Promise<boolean> {
  try {
    await env.DB.prepare(`SELECT user_id FROM hosted_quota_usage LIMIT 1`).first();
    return true;
  } catch {
    return false;
  }
}

async function ensureUsageRow(env: Env, userId: string, ts: number): Promise<void> {
  await env.DB.prepare(
    `INSERT OR IGNORE INTO hosted_quota_usage (
       user_id, storage_bytes, reserved_bytes, file_count, reserved_files,
       folder_count, reserved_folders, updated_at
     ) VALUES (?, 0, 0, 0, 0, 0, 0, ?)`,
  )
    .bind(userId, ts)
    .run();
}

async function syncReservedFromHolds(env: Env, userId: string): Promise<void> {
  await env.DB.prepare(
    `UPDATE hosted_quota_usage
     SET reserved_bytes = COALESCE((SELECT SUM(bytes) FROM hosted_quota_holds WHERE user_id = ?), 0),
         reserved_files = COALESCE((SELECT SUM(files) FROM hosted_quota_holds WHERE user_id = ?), 0),
         reserved_folders = COALESCE((SELECT SUM(folders) FROM hosted_quota_holds WHERE user_id = ?), 0)
     WHERE user_id = ?`,
  )
    .bind(userId, userId, userId, userId)
    .run();
}

async function reclaimExpiredHolds(env: Env, userId: string, ts: number): Promise<void> {
  await env.DB.prepare(`DELETE FROM hosted_quota_holds WHERE user_id = ? AND expires_at <= ?`)
    .bind(userId, ts)
    .run();
  await syncReservedFromHolds(env, userId);
}

function positive(delta: QuotaDelta): Required<QuotaDelta> {
  return {
    bytes: Math.max(0, delta.bytes ?? 0),
    files: Math.max(0, delta.files ?? 0),
    folders: Math.max(0, delta.folders ?? 0),
  };
}

async function holdTotals(
  env: Env,
  userId: string,
): Promise<{ bytes: number; files: number; folders: number; count: number }> {
  const row = await env.DB.prepare(
    `SELECT COALESCE(SUM(bytes), 0) AS bytes,
            COALESCE(SUM(files), 0) AS files,
            COALESCE(SUM(folders), 0) AS folders,
            COUNT(*) AS count
     FROM hosted_quota_holds WHERE user_id = ?`,
  )
    .bind(userId)
    .first<{ bytes: number; files: number; folders: number; count: number }>();
  return {
    bytes: Number(row?.bytes ?? 0),
    files: Number(row?.files ?? 0),
    folders: Number(row?.folders ?? 0),
    count: Number(row?.count ?? 0),
  };
}

async function tryReserve(
  env: Env,
  userId: string,
  delta: Required<QuotaDelta>,
  limits: DeploymentLimits,
): Promise<string | null> {
  const ts = now();
  await ensureUsageRow(env, userId, ts);
  await reclaimExpiredHolds(env, userId, ts);

  const current = await env.DB.prepare(
    `SELECT updated_at FROM hosted_quota_usage WHERE user_id = ?`,
  )
    .bind(userId)
    .first<{ updated_at: number }>();
  const previousUpdatedAt = Number(current?.updated_at ?? ts);

  const measured = await measureUsage(env, userId);
  const holds = await holdTotals(env, userId);
  const maxBytes = mbToBytes(limits.maxStorageMb);
  const fits =
    measured.storageBytes + holds.bytes + delta.bytes <= maxBytes &&
    measured.fileCount + holds.files + delta.files <= limits.maxFiles &&
    measured.folderCount + holds.folders + delta.folders <= limits.maxFolders &&
    holds.count < MAX_CONCURRENT_WRITES;

  if (!fits) return null;

  const holdId = newId();
  await env.DB.prepare(
    `INSERT INTO hosted_quota_holds (id, user_id, bytes, files, folders, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(holdId, userId, delta.bytes, delta.files, delta.folders, ts, ts + HOLD_TTL_MS)
    .run();

  const reserved = await holdTotals(env, userId);
  const claimed = await env.DB.prepare(
    `UPDATE hosted_quota_usage
     SET storage_bytes = ?,
         file_count = ?,
         folder_count = ?,
         reserved_bytes = ?,
         reserved_files = ?,
         reserved_folders = ?,
         updated_at = ?
     WHERE user_id = ? AND updated_at = ?`,
  )
    .bind(
      measured.storageBytes,
      measured.fileCount,
      measured.folderCount,
      reserved.bytes,
      reserved.files,
      reserved.folders,
      ts === previousUpdatedAt ? ts + 1 : ts,
      userId,
      previousUpdatedAt,
    )
    .run();

  if (!claimed.meta.changes) {
    await env.DB.prepare(`DELETE FROM hosted_quota_holds WHERE id = ?`).bind(holdId).run();
    await syncReservedFromHolds(env, userId);
    return null;
  }
  return holdId;
}

async function reserve(env: Env, userId: string, delta: Required<QuotaDelta>): Promise<string> {
  if (!(await quotaTablesReady(env))) {
    throw new QuotaError(503, "hosted quota store is unavailable");
  }
  const limits = await requireLimits(env);

  for (let attempt = 0; attempt < RESERVE_ATTEMPTS; attempt++) {
    const holdId = await tryReserve(env, userId, delta, limits);
    if (holdId) return holdId;
    if (attempt < RESERVE_ATTEMPTS - 1) {
      await new Promise((resolve) => setTimeout(resolve, 15 * (attempt + 1)));
    }
  }

  const measured = await measureUsage(env, userId);
  const holds = await holdTotals(env, userId);
  if (holds.count >= MAX_CONCURRENT_WRITES) {
    throw new QuotaError(429, "too many concurrent writes");
  }
  if (measured.fileCount + holds.files + delta.files > limits.maxFiles) {
    throw new QuotaError(413, `file quota exceeded (max ${limits.maxFiles})`);
  }
  if (measured.folderCount + holds.folders + delta.folders > limits.maxFolders) {
    throw new QuotaError(413, `folder quota exceeded (max ${limits.maxFolders})`);
  }
  throw new QuotaError(413, `storage quota exceeded (max ${limits.maxStorageMb} MB)`);
}

async function releaseHold(env: Env, userId: string, holdId: string): Promise<void> {
  await env.DB.prepare(`DELETE FROM hosted_quota_holds WHERE id = ? AND user_id = ?`)
    .bind(holdId, userId)
    .run();
  const measured = await measureUsage(env, userId);
  const holds = await holdTotals(env, userId);
  await env.DB.prepare(
    `UPDATE hosted_quota_usage
     SET storage_bytes = ?,
         file_count = ?,
         folder_count = ?,
         reserved_bytes = ?,
         reserved_files = ?,
         reserved_folders = ?,
         updated_at = ?
     WHERE user_id = ?`,
  )
    .bind(
      measured.storageBytes,
      measured.fileCount,
      measured.folderCount,
      holds.bytes,
      holds.files,
      holds.folders,
      now(),
      userId,
    )
    .run();
}

export async function withQuota<T>(
  env: Env,
  userId: string,
  delta: QuotaDelta,
  fn: () => Promise<T>,
): Promise<T> {
  if (!(await memberQuotaApplies(env, userId))) return await fn();

  const needed = positive(delta);
  const holdId = await reserve(env, userId, needed);
  try {
    const result = await fn();
    await releaseHold(env, userId, holdId);
    return result;
  } catch (error) {
    await releaseHold(env, userId, holdId).catch(() => {});
    throw error;
  }
}
