// Hosted folder publication: confirm scope, inherit descendants, and
// keep #27 Note transitions unchanged. Folder writes stay in this
// module so Whiteboard/HTML publication can land beside it.

import * as foldersRepo from "../db/repos/folders";
import * as sharesRepo from "../db/repos/shares";
import { resolveDeploymentConfig } from "../deployment";
import { hostedUsernameForUser } from "../hosted-onboarding";
import { newToken } from "../lib/crypto";
import { generateShareLabel } from "../lib/petname";
import { now } from "../lib/util";
import type { Env, ShareRow } from "../types";
import {
  findPublication,
  PublicationError,
  type PublicationPublic,
  publicationPublic,
} from "./publication";
import {
  abortIfParentPublic,
  abortWhen,
  newPlannedPublication,
  type PlannedPublication,
  plannedPublicationStatements,
  publicationStatement,
  syncDownloadStatement,
  TREE_CTE,
  withdrawFolderStatements,
} from "./publication-batch";
import {
  allocateOwnerSlug,
  assertSubtreeEligible,
  listPublicationConflicts,
  loadLiveSubtree,
  planInheritedDescendants,
  publishableKinds,
  targetCoveredByPublishedFolder,
} from "./publication-inherit";
import type { CreateShareBody } from "./share-create";

function hostedMode(env: Env): boolean {
  const deployment = resolveDeploymentConfig(env);
  return deployment.ok && deployment.config.mode === "hosted";
}

async function requireLiveFolder(env: Env, owner: string, folderId: string) {
  const folder = await foldersRepo.findById(env, owner, folderId);
  if (!folder) throw new PublicationError(404, "folder not found");
  return folder;
}

async function takenSlugs(env: Env, owner: string): Promise<Set<string>> {
  const live = await env.DB.prepare(`SELECT slug FROM hosted_publications WHERE owner = ?`)
    .bind(owner)
    .all<{ slug: string }>();
  const retired = await env.DB.prepare(`SELECT slug FROM hosted_retired_slugs WHERE owner = ?`)
    .bind(owner)
    .all<{ slug: string }>();
  const taken = new Set((live.results ?? []).map((row) => row.slug));
  for (const row of retired.results ?? []) taken.add(row.slug);
  return taken;
}

async function requirePublic(
  env: Env,
  owner: string,
  folderId: string,
): Promise<PublicationPublic> {
  const row = await findPublication(env, owner, "folder", folderId);
  if (!row) throw new PublicationError(404, "publication not found");
  const pub = await publicationPublic(env, owner, row);
  if (!pub) throw new PublicationError(403, "username required");
  return pub;
}

export async function previewFolderPublication(env: Env, owner: string, folderId: string) {
  if (!hostedMode(env)) throw new PublicationError(404, "not found");
  await requireLiveFolder(env, owner, folderId);
  const { folders, files } = await loadLiveSubtree(env, owner, folderId);
  const stored = await findPublication(env, owner, "folder", folderId);
  const publication =
    stored?.source === "inherited" &&
    !(await targetCoveredByPublishedFolder(env, owner, "folder", folderId))
      ? null
      : stored;
  const conflicts = await listPublicationConflicts(env, owner, folderId);
  return {
    confirmRequired: true as const,
    futureInheritance: true as const,
    descendantFiles: files.length,
    descendantFolders: Math.max(0, folders.length - 1),
    conflicts,
    access: publication
      ? ("public" as const)
      : conflicts.length > 0
        ? ("share" as const)
        : ("private" as const),
    publication,
  };
}

const SUBTREE_SHARES = `(
  (shares.target_type = 'folder' AND shares.target_id IN (SELECT id FROM tree))
  OR
  (shares.target_type = 'file' AND shares.target_id IN (
    SELECT id FROM files
    WHERE owner = :owner AND deleted_at IS NULL
      AND folder_id IN (SELECT id FROM tree)
  ))
)`;

