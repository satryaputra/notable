import { getDb, t } from "./db/client";
import * as identitiesRepo from "./db/repos/hosted-identities";
import { resolveDeploymentConfig } from "./deployment";
import { committedBlobPrefix, r2FileKey, r2ThumbKey, thumbRecoveryPrefix } from "./lib/responses";
import { now } from "./lib/util";
import { r2NoteAttachmentPrefix } from "./services/note-attachments";
import { r2StaticSitePrefix } from "./services/static-site";
import type { Env } from "./types";

const RECOVERY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const R2_DELETE_BATCH = 1000;
const FILE_CLEANUP_BATCH = 16;
const MAX_CLEANUP_ATTEMPTS = 4;
const CLEANUP_SELECTION_LIMIT = 64;

interface HostedAccountDeletion {
  user_id: string;
  request_id: string;
  requested_at: number;
  recovery_deadline: number;
  cleanup_started_at: number | null;
  attempts: number;
  objects_cursor: string | null;
  phase: "pending" | "objects_deleted" | "clerk_deleted";
}

export async function hostedAccountIsActive(env: Env, userId: string): Promise<boolean> {
  const deployment = resolveDeploymentConfig(env);
  if (!deployment.ok) return false;
  if (deployment.config.mode !== "hosted") return true;

  const user = await env.DB.prepare(
    `SELECT u.disabled, d.cleanup_started_at, d.user_id AS deletion_user_id
       FROM users u LEFT JOIN hosted_account_deletions d ON d.user_id = u.id
      WHERE u.id = ?`,
  )
    .bind(userId)
    .first<{
      disabled: number;
      cleanup_started_at: number | null;
      deletion_user_id: string | null;
    }>();
  return (
    user !== null &&
    !user.disabled &&
    user.cleanup_started_at === null &&
    user.deletion_user_id === null
  );
}

export async function hostedAccountDeletion(
  env: Env,
  userId: string,
): Promise<HostedAccountDeletion | null> {
  return await env.DB.prepare(
    `SELECT user_id, request_id, requested_at, recovery_deadline, cleanup_started_at, attempts,
            objects_cursor, phase
       FROM hosted_account_deletions WHERE user_id = ?`,
  )
    .bind(userId)
    .first<HostedAccountDeletion>();
}

function assertHostedMode(env: Env): void {
  const deployment = resolveDeploymentConfig(env);
  if (!deployment.ok || deployment.config.mode !== "hosted" || deployment.config.preview) {
    throw new Error("hosted_mode_required");
  }
}

async function assertNotOwner(env: Env, userId: string): Promise<void> {
  const deployment = resolveDeploymentConfig(env);
  if (!deployment.ok || deployment.config.mode !== "hosted" || deployment.config.preview)
    throw new Error("hosted_mode_required");
  const identity = await identitiesRepo.findByUserId(env, userId);
  if (!identity) throw new Error("user_not_found");
  if (!deployment.config.ownerGithubId) throw new Error("owner_identity_unconfigured");
  if (identity.github_id === deployment.config.ownerGithubId) {
    throw new Error("owner_protected");
  }
}

export async function requestHostedAccountDeletion(
  env: Env,
  userId: string,
  requestedAt = now(),
): Promise<{ requestedAt: number; recoveryDeadline: number }> {
  assertHostedMode(env);
  await assertNotOwner(env, userId);

  const existing = await hostedAccountDeletion(env, userId);
  if (existing) {
    if (existing.cleanup_started_at !== null) throw new Error("cleanup_started");
    return {
      requestedAt: existing.requested_at,
      recoveryDeadline: existing.recovery_deadline,
    };
  }
  const recoveryDeadline = requestedAt + RECOVERY_WINDOW_MS;
  await getDb(env)
    .insert(t.hostedAccountDeletions)
    .values({
      user_id: userId,
      request_id: crypto.randomUUID(),
      requested_at: requestedAt,
      recovery_deadline: recoveryDeadline,
      cleanup_started_at: null,
      attempts: 0,
      objects_cursor: null,
      phase: "pending",
    })
    .onConflictDoNothing()
    .run();
  const saved = await hostedAccountDeletion(env, userId);
  if (!saved) throw new Error("could not save account deletion request");
  if (saved.cleanup_started_at !== null) throw new Error("cleanup_started");
  return {
    requestedAt: saved.requested_at,
    recoveryDeadline: saved.recovery_deadline,
  };
}

