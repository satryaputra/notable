// Hosted file publication and direct grant transitions. Notes, Whiteboards
// and Diagrams share the same atomic slug, Share and withdrawal rules.
//
// Public listing and an active direct token are never simultaneous.
// Transitions commit in one D1 batch so a failed or cancelled change
// leaves the previous access in place. Slug retirement and reclaim run
// in that same batch, and each write re-checks the live row at commit.
// Concurrent Public to Share switches keep the winning token, and a
// slug-only edit preserves the live download setting.

import * as filesRepo from "../db/repos/files";
import * as sharesRepo from "../db/repos/shares";
import { resolveDeploymentConfig } from "../deployment";
import { hostedUsernameForUser } from "../hosted-onboarding";
import { slugFallbackForKind } from "../hosted-public-canvas";
import {
  assertOwnerMayPublishFile,
  PublicationEligibilityError,
} from "../hosted-publication-eligibility";
import { nextAvailableSlug, slugFromTitle, validateHostedSlug } from "../hosted-slug";
import { newId, newToken } from "../lib/crypto";
import { now } from "../lib/util";
import {
  type Env,
  type FileRow,
  isShareActive,
  type ShareRow,
  type ShareTargetType,
} from "../types";
import { loadNotePublicationSource } from "./note-publication-source";
import { abortIfFileParentPublic, fileParentPublicStatement } from "./publication-batch";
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

export interface PublicLayoutItem {
  type: ShareTargetType;
  id: string;
  pinned: boolean;
  position: number;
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

function reclaimOwnRetiredSlugIfFreeStmt(
  env: Env,
  owner: string,
  targetId: string,
  slug: string,
  confirm: boolean,
  ts: number,
) {
  return env.DB.prepare(
    `DELETE FROM hosted_retired_slugs
     WHERE owner = ? AND slug = ? AND target_type = 'file' AND target_id = ?
       AND NOT EXISTS (
         SELECT 1 FROM hosted_publications
         WHERE owner = ? AND target_type = 'file' AND target_id = ?
       )
       AND NOT EXISTS (
         SELECT 1 FROM hosted_publications WHERE owner = ? AND slug = ?
       )
       AND NOT EXISTS (
         SELECT 1 FROM hosted_retired_slugs
         WHERE owner = ? AND slug = ?
           AND NOT (target_type = 'file' AND target_id = ?)
       )
       AND (
         ? = 1 OR NOT EXISTS (
           SELECT 1 FROM shares
           WHERE owner = ? AND target_type = 'file' AND target_id = ?
             AND revoked_at IS NULL
             AND (expires_at IS NULL OR expires_at > ?)
         )
       )`,
  ).bind(
    owner,
    slug,
    targetId,
    owner,
    targetId,
    owner,
    slug,
    owner,
    slug,
    targetId,
    confirm ? 1 : 0,
    owner,
    targetId,
    ts,
  );
}

function reclaimOwnRetiredSlugForRenameStmt(
  env: Env,
  owner: string,
  targetId: string,
  currentSlug: string,
  nextSlug: string,
) {
  return env.DB.prepare(
    `DELETE FROM hosted_retired_slugs
     WHERE owner = ? AND slug = ? AND target_type = 'file' AND target_id = ?
       AND EXISTS (
         SELECT 1 FROM hosted_publications
         WHERE owner = ? AND target_type = 'file' AND target_id = ? AND slug = ?
       )
       AND NOT EXISTS (
         SELECT 1 FROM hosted_publications
         WHERE owner = ? AND slug = ? AND NOT (target_type = 'file' AND target_id = ?)
       )
       AND NOT EXISTS (
         SELECT 1 FROM hosted_retired_slugs
         WHERE owner = ? AND slug = ?
           AND NOT (target_type = 'file' AND target_id = ?)
       )`,
  ).bind(
    owner,
    nextSlug,
    targetId,
    owner,
    targetId,
    currentSlug,
    owner,
    nextSlug,
    targetId,
    owner,
    nextSlug,
    targetId,
  );
}

async function allocateSlug(
  env: Env,
  owner: string,
  targetType: ShareTargetType,
  targetId: string,
  requested: string | null,
  title: string,
  fallback: string,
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
  return nextAvailableSlug(slugFromTitle(title, fallback), taken);
}

async function requirePublishableFile(env: Env, owner: string, fileId: string): Promise<FileRow> {
  const file = await filesRepo.findById(env, owner, fileId);
  if (!file) throw new PublicationError(404, "file not found");
  try {
    await assertOwnerMayPublishFile(env, owner, file.kind);
  } catch (error) {
    if (error instanceof PublicationEligibilityError) {
      throw new PublicationError(error.status, error.message);
    }
    throw error;
  }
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
    confirm: boolean;
    ts: number;
  },
) {
  return env.DB.prepare(
    `INSERT INTO hosted_publications (
       id, owner, target_type, target_id, slug, allow_download, source,
       public_pin, public_position, created_at, updated_at
     )
     SELECT ?, ?, 'file', ?, ?, ?, 'direct', NULL, NULL, ?, ?
     WHERE NOT EXISTS (
       SELECT 1 FROM hosted_publications
       WHERE owner = ? AND target_type = 'file' AND target_id = ?
     )
     AND NOT EXISTS (
       SELECT 1 FROM hosted_publications WHERE owner = ? AND slug = ?
     )
     AND NOT EXISTS (
       SELECT 1 FROM hosted_retired_slugs
       WHERE owner = ? AND slug = ?
         AND NOT (target_type = 'file' AND target_id = ?)
     )
     AND (
       ? = 1 OR NOT EXISTS (
         SELECT 1 FROM shares
         WHERE owner = ? AND target_type = 'file' AND target_id = ?
           AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > ?)
       )
     )`,
  ).bind(
    opts.id,
    opts.owner,
    opts.targetId,
    opts.slug,
    opts.allowDownload ? 1 : 0,
    opts.ts,
    opts.ts,
    opts.owner,
    opts.targetId,
    opts.owner,
    opts.slug,
    opts.owner,
    opts.slug,
    opts.targetId,
    opts.confirm ? 1 : 0,
    opts.owner,
    opts.targetId,
    opts.ts,
  );
}

