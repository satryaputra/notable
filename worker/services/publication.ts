// Hosted Note publication and direct grant transitions.
//
// Public listing and an active direct token are never simultaneous.
// Transitions commit in one D1 batch so a failed or cancelled change
// leaves the previous access in place.

import * as filesRepo from "../db/repos/files";
import * as sharesRepo from "../db/repos/shares";
import { resolveDeploymentConfig } from "../deployment";
import { hostedUsernameForUser } from "../hosted-onboarding";
import { nextAvailableSlug, slugFromTitle, validateHostedSlug } from "../hosted-slug";
import { newId, newToken } from "../lib/crypto";
import { now } from "../lib/util";
import type { Env, FileRow, ShareRow, ShareTargetType } from "../types";
import { createShareRow } from "./share-create";

export interface PublicationPublic {
  slug: string;
  allowDownload: boolean;
  canonicalPath: string;
  source: "direct" | "inherited";
}

export interface PublicationRow {
  id: string;
  owner: string;
  target_type: ShareTargetType;
  target_id: string;
  slug: string;
  allow_download: number | boolean;
  source: "direct" | "inherited";
}

export class PublicationError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function hostedMode(env: Env): boolean {
  const deployment = resolveDeploymentConfig(env);
  return deployment.ok && deployment.config.mode === "hosted";
}

function allowDownloadFlag(value: number | boolean): boolean {
  return value === true || value === 1;
}

export async function findPublication(
  env: Env,
  owner: string,
  targetType: ShareTargetType,
  targetId: string,
): Promise<PublicationRow | null> {
  if (!hostedMode(env)) return null;
  return (
    (await env.DB.prepare(
      `SELECT id, owner, target_type, target_id, slug, allow_download, source
       FROM hosted_publications
       WHERE owner = ? AND target_type = ? AND target_id = ?`,
    )
      .bind(owner, targetType, targetId)
      .first<PublicationRow>()) ?? null
  );
}

export async function publicationPublic(
  env: Env,
  owner: string,
  row: PublicationRow,
): Promise<PublicationPublic | null> {
  const username = await hostedUsernameForUser(env, owner);
  if (!username) return null;
  return {
    slug: row.slug,
    allowDownload: allowDownloadFlag(row.allow_download),
    canonicalPath: `/${username}/${row.slug}`,
    source: row.source,
  };
}

async function takenSlugs(
  env: Env,
  owner: string,
  targetType: ShareTargetType,
  targetId: string,
): Promise<Set<string>> {
  const live = await env.DB.prepare(`SELECT slug FROM hosted_publications WHERE owner = ?`)
    .bind(owner)
    .all<{ slug: string }>();
  const retired = await env.DB.prepare(
    `SELECT slug, target_type, target_id FROM hosted_retired_slugs WHERE owner = ?`,
  )
    .bind(owner)
    .all<{ slug: string; target_type: string; target_id: string }>();
  const taken = new Set((live.results ?? []).map((row) => row.slug));
  for (const row of retired.results ?? []) {
    if (row.target_type === targetType && row.target_id === targetId) continue;
    taken.add(row.slug);
  }
  return taken;
}

async function reclaimRetiredSlug(
  env: Env,
  owner: string,
  targetType: ShareTargetType,
  targetId: string,
  slug: string,
): Promise<void> {
  await env.DB.prepare(
    `DELETE FROM hosted_retired_slugs
     WHERE owner = ? AND slug = ? AND target_type = ? AND target_id = ?`,
  )
    .bind(owner, slug, targetType, targetId)
    .run();
}

async function allocateSlug(
  env: Env,
  owner: string,
  targetType: ShareTargetType,
  targetId: string,
  requested: string | null,
  title: string,
): Promise<string> {
  const taken = await takenSlugs(env, owner, targetType, targetId);
  if (requested) {
    const parsed = validateHostedSlug(requested);
    if (!parsed.ok) throw new PublicationError(400, parsed.message);
    if (taken.has(parsed.slug)) throw new PublicationError(409, "That slug is already in use.");
    return parsed.slug;
  }
  const ownRetired = await env.DB.prepare(
    `SELECT slug FROM hosted_retired_slugs
     WHERE owner = ? AND target_type = ? AND target_id = ?
     ORDER BY retired_at DESC`,
  )
    .bind(owner, targetType, targetId)
    .first<{ slug: string }>();
  if (ownRetired?.slug && !taken.has(ownRetired.slug)) return ownRetired.slug;
  return nextAvailableSlug(slugFromTitle(title), taken);
}

async function requireLiveNote(env: Env, owner: string, fileId: string): Promise<FileRow> {
  const file = await filesRepo.findById(env, owner, fileId);
  if (!file) throw new PublicationError(404, "file not found");
  if (file.kind !== "notes") throw new PublicationError(400, "only Notes can be published");
  return file;
}