export async function recoverHostedAccount(
  env: Env,
  userId: string,
  recoveredAt = now(),
): Promise<void> {
  assertHostedMode(env);
  const state = await hostedAccountDeletion(env, userId);
  if (!state) throw new Error("deletion_not_pending");
  if (state.cleanup_started_at !== null) throw new Error("cleanup_started");
  if (recoveredAt > state.recovery_deadline) throw new Error("recovery_expired");
  // Bind the guarded delete to the exact request read above. A recovery that
  // was in flight while the user recovered and re-requested deletion must not
  // remove the newer request, even when both requests share the same clock
  // timestamp and therefore the same requested_at and recovery_deadline.
  const deleted = await env.DB.prepare(
    `DELETE FROM hosted_account_deletions
      WHERE user_id = ? AND request_id = ? AND requested_at = ? AND recovery_deadline = ?
        AND cleanup_started_at IS NULL AND recovery_deadline >= ?`,
  )
    .bind(userId, state.request_id, state.requested_at, state.recovery_deadline, recoveredAt)
    .run();
  if (Number(deleted.meta.changes) !== 1) {
    const current = await hostedAccountDeletion(env, userId);
    if (!current || current.request_id !== state.request_id) {
      throw new Error("deletion_not_pending");
    }
    if (current.cleanup_started_at !== null) throw new Error("cleanup_started");
    throw new Error("recovery_expired");
  }
}

async function listAllKeys(env: Env, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.R2.list({ prefix, cursor, limit: 1000 });
    keys.push(...page.objects.map((object) => object.key));
    cursor = page.truncated ? page.cursor : undefined;
    if (page.truncated && !cursor)
      throw new Error(`R2 listing did not return a cursor for ${prefix}`);
  } while (cursor);
  return keys;
}

async function deleteAccountObjectsBatch(
  env: Env,
  userId: string,
  cursor: string | null,
): Promise<{ nextCursor: string | null; complete: boolean }> {
  const files = await env.DB.prepare(
    `SELECT id, kind FROM files
      WHERE owner = ? AND (? IS NULL OR id > ?)
      ORDER BY id LIMIT ?`,
  )
    .bind(userId, cursor, cursor, FILE_CLEANUP_BATCH)
    .all<{ id: string; kind: "excalidraw" | "drawio" | "notes" | "static-site" | "file" }>();
  const keys = new Set<string>();
  for (const file of files.results ?? []) {
    keys.add(r2FileKey(file.id));
    keys.add(r2ThumbKey(file.id));
    const prefixes = [
      `write-recover/${file.id}/`,
      thumbRecoveryPrefix(file.id),
      committedBlobPrefix(file.id),
      ...(file.kind === "notes" ? [r2NoteAttachmentPrefix(file.id)] : []),
      ...(file.kind === "static-site" ? [r2StaticSitePrefix(file.id)] : []),
    ];
    for (const prefix of prefixes) {
      for (const key of await listAllKeys(env, prefix)) keys.add(key);
    }
  }
  const allKeys = [...keys];
  for (let start = 0; start < allKeys.length; start += R2_DELETE_BATCH) {
    await env.R2.delete(allKeys.slice(start, start + R2_DELETE_BATCH));
  }
  const lastId = files.results?.at(-1)?.id ?? cursor;
  return {
    nextCursor: lastId,
    complete: (files.results?.length ?? 0) < FILE_CLEANUP_BATCH,
  };
}

async function deleteClerkIdentity(env: Env, clerkUserId: string): Promise<void> {
  // Preview deployments have dedicated per-PR D1/R2 bindings but share the
  // Development Clerk instance. Never issue a Clerk user deletion from a
  // preview Worker, even if cleanup is reached through a future entry point.
  const deployment = resolveDeploymentConfig(env);
  if (!deployment.ok || deployment.config.mode !== "hosted" || deployment.config.preview) {
    throw new Error("hosted_mode_required");
  }
  const secret = env.CLERK_SECRET_KEY?.trim();
  if (!secret) throw new Error("Clerk credentials are not configured");
  const base = (env.CLERK_API_URL?.trim() || "https://api.clerk.com").replace(/\/$/, "");
  const response = await fetch(`${base}/v1/users/${encodeURIComponent(clerkUserId)}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${secret}` },
  });
  if (!response.ok && response.status !== 404) {
    throw new Error(`Clerk identity cleanup failed with status ${response.status}`);
  }
}

/**
 * Final atomic D1 purge. Every statement requires the exact claimed deletion
 * marker to still exist, and the marker itself is deleted inside the same
 * batch: a failed batch rolls back completely, keeping the account blocked
 * and retryable instead of exposing an unclaimed user row.
 */