export async function publishFolder(
  env: Env,
  owner: string,
  folderId: string,
  body: {
    allowDownload?: boolean;
    confirm?: boolean;
    confirmConflicts?: boolean;
    slug?: string;
  },
): Promise<PublicationPublic> {
  if (!hostedMode(env)) throw new PublicationError(404, "not found");
  const folder = await requireLiveFolder(env, owner, folderId);
  if (!(await hostedUsernameForUser(env, owner))) {
    throw new PublicationError(403, "username required");
  }
  await assertSubtreeEligible(env, owner, folderId);

  const requested = typeof body.slug === "string" ? body.slug : null;
  const allowed = [...(await publishableKinds(env, owner))];

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const existing = await findPublication(env, owner, "folder", folderId);
    const repeated = existing?.source === "direct";
    if (!repeated) {
      if (body.confirm !== true) {
        throw new PublicationError(
          409,
          "Confirm publication of this folder, its current contents, and future items added here.",
        );
      }
      const conflicts = await listPublicationConflicts(env, owner, folderId);
      if (conflicts.length > 0 && body.confirmConflicts !== true) {
        throw new PublicationError(409, "Confirm withdrawal of previous direct links.");
      }
    }

    const allowDownload = repeated
      ? typeof body.allowDownload === "boolean"
        ? body.allowDownload
        : existing.allow_download === true || existing.allow_download === 1
      : body.allowDownload !== false;
    const ts = now();
    const params = { owner, folder: folderId, ts };
    const root: PlannedPublication[] = [];
    if (!existing) {
      const taken = await takenSlugs(env, owner);
      const slug = await allocateOwnerSlug(folder.name, "folder", requested, taken);
      root.push(newPlannedPublication("folder", folderId, slug, allowDownload, "direct"));
    }
    const descendants = await planInheritedDescendants(env, owner, folderId, allowDownload, root);

    const statements: D1PreparedStatement[] = [
      abortWhen(
        env,
        owner,
        `NOT EXISTS (
           SELECT 1 FROM folders
           WHERE id = :folder AND owner = :owner AND deleted_at IS NULL
         )`,
        { folder: folderId },
      ),
      existing
        ? abortWhen(
            env,
            owner,
            `NOT EXISTS (
               SELECT 1 FROM hosted_publications
               WHERE owner = :owner AND id = :publication AND source = :source
             )`,
            { publication: existing.id, source: existing.source },
          )
        : abortWhen(
            env,
            owner,
            `EXISTS (
               SELECT 1 FROM hosted_publications
               WHERE owner = :owner AND target_type = 'folder' AND target_id = :folder
             )`,
            { folder: folderId },
          ),
      abortWhen(
        env,
        owner,
        `EXISTS (
           SELECT 1 FROM files
           WHERE owner = :owner AND deleted_at IS NULL
             AND folder_id IN (SELECT id FROM tree)
             AND kind NOT IN (SELECT value FROM json_each(:allowed))
         )`,
        { folder: folderId, allowed: JSON.stringify(allowed) },
        TREE_CTE,
      ),
    ];

    if (!repeated && body.confirmConflicts !== true) {
      statements.push(
        abortWhen(
          env,
          owner,
          `EXISTS (
             SELECT 1 FROM shares
             WHERE owner = :owner AND revoked_at IS NULL
               AND (expires_at IS NULL OR expires_at > :ts)
               AND ${SUBTREE_SHARES}
           )`,
          { folder: folderId, ts },
          TREE_CTE,
        ),
      );
    }

    if (existing) {
      statements.push(
        publicationStatement(
          env,
          `UPDATE hosted_publications
           SET source = 'direct', allow_download = :download, updated_at = :ts
           WHERE owner = :owner AND target_type = 'folder' AND target_id = :folder`,
          { ...params, download: allowDownload ? 1 : 0 },
        ),
      );
    }
    statements.push(...plannedPublicationStatements(env, owner, [...root, ...descendants], ts));
    statements.push(
      abortWhen(
        env,
        owner,
        `EXISTS (
           SELECT 1 FROM tree
           WHERE NOT EXISTS (
             SELECT 1 FROM hosted_publications p
             WHERE p.owner = :owner AND p.target_type = 'folder' AND p.target_id = tree.id
           )
         )
         OR EXISTS (
           SELECT 1 FROM files f
           WHERE f.owner = :owner AND f.deleted_at IS NULL
             AND f.folder_id IN (SELECT id FROM tree)
             AND NOT EXISTS (
               SELECT 1 FROM hosted_publications p
               WHERE p.owner = :owner AND p.target_type = 'file' AND p.target_id = f.id
             )
         )`,
        { folder: folderId },
        TREE_CTE,
      ),
      syncDownloadStatement(env, owner, folderId, ts),
    );
    if (!repeated) {
      statements.push(
        publicationStatement(
          env,
          `WITH RECURSIVE ${TREE_CTE}
           UPDATE shares SET revoked_at = :ts
           WHERE owner = :owner AND revoked_at IS NULL AND ${SUBTREE_SHARES}`,
          params,
        ),
      );
    }

    try {
      await env.DB.batch(statements);
      return await requirePublic(env, owner, folderId);
    } catch (error) {
      await requireLiveFolder(env, owner, folderId);
      await assertSubtreeEligible(env, owner, folderId);
      const current = await findPublication(env, owner, "folder", folderId);
      if (!repeated && body.confirmConflicts !== true) {
        const conflicts = await listPublicationConflicts(env, owner, folderId);
        if (conflicts.length > 0) {
          throw new PublicationError(409, "Confirm withdrawal of previous direct links.");
        }
      }
      const message = error instanceof Error ? error.message : String(error);
      // Only retry when a concurrent write changed the publication or its slugs.
      const stateChanged =
        (current?.id ?? null) !== (existing?.id ?? null) ||
        (current?.source ?? null) !== (existing?.source ?? null);
      const taken = await takenSlugs(env, owner);
      const slugConflict = [...root, ...descendants].some((row) => {
        if (row.reclaim) return false;
        return taken.has(row.slug);
      });
      if (stateChanged || slugConflict || /UNIQUE constraint failed/i.test(message)) {
        if (requested && root[0] && taken.has(root[0].slug) && !stateChanged) {
          throw new PublicationError(409, "That slug is already in use.");
        }
        continue;
      }
      // A concurrent addition to the subtree also rolls back the batch.
      if (/NOT NULL constraint failed: hosted_publications\.id/i.test(message)) continue;
      throw error;
    }
  }
  throw new PublicationError(409, "Could not publish this folder.");
}