function insertPublicationStmt(
  env: Env,
  opts: {
    id: string;
    owner: string;
    targetId: string;
    slug: string;
    allowDownload: boolean;
    ts: number;
  },
) {
  return env.DB.prepare(
    `INSERT INTO hosted_publications (
       id, owner, target_type, target_id, slug, allow_download, source,
       public_pin, public_position, created_at, updated_at
     ) VALUES (?, ?, 'file', ?, ?, ?, 'direct', NULL, NULL, ?, ?)`,
  ).bind(
    opts.id,
    opts.owner,
    opts.targetId,
    opts.slug,
    opts.allowDownload ? 1 : 0,
    opts.ts,
    opts.ts,
  );
}

function revokeSharesStmt(env: Env, owner: string, targetId: string, ts: number) {
  return env.DB.prepare(
    `UPDATE shares SET revoked_at = ?
     WHERE owner = ? AND target_type = 'file' AND target_id = ? AND revoked_at IS NULL`,
  ).bind(ts, owner, targetId);
}

function deletePublicationStmt(env: Env, owner: string, targetId: string) {
  return env.DB.prepare(
    `DELETE FROM hosted_publications WHERE owner = ? AND target_type = 'file' AND target_id = ?`,
  ).bind(owner, targetId);
}

function retireSlugStmt(env: Env, owner: string, slug: string, targetId: string, ts: number) {
  return env.DB.prepare(
    `INSERT INTO hosted_retired_slugs (owner, slug, target_type, target_id, retired_at)
     VALUES (?, ?, 'file', ?, ?)
     ON CONFLICT(owner, slug) DO UPDATE SET
       target_type = excluded.target_type,
       target_id = excluded.target_id,
       retired_at = excluded.retired_at`,
  ).bind(owner, slug, targetId, ts);
}

export async function publishNote(
  env: Env,
  owner: string,
  fileId: string,
  body: { allowDownload?: boolean; confirm?: boolean; slug?: string },
): Promise<PublicationPublic> {
  if (!hostedMode(env)) throw new PublicationError(404, "not found");
  const file = await requireLiveNote(env, owner, fileId);
  const existing = await findPublication(env, owner, "file", fileId);
  if (existing) {
    if (typeof body.allowDownload === "boolean") {
      await env.DB.prepare(
        `UPDATE hosted_publications SET allow_download = ?, updated_at = ?
         WHERE owner = ? AND target_type = 'file' AND target_id = ?`,
      )
        .bind(body.allowDownload ? 1 : 0, now(), owner, fileId)
        .run();
      existing.allow_download = body.allowDownload;
    }
    const pub = await publicationPublic(env, owner, existing);
    if (!pub) throw new PublicationError(403, "username required");
    return pub;
  }

  const active = await sharesRepo.findActiveDirect(env, owner, "file", fileId);
  if (active && body.confirm !== true) {
    throw new PublicationError(409, "Confirm withdrawal of previous direct links.");
  }

  const requested = typeof body.slug === "string" ? body.slug : null;
  const allowDownload = body.allowDownload !== false;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const slug = await allocateSlug(env, owner, "file", fileId, requested, file.name);
    await reclaimRetiredSlug(env, owner, "file", fileId, slug);
    const ts = now();
    const statements = [
      insertPublicationStmt(env, {
        id: newId(),
        owner,
        targetId: fileId,
        slug,
        allowDownload,
        ts,
      }),
    ];
    if (active) statements.push(revokeSharesStmt(env, owner, fileId, ts));
    try {
      await env.DB.batch(statements);
    } catch {
      const raced = await findPublication(env, owner, "file", fileId);
      if (raced) {
        const pub = await publicationPublic(env, owner, raced);
        if (pub) return pub;
      }
      if (requested) throw new PublicationError(409, "That slug is already in use.");
      continue;
    }
    const created = await findPublication(env, owner, "file", fileId);
    if (!created) throw new PublicationError(409, "Could not publish this Note.");
    const pub = await publicationPublic(env, owner, created);
    if (!pub) throw new PublicationError(403, "username required");
    return pub;
  }
  throw new PublicationError(409, "Could not publish this Note.");
}

