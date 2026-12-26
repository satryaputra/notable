// Multi-write share operations: rotate (revoke + reissue).

import * as sharesRepo from "../db/repos/shares";
import { resolveDeploymentConfig } from "../deployment";
import { newToken } from "../lib/crypto";
import { now } from "../lib/util";
import type { Env, ShareRow } from "../types";

function hostedMode(env: Env): boolean {
  const deployment = resolveDeploymentConfig(env);
  return deployment.ok && deployment.config.mode === "hosted";
}

// Rotate: insert a fresh token only while the current grant is still
// active and, in hosted mode, the target is not publicly listed. The
// previous row is revoked in the same batch so a concurrent publication
// cannot revive a token beside a public listing.
export async function rotateShare(env: Env, owner: string, current: ShareRow): Promise<ShareRow> {
  const ts = now();
  const newTokenStr = newToken();
  const publicationGuard = hostedMode(env)
    ? `AND NOT EXISTS (
           SELECT 1 FROM hosted_publications
           WHERE owner = shares.owner
             AND target_type = shares.target_type
             AND target_id = shares.target_id
         )`
    : "";
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO shares (
         token, owner, target_type, target_id, permission, allow_download,
         label, created_at, expires_at, revoked_at, last_accessed_at
       )
       SELECT ?, owner, target_type, target_id, 'read', allow_download,
              label, ?, expires_at, NULL, NULL
       FROM shares
       WHERE token = ? AND owner = ? AND revoked_at IS NULL
         ${publicationGuard}`,
    ).bind(newTokenStr, ts, current.token, owner),
    env.DB.prepare(
      `UPDATE shares SET revoked_at = ?
       WHERE token = ? AND owner = ? AND revoked_at IS NULL
         AND EXISTS (SELECT 1 FROM shares WHERE token = ? AND owner = ?)`,
    ).bind(ts, current.token, owner, newTokenStr, owner),
  ]);
  const created = await sharesRepo.findByTokenForOwner(env, owner, newTokenStr);
  if (created) return created;
  throw new Error("could not rotate share");
}