export async function updateFolderPublication(
  env: Env,
  owner: string,
  folderId: string,
  body: { slug?: string; allowDownload?: boolean; confirm?: boolean },
): Promise<PublicationPublic> {
  if (!hostedMode(env)) throw new PublicationError(404, "not found");
  await requireLiveFolder(env, owner, folderId);
  const existing = await findPublication(env, owner, "folder", folderId);
  if (!existing) throw new PublicationError(404, "publication not found");
  if (!(await hostedUsernameForUser(env, owner))) {
    throw new PublicationError(403, "username required");
  }

  let nextSlug = existing.slug;
  if (typeof body.slug === "string") {
    if (body.confirm !== true) {
      throw new PublicationError(409, "Confirm that the previous public URL will stop working.");
    }
    const taken = await takenSlugs(env, owner);
    taken.delete(existing.slug);
    nextSlug = await allocateOwnerSlug(existing.slug, "folder", body.slug, taken);
  }

  const ts = now();
  const params = {
    owner,
    folder: folderId,
    ts,
    previous: existing.slug,
    next: nextSlug,
    download: typeof body.allowDownload === "boolean" ? (body.allowDownload ? 1 : 0) : null,
  };
  const statements: D1PreparedStatement[] = [
    abortWhen(
      env,
      owner,
      `NOT EXISTS (
         SELECT 1 FROM hosted_publications
         WHERE owner = :owner AND target_type = 'folder'
           AND target_id = :folder AND slug = :previous
       )
       OR (
         :next <> :previous AND (
           EXISTS (
             SELECT 1 FROM hosted_publications
             WHERE owner = :owner AND slug = :next
               AND NOT (target_type = 'folder' AND target_id = :folder)
           )
           OR EXISTS (
             SELECT 1 FROM hosted_retired_slugs
             WHERE owner = :owner AND slug = :next
               AND NOT (target_type = 'folder' AND target_id = :folder)
           )
         )
       )`,
      params,
    ),
  ];
  if (nextSlug !== existing.slug) {
    statements.push(
      publicationStatement(
        env,
        `INSERT INTO hosted_retired_slugs (owner, slug, target_type, target_id, retired_at)
         VALUES (:owner, :previous, 'folder', :folder, :ts)
         ON CONFLICT(owner, slug) DO UPDATE SET retired_at = excluded.retired_at`,
        params,
      ),
    );
  }
  statements.push(
    publicationStatement(
      env,
      `UPDATE hosted_publications
       SET slug = :next, allow_download = COALESCE(:download, allow_download), updated_at = :ts
       WHERE owner = :owner AND target_type = 'folder' AND target_id = :folder
         AND slug = :previous`,
      params,
    ),
  );
  if (typeof body.allowDownload === "boolean") {
    statements.push(syncDownloadStatement(env, owner, folderId, ts));
  }
  try {
    await env.DB.batch(statements);
  } catch {
    throw new PublicationError(409, "Could not update this publication.");
  }
  return await requirePublic(env, owner, folderId);
}

export async function withdrawFolderPublication(
  env: Env,
  owner: string,
  folderId: string,
): Promise<void> {
  if (!hostedMode(env)) return;
  const existing = await findPublication(env, owner, "folder", folderId);
  if (!existing) return;
  if (existing.source === "inherited") {
    throw new PublicationError(
      409,
      "This folder is still available through a parent folder. Move it out to withdraw it.",
    );
  }
  const ts = now();
  const statements = withdrawFolderStatements(env, owner, folderId, ts);
  if (await targetCoveredByPublishedFolder(env, owner, "folder", folderId)) {
    const folder = await foldersRepo.findById(env, owner, folderId);
    if (folder?.parent_id) {
      const chain = await foldersRepo.ancestorChain(env, owner, folder.parent_id);
      for (const ancestor of chain) {
        const pub = await findPublication(env, owner, "folder", ancestor);
        if (pub?.source === "direct") {
          statements.push(syncDownloadStatement(env, owner, ancestor, ts));
          break;
        }
      }
    }
  }
  await env.DB.batch(statements);
}