function revokeSharesIfPublishedStmt(env: Env, owner: string, targetId: string, ts: number) {
  return env.DB.prepare(
    `UPDATE shares SET revoked_at = ?
     WHERE owner = ? AND target_type = 'file' AND target_id = ? AND revoked_at IS NULL
       AND EXISTS (
         SELECT 1 FROM hosted_publications
         WHERE owner = ? AND target_type = 'file' AND target_id = ?
       )`,
  ).bind(ts, owner, targetId, owner, targetId);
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

function retireLiveSlugStmt(env: Env, owner: string, targetId: string, ts: number) {
  return env.DB.prepare(
    `INSERT INTO hosted_retired_slugs (owner, slug, target_type, target_id, retired_at)
     SELECT owner, slug, target_type, target_id, ?
     FROM hosted_publications
     WHERE owner = ? AND target_type = 'file' AND target_id = ?
     ON CONFLICT(owner, slug) DO UPDATE SET
       retired_at = excluded.retired_at
     WHERE hosted_retired_slugs.target_type = excluded.target_type
       AND hosted_retired_slugs.target_id = excluded.target_id`,
  ).bind(ts, owner, targetId);
}

function retireExpectedSlugStmt(
  env: Env,
  owner: string,
  targetId: string,
  slug: string,
  ts: number,
) {
  return env.DB.prepare(
    `INSERT INTO hosted_retired_slugs (owner, slug, target_type, target_id, retired_at)
     SELECT owner, slug, target_type, target_id, ?
     FROM hosted_publications
     WHERE owner = ? AND target_type = 'file' AND target_id = ? AND slug = ?
     ON CONFLICT(owner, slug) DO UPDATE SET
       retired_at = excluded.retired_at
     WHERE hosted_retired_slugs.target_type = excluded.target_type
       AND hosted_retired_slugs.target_id = excluded.target_id`,
  ).bind(ts, owner, targetId, slug);
}

async function publishedPublic(
  env: Env,
  owner: string,
  fileId: string,
): Promise<PublicationPublic> {
  const created = await findPublication(env, owner, "file", fileId);
  if (!created) throw new PublicationError(409, "Could not publish this item.");
  const pub = await publicationPublic(env, owner, created);
  if (!pub) throw new PublicationError(403, "username required");
  return pub;
}

export async function publishFile(
  env: Env,
  owner: string,
  fileId: string,
  body: { allowDownload?: boolean; confirm?: boolean; slug?: string },
): Promise<PublicationPublic> {
  if (!hostedMode(env)) throw new PublicationError(404, "not found");
  const file = await requirePublishableFile(env, owner, fileId);
  const existing = await findPublication(env, owner, "file", fileId);
  if (existing) {
    if (existing.source === "inherited") {
      await env.DB.prepare(
        `UPDATE hosted_publications SET source = 'direct', updated_at = ?
         WHERE owner = ? AND target_type = 'file' AND target_id = ? AND source = 'inherited'`,
      )
        .bind(now(), owner, fileId)
        .run();
      existing.source = "direct";
    }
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

  // Only Notes need a Markdown projection. A legacy BlockNote blob has no
  // public Markdown rendering, so refuse instead of listing an empty article.
  if (file.kind === "notes") {
    const source = await loadNotePublicationSource(env, file);
    if (source.state === "unsupported") {
      throw new PublicationError(
        409,
        "This Note uses an older format. Open and save it once before publishing.",
      );
    }
  }

  const active = await sharesRepo.findActiveDirect(env, owner, "file", fileId);
  if (active && body.confirm !== true) {
    throw new PublicationError(409, "Confirm withdrawal of previous direct links.");
  }

  const requested = typeof body.slug === "string" ? body.slug : null;
  const allowDownload = body.allowDownload !== false;
  const confirm = body.confirm === true;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const slug = await allocateSlug(
      env,
      owner,
      "file",
      fileId,
      requested,
      file.name,
      slugFallbackForKind(file.kind),
    );
    const ts = now();
    const statements = [
      reclaimOwnRetiredSlugIfFreeStmt(env, owner, fileId, slug, confirm, ts),
      insertPublicationStmt(env, {
        id: newId(),
        owner,
        targetId: fileId,
        slug,
        allowDownload,
        confirm,
        ts,
      }),
      revokeSharesIfPublishedStmt(env, owner, fileId, ts),
    ];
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
    if (created) return await publishedPublic(env, owner, fileId);
    const racedShare = await sharesRepo.findActiveDirect(env, owner, "file", fileId);
    if (racedShare && !confirm) {
      throw new PublicationError(409, "Confirm withdrawal of previous direct links.");
    }
    if (requested) throw new PublicationError(409, "That slug is already in use.");
  }
  throw new PublicationError(409, "Could not publish this item.");
}

export const publishNote = publishFile;

export async function updatePublication(
  env: Env,
  owner: string,
  fileId: string,
  body: { slug?: string; allowDownload?: boolean; confirm?: boolean },
): Promise<PublicationPublic> {
  if (!hostedMode(env)) throw new PublicationError(404, "not found");
  await requirePublishableFile(env, owner, fileId);
  const existing = await findPublication(env, owner, "file", fileId);
  if (!existing) throw new PublicationError(404, "publication not found");

  let nextSlug = existing.slug;
  if (typeof body.slug === "string") {
    if (body.confirm !== true) {
      throw new PublicationError(409, "Confirm that the previous public URL will stop working.");
    }
    const parsed = validateHostedSlug(body.slug);
    if (!parsed.ok) throw new PublicationError(400, parsed.message);
    nextSlug = parsed.slug;
  }

  if (nextSlug !== existing.slug) {
    const taken = await takenSlugs(env, owner, "file", fileId);
    taken.delete(existing.slug);
    if (taken.has(nextSlug)) throw new PublicationError(409, "That slug is already in use.");
  }

  const ts = now();
  const nextAllow = typeof body.allowDownload === "boolean" ? body.allowDownload : null;

  if (nextSlug === existing.slug) {
    if (nextAllow !== null) {
      const updated = await env.DB.prepare(
        `UPDATE hosted_publications SET allow_download = ?, updated_at = ?
         WHERE owner = ? AND target_type = 'file' AND target_id = ?`,
      )
        .bind(nextAllow ? 1 : 0, ts, owner, fileId)
        .run();
      if ((updated.meta?.changes ?? 0) === 0) {
        throw new PublicationError(409, "Could not update this publication.");
      }
    }
  } else {
    try {
      const results = await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO hosted_publications (
             id, owner, target_type, target_id, slug, allow_download, source,
             public_pin, public_position, created_at, updated_at
           )
           SELECT NULL, ?, 'file', ?, ?, 1, 'direct', NULL, NULL, ?, ?
           WHERE NOT EXISTS (
             SELECT 1 FROM hosted_publications
             WHERE owner = ? AND target_type = 'file' AND target_id = ? AND slug = ?
           )
           OR EXISTS (
             SELECT 1 FROM hosted_publications
             WHERE owner = ? AND slug = ? AND NOT (target_type = 'file' AND target_id = ?)
           )
           OR EXISTS (
             SELECT 1 FROM hosted_retired_slugs
             WHERE owner = ? AND slug = ?
               AND NOT (target_type = 'file' AND target_id = ?)
           )`,
        ).bind(
          owner,
          fileId,
          existing.slug,
          ts,
          ts,
          owner,
          fileId,
          existing.slug,
          owner,
          nextSlug,
          fileId,
          owner,
          nextSlug,
          fileId,
        ),
        reclaimOwnRetiredSlugForRenameStmt(env, owner, fileId, existing.slug, nextSlug),
        retireExpectedSlugStmt(env, owner, fileId, existing.slug, ts),
        env.DB.prepare(
          `UPDATE hosted_publications
           SET slug = ?, allow_download = COALESCE(?, allow_download), updated_at = ?
           WHERE owner = ? AND target_type = 'file' AND target_id = ? AND slug = ?
             AND NOT EXISTS (
               SELECT 1 FROM hosted_publications
               WHERE owner = ? AND slug = ? AND NOT (target_type = 'file' AND target_id = ?)
             )
             AND NOT EXISTS (
               SELECT 1 FROM hosted_retired_slugs
               WHERE owner = ? AND slug = ?
                 AND NOT (target_type = 'file' AND target_id = ?)
             )`,
        ).bind(
          nextSlug,
          nextAllow === null ? null : nextAllow ? 1 : 0,
          ts,
          owner,
          fileId,
          existing.slug,
          owner,
          nextSlug,
          fileId,
          owner,
          nextSlug,
          fileId,
        ),
      ]);
      const changed = results[3]?.meta?.changes ?? 0;
      if (changed === 0) throw new PublicationError(409, "That slug is already in use.");
    } catch (error) {
      if (error instanceof PublicationError) throw error;
      throw new PublicationError(409, "That slug is already in use.");
    }
  }

  const updated = await findPublication(env, owner, "file", fileId);
  if (!updated) throw new PublicationError(404, "publication not found");
  const pub = await publicationPublic(env, owner, updated);
  if (!pub) throw new PublicationError(403, "username required");
  return pub;
}

export async function withdrawPublication(env: Env, owner: string, fileId: string): Promise<void> {
  if (!hostedMode(env)) return;
  const existing = await findPublication(env, owner, "file", fileId);
  if (existing?.source === "inherited") {
    throw new PublicationError(
      409,
      "This item is still available through a parent folder. Move it out to withdraw it.",
    );
  }
  const ts = now();
  await env.DB.batch([
    retireLiveSlugStmt(env, owner, fileId, ts),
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
  await requirePublishableFile(env, owner, fileId);

  const blocked =
    "This item is still available through a parent folder. Move it out of that folder to share it.";
  const parentPublic = async () => {
    const row = await fileParentPublicStatement(env, owner, fileId).first<{ blocked: number }>();
    return row?.blocked === 1;
  };

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const existing = await findPublication(env, owner, "file", fileId);
    if (!existing) {
      try {
        return await createShareRow(env, owner, "file", fileId, body);
      } catch {
        continue;
      }
    }
    // A directly published file under a published folder is still Public
    // through that ancestor. Switching it to Share must not retire its
    // direct listing while the parent continues to grant access.
    if (await parentPublic()) throw new PublicationError(409, blocked);

    const ts = now();
    const token = newToken();
    const allowDownload = body.allowDownload !== false;
    const expiresAt =
      body.expiresAt !== undefined && body.expiresAt !== null && Number.isFinite(body.expiresAt)
        ? Number(body.expiresAt)
        : null;
    const label = typeof body.label === "string" ? body.label.trim().slice(0, 200) : "";
    try {
      await env.DB.batch([
        abortIfFileParentPublic(env, owner, fileId),
        revokeSharesIfPublishedStmt(env, owner, fileId, ts),
        retireLiveSlugStmt(env, owner, fileId, ts),
        deletePublicationStmt(env, owner, fileId),
        env.DB.prepare(
          `INSERT INTO shares (
             token, owner, target_type, target_id, permission, allow_download,
             label, created_at, expires_at, revoked_at, last_accessed_at
           )
           SELECT ?, ?, 'file', ?, 'read', ?, ?, ?, ?, NULL, NULL
           WHERE NOT EXISTS (
             SELECT 1 FROM hosted_publications
             WHERE owner = ? AND target_type = 'file' AND target_id = ?
           )
           AND NOT EXISTS (
             SELECT 1 FROM shares
             WHERE owner = ? AND target_type = 'file' AND target_id = ?
               AND revoked_at IS NULL
               AND (expires_at IS NULL OR expires_at > ?)
           )`,
        ).bind(
          token,
          owner,
          fileId,
          allowDownload ? 1 : 0,
          label || null,
          ts,
          expiresAt,
          owner,
          fileId,
          owner,
          fileId,
          ts,
        ),
      ]);
    } catch (error) {
      // A parent folder may have been published between the pre-check and
      // the commit. The guard statement rolls the whole batch back for any
      // file type so a live ancestor Public listing is never lost.
      if (await parentPublic()) throw new PublicationError(409, blocked);
      const winner = await sharesRepo.findActiveDirect(env, owner, "file", fileId);
      if (winner && !(await findPublication(env, owner, "file", fileId))) return winner;
      throw error;
    }
    const created = await sharesRepo.findByTokenForOwner(env, owner, token);
    if (created && isShareActive(created, Date.now())) return created;
    const winner = await sharesRepo.findActiveDirect(env, owner, "file", fileId);
    if (winner && !(await findPublication(env, owner, "file", fileId))) return winner;
  }
  throw new PublicationError(409, "Could not switch this item to Share.");
}

export async function makeNotePrivate(env: Env, owner: string, fileId: string): Promise<void> {
  if (hostedMode(env)) {
    const existing = await findPublication(env, owner, "file", fileId);
    if (existing?.source === "inherited") {
      throw new PublicationError(
        409,
        "This item is still available through a parent folder. Move it out to make it Private.",
      );
    }
  }
  const ts = now();
  const statements: D1PreparedStatement[] = [];
  if (hostedMode(env)) {
    statements.push(retireLiveSlugStmt(env, owner, fileId, ts));
    statements.push(deletePublicationStmt(env, owner, fileId));
  }
  statements.push(revokeSharesStmt(env, owner, fileId, ts));
  await env.DB.batch(statements);
}

export const makeFilePrivate = makeNotePrivate;

export async function listOwnerPublications(env: Env, owner: string) {
  if (!hostedMode(env)) return [];
  const username = await hostedUsernameForUser(env, owner);
  const files = await env.DB.prepare(
    `SELECT p.slug, p.allow_download, p.target_id, p.public_pin, p.public_position,
            f.name, f.kind, f.updated_at
     FROM hosted_publications p
     JOIN files f ON f.id = p.target_id AND f.owner = p.owner
     WHERE p.owner = ? AND p.target_type = 'file' AND p.source = 'direct'
       AND f.deleted_at IS NULL
     `,
  )
    .bind(owner)
    .all<{
      slug: string;
      allow_download: number;
      target_id: string;
      public_pin: number | null;
      public_position: number | null;
      name: string;
      kind: string;
      updated_at: number;
    }>();
  const folders = await env.DB.prepare(
    `SELECT p.slug, p.allow_download, p.target_id, p.public_pin, p.public_position,
            f.name, f.updated_at
     FROM hosted_publications p
     JOIN folders f ON f.id = p.target_id AND f.owner = p.owner
     WHERE p.owner = ? AND p.target_type = 'folder' AND p.source = 'direct'
       AND f.deleted_at IS NULL
     `,
  )
    .bind(owner)
    .all<{
      slug: string;
      allow_download: number;
      target_id: string;
      public_pin: number | null;
      public_position: number | null;
      name: string;
      updated_at: number;
    }>();
  const fileItems = (files.results ?? []).map((row) => ({
    id: row.target_id,
    type: "file" as const,
    name: row.name,
    kind: row.kind,
    slug: row.slug,
    allowDownload: row.allow_download === 1,
    updatedAt: row.updated_at,
    canonicalPath: username ? `/${username}/${row.slug}` : null,
    pinned: row.public_pin !== null,
    position: row.public_position,
  }));
  const folderItems = (folders.results ?? []).map((row) => ({
    id: row.target_id,
    type: "folder" as const,
    name: row.name,
    kind: "folder",
    slug: row.slug,
    allowDownload: row.allow_download === 1,
    updatedAt: row.updated_at,
    canonicalPath: username ? `/${username}/${row.slug}` : null,
    pinned: row.public_pin !== null,
    position: row.public_position,
  }));
  return [...folderItems, ...fileItems].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.position != null || b.position != null) {
      const byPosition =
        (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER);
      if (byPosition !== 0) return byPosition;
    }
    if (a.type !== b.type) return a.type === "folder" ? -1 : 1;
    return b.updatedAt - a.updatedAt || a.name.localeCompare(b.name);
  });
}

export async function updateOwnerPublicLayout(
  env: Env,
  owner: string,
  items: PublicLayoutItem[],
): Promise<void> {
  if (!hostedMode(env)) throw new PublicationError(404, "publication not found");
  if (!(await hostedUsernameForUser(env, owner))) {
    throw new PublicationError(404, "publication not found");
  }

  const live = await env.DB.prepare(
    `SELECT p.target_type, p.target_id
     FROM hosted_publications p
     LEFT JOIN files f
       ON p.target_type = 'file' AND f.id = p.target_id AND f.owner = p.owner
     LEFT JOIN folders d
       ON p.target_type = 'folder' AND d.id = p.target_id AND d.owner = p.owner
     WHERE p.owner = ? AND p.source = 'direct'
       AND ((p.target_type = 'file' AND f.deleted_at IS NULL)
         OR (p.target_type = 'folder' AND d.deleted_at IS NULL))`,
  )
    .bind(owner)
    .all<{ target_type: ShareTargetType; target_id: string }>();
  const owned = new Set((live.results ?? []).map((row) => `${row.target_type}:${row.target_id}`));
  if (items.some((item) => !owned.has(`${item.type}:${item.id}`))) {
    throw new PublicationError(404, "publication not found");
  }
  if (items.length === 0) return;

  await env.DB.prepare(
    `WITH requested AS (
       SELECT json_extract(value, '$.type') AS target_type,
              json_extract(value, '$.id') AS target_id,
              json_extract(value, '$.pinned') AS pinned,
              json_extract(value, '$.position') AS position
       FROM json_each(?)
     )
     UPDATE hosted_publications
     SET public_pin = CASE WHEN (
           SELECT pinned FROM requested
           WHERE requested.target_type = hosted_publications.target_type
             AND requested.target_id = hosted_publications.target_id
         ) = 1 THEN 1 ELSE NULL END,
         public_position = (
           SELECT position FROM requested
           WHERE requested.target_type = hosted_publications.target_type
             AND requested.target_id = hosted_publications.target_id
         ),
         updated_at = ?
     WHERE owner = ? AND source = 'direct'
       AND EXISTS (
         SELECT 1 FROM requested
         WHERE requested.target_type = hosted_publications.target_type
           AND requested.target_id = hosted_publications.target_id
       )`,
  )
    .bind(JSON.stringify(items), now(), owner)
    .run();
}