export async function updatePublication(
  env: Env,
  owner: string,
  fileId: string,
  body: { slug?: string; allowDownload?: boolean; confirm?: boolean },
): Promise<PublicationPublic> {
  if (!hostedMode(env)) throw new PublicationError(404, "not found");
  await requireLiveNote(env, owner, fileId);
  const existing = await findPublication(env, owner, "file", fileId);
  if (!existing) throw new PublicationError(404, "publication not found");

  if (typeof body.allowDownload === "boolean") {
    await env.DB.prepare(
      `UPDATE hosted_publications SET allow_download = ?, updated_at = ?
       WHERE owner = ? AND target_type = 'file' AND target_id = ?`,
    )
      .bind(body.allowDownload ? 1 : 0, now(), owner, fileId)
      .run();
  }

  if (typeof body.slug === "string") {
    if (body.confirm !== true) {
      throw new PublicationError(409, "Confirm that the previous public URL will stop working.");
    }
    const parsed = validateHostedSlug(body.slug);
    if (!parsed.ok) throw new PublicationError(400, parsed.message);
    if (parsed.slug !== existing.slug) {
      const taken = await takenSlugs(env, owner, "file", fileId);
      taken.delete(existing.slug);
      if (taken.has(parsed.slug)) throw new PublicationError(409, "That slug is already in use.");
      await reclaimRetiredSlug(env, owner, "file", fileId, parsed.slug);
      const ts = now();
      try {
        await env.DB.batch([
          retireSlugStmt(env, owner, existing.slug, fileId, ts),
          env.DB.prepare(
            `UPDATE hosted_publications SET slug = ?, updated_at = ?
             WHERE owner = ? AND target_type = 'file' AND target_id = ?`,
          ).bind(parsed.slug, ts, owner, fileId),
        ]);
      } catch {
        throw new PublicationError(409, "That slug is already in use.");
      }
    }
  }

  const updated = await findPublication(env, owner, "file", fileId);
  if (!updated) throw new PublicationError(404, "publication not found");
  const pub = await publicationPublic(env, owner, updated);
  if (!pub) throw new PublicationError(403, "username required");
  return pub;
}

export async function withdrawPublication(env: Env, owner: string, fileId: string): Promise<void> {
  const existing = await findPublication(env, owner, "file", fileId);
  if (!existing) return;
  const ts = now();
  await env.DB.batch([
    retireSlugStmt(env, owner, existing.slug, fileId, ts),
    deletePublicationStmt(env, owner, fileId),
  ]);
}

export async function switchPublicToShare(
  env: Env,
  owner: string,
  fileId: string,
  body: { allowDownload?: boolean; expiresAt?: number | null; label?: string | null },
): Promise<ShareRow> {
  if (!hostedMode(env)) throw new PublicationError(404, "not found");
  await requireLiveNote(env, owner, fileId);
  const existing = await findPublication(env, owner, "file", fileId);
  if (!existing) {
    return await createShareRow(env, owner, "file", fileId, body);
  }
  const ts = now();
  const token = newToken();
  const allowDownload = body.allowDownload !== false;
  const expiresAt =
    body.expiresAt !== undefined && body.expiresAt !== null && Number.isFinite(body.expiresAt)
      ? Number(body.expiresAt)
      : null;
  const label = typeof body.label === "string" ? body.label.trim().slice(0, 200) : "";
  await env.DB.batch([
    retireSlugStmt(env, owner, existing.slug, fileId, ts),
    deletePublicationStmt(env, owner, fileId),
    revokeSharesStmt(env, owner, fileId, ts),
    env.DB.prepare(
      `INSERT INTO shares (
         token, owner, target_type, target_id, permission, allow_download,
         label, created_at, expires_at, revoked_at, last_accessed_at
       ) VALUES (?, ?, 'file', ?, 'read', ?, ?, ?, ?, NULL, NULL)`,
    ).bind(token, owner, fileId, allowDownload ? 1 : 0, label || null, ts, expiresAt),
  ]);
  const created = await sharesRepo.findByTokenForOwner(env, owner, token);
  if (!created) throw new PublicationError(409, "Could not switch this Note to Share.");
  return created;
}

export async function makeNotePrivate(env: Env, owner: string, fileId: string): Promise<void> {
  const existing = hostedMode(env) ? await findPublication(env, owner, "file", fileId) : null;
  const ts = now();
  const statements = [revokeSharesStmt(env, owner, fileId, ts)];
  if (existing) {
    statements.push(retireSlugStmt(env, owner, existing.slug, fileId, ts));
    statements.push(deletePublicationStmt(env, owner, fileId));
  }
  await env.DB.batch(statements);
}

export async function listOwnerPublications(env: Env, owner: string) {
  if (!hostedMode(env)) return [];
  const username = await hostedUsernameForUser(env, owner);
  const rows = await env.DB.prepare(
    `SELECT p.slug, p.allow_download, p.target_id, f.name, f.kind, f.updated_at
     FROM hosted_publications p
     JOIN files f ON f.id = p.target_id AND f.owner = p.owner
     WHERE p.owner = ? AND p.target_type = 'file' AND p.source = 'direct'
       AND f.deleted_at IS NULL
     ORDER BY f.updated_at DESC`,
  )
    .bind(owner)
    .all<{
      slug: string;
      allow_download: number;
      target_id: string;
      name: string;
      kind: string;
      updated_at: number;
    }>();
  return (rows.results ?? []).map((row) => ({
    id: row.target_id,
    name: row.name,
    kind: row.kind,
    slug: row.slug,
    allowDownload: row.allow_download === 1,
    updatedAt: row.updated_at,
    canonicalPath: username ? `/${username}/${row.slug}` : null,
  }));
}
