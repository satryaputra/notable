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

export function largestImageBytes(assets: readonly { contentType: string; bytes: Uint8Array }[]) {
  return assets.reduce(
    (max, asset) => (isImageMime(asset.contentType) ? Math.max(max, asset.bytes.byteLength) : max),
    0,
  );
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
    const bytes = await noteAttachmentBytes(env, note.id);
    attachmentBytes += bytes;
  });

  return {
    storageBytes: Number(files?.storage_bytes ?? 0) + attachmentBytes,
    fileCount: Number(files?.file_count ?? 0),
    folderCount: Number(folders?.folder_count ?? 0),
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
async function reserve(env: Env, userId: string, delta: Required<QuotaDelta>): Promise<string> {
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
    if (snapshot.count >= MAX_CONCURRENT_WRITES) {
      throw new QuotaError(429, "too many concurrent writes");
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
): Promise<T> {
  if (!(await memberQuotaApplies(env, userId))) return await fn();

  const needed = positive(delta);
  const holdId = await reserve(env, userId, needed);
  // Keep live uploads and copies reserved. An interrupted request loses its
  // timer, so the hold can still expire without manual intervention.
  const renewal = setInterval(() => {
    void env.DB.prepare("UPDATE hosted_quota_holds SET expires_at = ? WHERE id = ? AND user_id = ?")
      .bind(now() + HOLD_TTL_MS, holdId, userId)
      .run()
      .catch(() => {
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