async function deleteAccountRows(
  env: Env,
  candidate: HostedAccountDeletion,
  retiredAt: number,
): Promise<boolean> {
  const guard = `EXISTS (SELECT 1 FROM hosted_account_deletions
                   WHERE user_id = ? AND request_id = ? AND requested_at = ? AND recovery_deadline = ?
                     AND cleanup_started_at IS NOT NULL AND phase = 'clerk_deleted')`;
  const guardArgs = [
    candidate.user_id,
    candidate.request_id,
    candidate.requested_at,
    candidate.recovery_deadline,
  ];
  const guarded = (sql: string, ...args: Array<string | number | null>) =>
    env.DB.prepare(sql).bind(...args, ...guardArgs);
  const userId = candidate.user_id;

  const statements = [
    guarded(
      `UPDATE hosted_usernames SET user_id = NULL, retired_at = ?
        WHERE user_id = ? AND ${guard}`,
      retiredAt,
      userId,
    ),
    guarded(`DELETE FROM hosted_login_sessions WHERE user_id = ? AND ${guard}`, userId),
    guarded(`DELETE FROM hosted_quota_holds WHERE user_id = ? AND ${guard}`, userId),
    guarded(`DELETE FROM hosted_quota_usage WHERE user_id = ? AND ${guard}`, userId),
    guarded(`DELETE FROM hosted_publications WHERE owner = ? AND ${guard}`, userId),
    guarded(`DELETE FROM hosted_retired_slugs WHERE owner = ? AND ${guard}`, userId),
    guarded(`DELETE FROM shares WHERE owner = ? AND ${guard}`, userId),
    guarded(`DELETE FROM taggings WHERE owner = ? AND ${guard}`, userId),
    guarded(`DELETE FROM tags WHERE owner = ? AND ${guard}`, userId),
    guarded(
      `DELETE FROM file_storage_bytes
        WHERE file_id IN (SELECT id FROM files WHERE owner = ?) AND ${guard}`,
      userId,
    ),
    guarded(`DELETE FROM files WHERE owner = ? AND ${guard}`, userId),
    guarded(`DELETE FROM folders WHERE owner = ? AND ${guard}`, userId),
    guarded(
      `UPDATE invites SET used_by_user_id = NULL WHERE used_by_user_id = ? AND ${guard}`,
      userId,
    ),
    guarded(`DELETE FROM invites WHERE created_by = ? AND ${guard}`, userId),
    guarded(`DELETE FROM hosted_reserved_names WHERE user_id = ? AND ${guard}`, userId),
    guarded(`DELETE FROM hosted_identities WHERE user_id = ? AND ${guard}`, userId),
    guarded(
      `UPDATE hosted_quota_reconcile_cursor
          SET last_owner = NULL, last_file_id = NULL
        WHERE last_owner = ? AND ${guard}`,
      userId,
    ),
    guarded(`DELETE FROM users WHERE id = ? AND ${guard}`, userId),
    env.DB.prepare(
      `DELETE FROM hosted_account_deletions
        WHERE user_id = ? AND request_id = ? AND requested_at = ? AND recovery_deadline = ?
          AND cleanup_started_at IS NOT NULL AND phase = 'clerk_deleted'`,
    ).bind(...guardArgs),
  ];
  // The `users` delete proves the exact guarded request was purged; the
  // deletion marker is removed either explicitly above or via FK cascade.
  const usersDeletedIndex = statements.length - 2;
  const results = await env.DB.batch(statements);
  return Number(results[usersDeletedIndex]?.meta.changes) === 1;
}

async function loadClaimedDeletion(
  env: Env,
  candidate: HostedAccountDeletion,
): Promise<HostedAccountDeletion | null> {
  const state = await hostedAccountDeletion(env, candidate.user_id);
  if (
    !state ||
    state.request_id !== candidate.request_id ||
    state.requested_at !== candidate.requested_at ||
    state.recovery_deadline !== candidate.recovery_deadline ||
    state.cleanup_started_at === null
  ) {
    return null;
  }
  return state;
}

/**
 * Claim the exact expired deletion request seen by the scheduled run. Matching
 * `request_id`, `requested_at` and `recovery_deadline` prevents a stale
 * candidate from purging a newer deletion request created after a recovery,
 * and requiring one changed row guarantees cleanup only runs on a genuinely
 * claimed row. Each claim increments `attempts` so the fair queue deprioritizes
 * accounts that keep failing and gives later accounts a turn.
 */
async function claimExpiredDeletion(
  env: Env,
  candidate: HostedAccountDeletion,
  cleanupAt: number,
): Promise<HostedAccountDeletion | null> {
  if (candidate.recovery_deadline >= cleanupAt) return null;
  if (candidate.cleanup_started_at === null) {
    const claimed = await env.DB.prepare(
      `UPDATE hosted_account_deletions
          SET cleanup_started_at = ?, attempts = attempts + 1
        WHERE user_id = ? AND request_id = ? AND requested_at = ? AND recovery_deadline = ?
          AND cleanup_started_at IS NULL AND recovery_deadline < ?`,
    )
      .bind(
        cleanupAt,
        candidate.user_id,
        candidate.request_id,
        candidate.requested_at,
        candidate.recovery_deadline,
        cleanupAt,
      )
      .run();
    if (Number(claimed.meta.changes) !== 1) return null;
  } else {
    const retried = await env.DB.prepare(
      `UPDATE hosted_account_deletions
          SET attempts = attempts + 1
        WHERE user_id = ? AND request_id = ? AND requested_at = ? AND recovery_deadline = ?
          AND cleanup_started_at IS NOT NULL`,
    )
      .bind(
        candidate.user_id,
        candidate.request_id,
        candidate.requested_at,
        candidate.recovery_deadline,
      )
      .run();
    if (Number(retried.meta.changes) !== 1) return null;
  }
  return await loadClaimedDeletion(env, candidate);
}