export async function makeFolderPrivate(env: Env, owner: string, folderId: string): Promise<void> {
  if (await targetCoveredByPublishedFolder(env, owner, "folder", folderId)) {
    throw new PublicationError(
      409,
      "This item is still available through a parent folder. Move it out of that folder to make it Private.",
    );
  }
  const ts = now();
  const statements: D1PreparedStatement[] = [];
  if (hostedMode(env)) {
    const existing = await findPublication(env, owner, "folder", folderId);
    statements.push(abortIfParentPublic(env, owner, folderId));
    if (existing?.source === "inherited") {
      // A stale inherited row no longer grants access; remove it with the rest.
      statements.push(
        publicationStatement(
          env,
          `INSERT INTO hosted_retired_slugs (owner, slug, target_type, target_id, retired_at)
           SELECT owner, slug, target_type, target_id, :ts
           FROM hosted_publications
           WHERE owner = :owner AND target_type = 'folder' AND target_id = :folder
           ON CONFLICT(owner, slug) DO UPDATE SET retired_at = excluded.retired_at`,
          { owner, folder: folderId, ts },
        ),
        publicationStatement(
          env,
          `DELETE FROM hosted_publications
           WHERE owner = :owner AND target_type = 'folder' AND target_id = :folder`,
          { owner, folder: folderId },
        ),
      );
    } else if (existing) {
      statements.push(...withdrawFolderStatements(env, owner, folderId, ts));
    }
  }
  statements.push(
    env.DB.prepare(
      `UPDATE shares SET revoked_at = ?
       WHERE owner = ? AND target_type = 'folder' AND target_id = ? AND revoked_at IS NULL`,
    ).bind(ts, owner, folderId),
  );
  await env.DB.batch(statements);
}

export async function switchFolderPublicToShare(
  env: Env,
  owner: string,
  folderId: string,
  body: CreateShareBody,
): Promise<ShareRow> {
  await requireLiveFolder(env, owner, folderId);
  const blocked =
    "This folder is still available through a parent folder. Move it out of that folder to share it.";
  if (await targetCoveredByPublishedFolder(env, owner, "folder", folderId)) {
    throw new PublicationError(409, blocked);
  }
  const existing = await findPublication(env, owner, "folder", folderId);
  if (!existing) throw new PublicationError(409, "Could not switch this folder to Share.");

  const ts = now();
  const token = newToken();
  const allowDownload = body.allowDownload !== false;
  const expiresAt =
    body.expiresAt !== undefined && body.expiresAt !== null && Number.isFinite(body.expiresAt)
      ? Number(body.expiresAt)
      : null;
  const trimmedLabel = typeof body.label === "string" ? body.label.trim().slice(0, 200) : "";
  const label = trimmedLabel.length > 0 ? trimmedLabel : generateShareLabel();

  const statements: D1PreparedStatement[] = [
    abortIfParentPublic(env, owner, folderId),
    abortWhen(
      env,
      owner,
      `NOT EXISTS (
         SELECT 1 FROM hosted_publications
         WHERE owner = :owner AND id = :publication AND source = 'direct'
       )`,
      { publication: existing.id },
    ),
    ...withdrawFolderStatements(env, owner, folderId, ts),
    env.DB.prepare(
      `UPDATE shares SET revoked_at = ?
       WHERE owner = ? AND target_type = 'folder' AND target_id = ? AND revoked_at IS NULL`,
    ).bind(ts, owner, folderId),
    env.DB.prepare(
      `INSERT INTO shares (
         token, owner, target_type, target_id, permission, allow_download,
         label, created_at, expires_at, revoked_at, last_accessed_at
       ) VALUES (?, ?, 'folder', ?, 'read', ?, ?, ?, ?, NULL, NULL)`,
    ).bind(token, owner, folderId, allowDownload ? 1 : 0, label, ts, expiresAt),
  ];
  try {
    await env.DB.batch(statements);
  } catch (error) {
    if (await targetCoveredByPublishedFolder(env, owner, "folder", folderId)) {
      throw new PublicationError(409, blocked);
    }
    const winner = await sharesRepo.findActiveDirect(env, owner, "folder", folderId);
    if (winner && !(await findPublication(env, owner, "folder", folderId))) return winner;
    throw error;
  }
  const created = await sharesRepo.findByTokenForOwner(env, owner, token);
  if (!created) throw new PublicationError(409, "Could not switch this folder to Share.");
  return created;
}
