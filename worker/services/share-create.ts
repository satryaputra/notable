// Owner-side share creation helper.
//
// Used by `POST /api/files/:id/shares` and `POST /api/folders/:id/shares`.
// Repeated or concurrent creates on a target that already has an active
// direct token reuse that token instead of minting another.

import * as sharesRepo from "../db/repos/shares";
import { resolveDeploymentConfig } from "../deployment";
import { newToken } from "../lib/crypto";
import { generateShareLabel } from "../lib/petname";
import { now } from "../lib/util";
import type { Env, SharePermission, ShareRow, ShareTargetType } from "../types";

function hostedMode(env: Env): boolean {
  const deployment = resolveDeploymentConfig(env);
  return deployment.ok && deployment.config.mode === "hosted";
}

export interface CreateShareBody {
  /** Legacy clients may send this; visitor links are always read-only. */
  permission?: SharePermission;
  allowDownload?: boolean;
  expiresAt?: number | null;
  label?: string | null;
}

export async function createShareRow(
  env: Env,
  owner: string,
  targetType: ShareTargetType,
  targetId: string,
  body: CreateShareBody,
): Promise<ShareRow> {
  const existing = await sharesRepo.findActiveDirect(env, owner, targetType, targetId);
  if (existing) return existing;

  // Read is the only visitor permission. Callers that ask for write are
  // rejected by the owner routes before reaching this helper.
  const allowDownload = body.allowDownload !== false;
  const expiresAt =
    body.expiresAt !== undefined && body.expiresAt !== null && Number.isFinite(body.expiresAt)
      ? Number(body.expiresAt)
      : null;
  // The owner's label takes priority; if they didn't type one (or only
  // whitespace), fall back to a generated petname ("amber-fox-37") so
  // each row has a memorable identity in the dialog and on the /shares
  // page. Cosmetic only — the URL token is independent.
  const trimmedLabel = typeof body.label === "string" ? body.label.trim().slice(0, 200) : "";
  const label = trimmedLabel.length > 0 ? trimmedLabel : generateShareLabel();
  const token = newToken();
  const ts = now();

  // Single-statement insert is atomic on D1: a concurrent Share that
  // lost the race inserts zero rows, then both callers read the winner.
  const publicationGuard = hostedMode(env)
    ? `AND NOT EXISTS (
        SELECT 1 FROM hosted_publications
        WHERE owner = ?
          AND target_type = ?
          AND target_id = ?
      )`
    : "";
  const binds: unknown[] = [
    token,
    owner,
    targetType,
    targetId,
    allowDownload ? 1 : 0,
    label,
    ts,
    expiresAt,
    owner,
    targetType,
    targetId,
    ts,
  ];
  if (hostedMode(env)) binds.push(owner, targetType, targetId);
  await env.DB.prepare(
    `INSERT INTO shares (
        token, owner, target_type, target_id, permission, allow_download,
        label, created_at, expires_at, revoked_at, last_accessed_at
      )
      SELECT ?, ?, ?, ?, 'read', ?, ?, ?, ?, NULL, NULL
      WHERE NOT EXISTS (
        SELECT 1 FROM shares
        WHERE owner = ?
          AND target_type = ?
          AND target_id = ?
          AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > ?)
      )
      ${publicationGuard}`,
  )
    .bind(...binds)
    .run();

  // Prefer the row we just wrote. An already-expired grant is not
  // "active", so looking only at live tokens would miss a successful
  // insert and fail the request.
  const created = await sharesRepo.findByTokenForOwner(env, owner, token);
  if (created) return created;
  const winner = await sharesRepo.findActiveDirect(env, owner, targetType, targetId);
  if (!winner) {
    // The insert raced with a revoke, or the row is otherwise missing.
    // Surface a hard failure rather than returning a token that cannot
    // be read back.
    throw new Error("could not create share");
  }
  return winner;
}