export async function runHostedAccountDeletionCleanup(
  env: Env,
  cleanupAt = now(),
): Promise<number> {
  const deployment = resolveDeploymentConfig(env);
  if (!deployment.ok || deployment.config.mode !== "hosted" || deployment.config.preview) return 0;
  // Bounded selection with a fair queue: unclaimed requests go first, then
  // retries rotate by fewest attempts (ORDER BY recovery_deadline, user_id
  // breaks ties) so persistently failing older accounts cannot monopolize
  // every scheduled invocation.
  const candidates = await env.DB.prepare(
    `SELECT user_id, request_id, requested_at, recovery_deadline, cleanup_started_at, attempts,
            objects_cursor, phase
       FROM hosted_account_deletions
      WHERE recovery_deadline < ?
      ORDER BY (cleanup_started_at IS NOT NULL), attempts, recovery_deadline, user_id
      LIMIT ?`,
  )
    .bind(cleanupAt, CLEANUP_SELECTION_LIMIT)
    .all<HostedAccountDeletion>();

  let completed = 0;
  let cleanupAttempts = 0;
  const failures: unknown[] = [];
  for (const candidate of candidates.results ?? []) {
    if (cleanupAttempts >= MAX_CLEANUP_ATTEMPTS) break;
    try {
      let state = await claimExpiredDeletion(env, candidate, cleanupAt);
      if (!state) continue;
      cleanupAttempts += 1;

      if (state.phase === "pending") {
        const progress = await deleteAccountObjectsBatch(
          env,
          candidate.user_id,
          state.objects_cursor,
        );
        if (progress.complete) {
          const updated = await env.DB.prepare(
            `UPDATE hosted_account_deletions
                SET phase = 'objects_deleted', objects_cursor = ?
              WHERE user_id = ? AND request_id = ? AND requested_at = ? AND recovery_deadline = ?
                AND cleanup_started_at IS NOT NULL AND phase = 'pending'`,
          )
            .bind(
              progress.nextCursor,
              candidate.user_id,
              candidate.request_id,
              candidate.requested_at,
              candidate.recovery_deadline,
            )
            .run();
          if (Number(updated.meta.changes) !== 1) continue;
          state = await loadClaimedDeletion(env, candidate);
          if (!state) continue;
        } else {
          const updated = await env.DB.prepare(
            `UPDATE hosted_account_deletions
                SET objects_cursor = ?
              WHERE user_id = ? AND request_id = ? AND requested_at = ? AND recovery_deadline = ?
                AND cleanup_started_at IS NOT NULL AND phase = 'pending'`,
          )
            .bind(
              progress.nextCursor,
              candidate.user_id,
              candidate.request_id,
              candidate.requested_at,
              candidate.recovery_deadline,
            )
            .run();
          if (Number(updated.meta.changes) !== 1) continue;
          // At most one bounded file batch per scheduled invocation stays
          // within the Worker subrequest budget; later runs resume from
          // the saved cursor.
          break;
        }
      }
      if (state.phase === "objects_deleted") {
        const identity = await identitiesRepo.findByUserId(env, candidate.user_id);
        if (identity) await deleteClerkIdentity(env, identity.clerk_user_id);
        const updated = await env.DB.prepare(
          `UPDATE hosted_account_deletions
              SET phase = 'clerk_deleted'
            WHERE user_id = ? AND request_id = ? AND requested_at = ? AND recovery_deadline = ?
              AND cleanup_started_at IS NOT NULL AND phase = 'objects_deleted'`,
        )
          .bind(
            candidate.user_id,
            candidate.request_id,
            candidate.requested_at,
            candidate.recovery_deadline,
          )
          .run();
        if (Number(updated.meta.changes) !== 1) continue;
        state = await loadClaimedDeletion(env, candidate);
        if (!state) continue;
      }
      if (state.phase === "clerk_deleted") {
        if (!(await deleteAccountRows(env, candidate, cleanupAt))) continue;
        completed += 1;
        // One bounded batch (including a completed user) per invocation.
        break;
      }
    } catch (error) {
      // Record the failure but let unrelated accounts continue in this run;
      // the failed row stays claimed for an idempotent later retry.
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new Error(
      failures
        .map((failure) => (failure instanceof Error ? failure.message : String(failure)))
        .join("; "),
    );
  }
  return completed;
}
