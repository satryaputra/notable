// Atomic restore of trashed items with inherited hosted access.
//
// A trashed item can still hold an active direct Share token. If a
// published ancestor appears while the item is in Trash, restoring it
// would otherwise revive that token alongside the inherited publication,
// bypassing the ancestor's download policy. Conflicting grants are
// surfaced for explicit confirmation, then the restore, inherited
// publications, download sync and Share revocations commit as one D1
// batch so a failed step never leaves a half-restored item behind.

import { and, eq, gt, isNull, or } from "drizzle-orm";
import { compileBatch, getDb, t } from "../db/client";
import { resolveDeploymentConfig } from "../deployment";
import { newId } from "../lib/crypto";
import type { ItemRef } from "../lib/items";
import { now } from "../lib/util";
import type { Env, FileKind, RestoredItemPublic, ShareRow, ShareTargetType } from "../types";
import { PublicationError, type PublicationRow } from "./publication";
import {
  newPlannedPublication,
  type PlannedPublication,
  plannedPublicationStatements,
  publicationStatement,
  syncDownloadStatement,
} from "./publication-batch";
import { allocateOwnerSlug } from "./publication-inherit";
import { planRestore, type RestorePlan } from "./trash";

export interface RestoreConflict {
  targetType: ShareTargetType;
  targetId: string;
  name: string;
  access: "share";
}

export interface RestoreAccessPlan {
  restored: RestoredItemPublic[];
  conflicts: RestoreConflict[];
  statements: D1PreparedStatement[];
}

export interface FileLite {
  id: string;
  name: string;
  folder_id: string | null;
  deleted_at: number | null;
  trashed_via: string | null;
  kind: FileKind;
}

export interface Snapshot {
  publications: PublicationRow[];
  retired: Array<{ slug: string; target_type: ShareTargetType; target_id: string }>;
  shares: ShareRow[];
  files: FileLite[];
}

function hostedMode(env: Env): boolean {
  const deployment = resolveDeploymentConfig(env);
  return deployment.ok && deployment.config.mode === "hosted";
}

async function loadSnapshot(env: Env, owner: string): Promise<Snapshot> {
  const db = getDb(env);
  const [publications, retired, shares, files] = await Promise.all([
    env.DB.prepare(
      `SELECT id, owner, target_type, target_id, slug, allow_download, source
       FROM hosted_publications WHERE owner = ?`,
    )
      .bind(owner)
      .all<PublicationRow>(),
    env.DB.prepare(`SELECT slug, target_type, target_id FROM hosted_retired_slugs WHERE owner = ?`)
      .bind(owner)
      .all<{ slug: string; target_type: ShareTargetType; target_id: string }>(),
    // Active direct grants only; expired tokens cannot be revived.
    db
      .select()
      .from(t.shares)
      .where(
        and(
          isNull(t.shares.revoked_at),
          or(isNull(t.shares.expires_at), gt(t.shares.expires_at, Date.now())),
        ),
      )
      .all(),
    db
      .select({
        id: t.files.id,
        name: t.files.name,
        folder_id: t.files.folder_id,
        deleted_at: t.files.deleted_at,
        trashed_via: t.files.trashed_via,
        kind: t.files.kind,
      })
      .from(t.files)
      .where(eq(t.files.owner, owner))
      .all(),
  ]);
  return {
    publications: publications.results ?? [],
    retired: retired.results ?? [],
    shares: shares,
    files: files,
  };
}

/**
 * Plan the single transaction that restores `refs` and applies hosted
 * inheritance. `revokeConflicts` must be true whenever the caller has
 * obtained explicit confirmation for `conflicts`.
 */
export async function planRestoreWithInheritedAccess(
  env: Env,
  owner: string,
  refs: readonly ItemRef[],
  parents: ReadonlyMap<string, string | null>,
  revokeConflicts: boolean,
): Promise<RestoreAccessPlan> {
  const restore = await planRestore(env, owner, refs, parents);
  if (!hostedMode(env) || restore.restored.length === 0) {
    return {
      restored: restore.restored,
      conflicts: [],
      statements: compileBatch(env, restore.statements),
    };
  }

  const snapshot = await loadSnapshot(env, owner);
  const ts = now();
  const { guard, cleanup } = accessSnapshotGuard(env, owner, snapshot, ts);
  const { conflicts, plan: accessStatements } = await planAccess(env, owner, restore, snapshot, ts);
  const statements: D1PreparedStatement[] = [
    guard,
    ...compileBatch(env, restore.statements),
    ...accessStatements,
  ];
  if (revokeConflicts && conflicts.length > 0) {
    const conflicting = new Set(conflicts.map((c) => `${c.targetType}:${c.targetId}`));
    for (const share of snapshot.shares) {
      if (!conflicting.has(`${share.target_type}:${share.target_id}`)) continue;
      statements.push(
        env.DB.prepare(
          `UPDATE shares SET revoked_at = ?
             WHERE owner = ? AND token = ? AND revoked_at IS NULL`,
        ).bind(ts, owner, share.token),
      );
    }
  }
  statements.push(cleanup);
  return { restored: restore.restored, conflicts, statements };
}

function exceptPair(current: string, expected: string): string {
  return `NOT EXISTS (${current} EXCEPT ${expected})
    AND NOT EXISTS (${expected} EXCEPT ${current})`;
}

/**
 * Guard the restore transaction against access changes since the plan's
 * snapshot. A stale plan fails on the NOT NULL key with a distinctive
 * `hosted_rate_limits.key` error so no restore statements are applied.
 */
export function accessSnapshotGuard(
  env: Env,
  owner: string,
  snapshot: Snapshot,
  ts: number,
): { guard: D1PreparedStatement; cleanup: D1PreparedStatement } {
  const key = `restore:${newId()}`;
  const expectedPublications = JSON.stringify(
    snapshot.publications.map((row) => [
      row.id,
      row.target_type,
      row.target_id,
      row.slug,
      Number(row.allow_download),
      row.source,
    ]),
  );
  const expectedRetired = JSON.stringify(
    snapshot.retired.map((row) => [row.slug, row.target_type, row.target_id]),
  );
  const expectedShares = JSON.stringify(
    snapshot.shares.map((row) => [
      row.token,
      row.target_type,
      row.target_id,
      row.permission,
      Number(row.allow_download),
      row.label,
      row.created_at,
      row.expires_at,
    ]),
  );
  const currentPublications = `SELECT id, target_type, target_id, slug, allow_download, source
    FROM hosted_publications WHERE owner = :owner`;
  const wantPublications = `SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'),
      json_extract(value, '$[2]'), json_extract(value, '$[3]'),
      json_extract(value, '$[4]'), json_extract(value, '$[5]')
    FROM json_each(:expectedPublications)`;
  const currentRetired = `SELECT slug, target_type, target_id
    FROM hosted_retired_slugs WHERE owner = :owner`;
  const wantRetired = `SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'),
      json_extract(value, '$[2]') FROM json_each(:expectedRetired)`;
  const currentShares = `SELECT token, target_type, target_id, permission, allow_download,
      label, created_at, expires_at FROM shares
    WHERE owner = :owner AND revoked_at IS NULL
      AND (expires_at IS NULL OR expires_at > :ts)`;
  const wantShares = `SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'),
      json_extract(value, '$[2]'), json_extract(value, '$[3]'),
      json_extract(value, '$[4]'), json_extract(value, '$[5]'),
      json_extract(value, '$[6]'), json_extract(value, '$[7]')
    FROM json_each(:expectedShares)`;
  const condition = [
    exceptPair(currentPublications, wantPublications),
    exceptPair(currentRetired, wantRetired),
    exceptPair(currentShares, wantShares),
  ].join("\n    AND ");
  return {
    guard: publicationStatement(
      env,
      `INSERT INTO hosted_rate_limits (key, window_start, count)
       SELECT CASE WHEN ${condition} THEN :guard ELSE NULL END, :ts, 1`,
      { owner, ts, guard: key, expectedPublications, expectedRetired, expectedShares },
    ),
    cleanup: env.DB.prepare(`DELETE FROM hosted_rate_limits WHERE key = ?`).bind(key),
  };
}

async function planAccess(
  env: Env,
  owner: string,
  restore: RestorePlan,
  snapshot: Snapshot,
  ts: number,
): Promise<{ conflicts: RestoreConflict[]; plan: D1PreparedStatement[] }> {
  const statements: D1PreparedStatement[] = [];
  const publicationByTarget = new Map(
    snapshot.publications.map((row) => [`${row.target_type}:${row.target_id}`, row]),
  );
  const directFolders = new Map<string, boolean>();
  for (const row of snapshot.publications) {
    if (row.source === "direct" && row.target_type === "folder") {
      directFolders.set(row.target_id, row.allow_download === true || row.allow_download === 1);
    }
  }
  const folderNames = new Map(restore.allFolders.map((f) => [f.id, f.name]));

  // Post-restore live folder tree, with children indexed for subtree walks.
  const children = new Map<string, string[]>();
  for (const [id, parent] of restore.postParent) {
    if (parent === null) continue;
    const list = children.get(parent) ?? [];
    list.push(id);
    children.set(parent, list);
  }
  const restoredFileIds = new Set(restore.fileIds);
  for (const file of snapshot.files) {
    if (file.trashed_via && restore.folderIds.includes(file.trashed_via)) {
      restoredFileIds.add(file.id);
    }
  }
  const liveFiles = snapshot.files.filter(
    (f) => f.deleted_at === null || restoredFileIds.has(f.id),
  );
  const fileById = new Map(liveFiles.map((f) => [f.id, f]));
  const parentOfFile = new Map<string, string | null>(liveFiles.map((f) => [f.id, f.folder_id]));

  // Which post-live items belong to the subtrees touched by this restore?
  const affectedFolders = new Set<string>();
  for (const root of restore.folderIds) {
    const stack = [root];
    while (stack.length > 0) {
      const id = stack.pop();
      if (id === undefined || affectedFolders.has(id)) continue;
      affectedFolders.add(id);
      for (const child of children.get(id) ?? []) stack.push(child);
    }
  }
  const affectedFiles = new Set<string>();
  for (const file of liveFiles) {
    if (restore.fileIds.includes(file.id)) {
      affectedFiles.add(file.id);
      continue;
    }
    if (file.folder_id && affectedFolders.has(file.folder_id)) affectedFiles.add(file.id);
  }

  // Effective download policy from the nearest direct published ancestor
  // (walking the post-restore tree — not the trashed tree).
  const policyFrom = (start: string | null): { covered: boolean; allowDownload: boolean } => {
    let current = start;
    const seen = new Set<string>();
    while (current && !seen.has(current)) {
      seen.add(current);
      if (directFolders.has(current)) {
        return { covered: true, allowDownload: directFolders.get(current) === true };
      }
      current = restore.postParent.get(current) ?? null;
    }
    return { covered: false, allowDownload: true };
  };
  const folderParent = (id: string): string | null => restore.postParent.get(id) ?? null;
  const targetParent = (type: ShareTargetType, id: string): string | null =>
    type === "folder" ? folderParent(id) : (parentOfFile.get(id) ?? null);
  const targetName = (type: ShareTargetType, id: string): string =>
    type === "folder" ? (folderNames.get(id) ?? "Folder") : (fileById.get(id)?.name ?? "File");
  const isCovered = (type: ShareTargetType, id: string): boolean =>
    policyFrom(targetParent(type, id)).covered || (type === "folder" && directFolders.has(id));
  const isAffected = (type: ShareTargetType, id: string): boolean =>
    type === "folder" ? affectedFolders.has(id) : affectedFiles.has(id);

  const targets: Array<{ type: ShareTargetType; id: string }> = [
    ...[...affectedFolders].sort().map((id) => ({ type: "folder" as const, id })),
    ...[...affectedFiles].sort().map((id) => ({ type: "file" as const, id })),
  ];

  const liveSlugs = new Set(snapshot.publications.map((row) => row.slug));
  const taken = new Set([...liveSlugs, ...snapshot.retired.map((row) => row.slug)]);
  const planned: PlannedPublication[] = [];
  const coveredDirectRoots = new Set<string>();

  for (const target of targets) {
    if (!isAffected(target.type, target.id)) continue;
    const existing = publicationByTarget.get(`${target.type}:${target.id}`);
    if (existing?.source === "direct") continue;
    const policy = policyFrom(targetParent(target.type, target.id));
    if (policy.covered) {
      // Track the direct-published root so its descendants inherit the
      // effective download flag after the restore rows become live.
      const directRoot = findDirectAncestor(
        targetParent(target.type, target.id),
        directFolders,
        restore.postParent,
      );
      if (directRoot) coveredDirectRoots.add(directRoot);
    }
    if (existing) continue;
    if (!policy.covered) continue;

    const retired = snapshot.retired.find(
      (row) =>
        row.target_type === target.type && row.target_id === target.id && !liveSlugs.has(row.slug),
    );
    const reclaimed =
      retired && !planned.some((row) => row.slug === retired.slug) ? retired.slug : null;
    const slug =
      reclaimed ??
      (await allocateOwnerSlug(
        targetName(target.type, target.id),
        target.type === "folder" ? "folder" : "note",
        null,
        taken,
      ));
    taken.add(slug);
    liveSlugs.add(slug);
    planned.push(
      newPlannedPublication(
        target.type,
        target.id,
        slug,
        policy.allowDownload,
        "inherited",
        reclaimed !== null,
      ),
    );
  }

  statements.push(...plannedPublicationStatements(env, owner, planned, ts));

  // Sync inherited download flags against the post-restore policy.
  for (const root of coveredDirectRoots) {
    statements.push(syncDownloadStatement(env, owner, root, ts));
  }

  // Drop inherited publications on restored targets that are no longer
  // covered by any published ancestor (e.g. relocated to root).
  for (const target of targets) {
    const existing = publicationByTarget.get(`${target.type}:${target.id}`);
    if (existing?.source !== "inherited") continue;
    if (isCovered(target.type, target.id)) continue;
    statements.push(
      env.DB.prepare(
        `INSERT INTO hosted_retired_slugs (owner, slug, target_type, target_id, retired_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(owner, slug) DO UPDATE SET retired_at = excluded.retired_at`,
      ).bind(owner, existing.slug, target.type, target.id, ts),
      env.DB.prepare(
        `DELETE FROM hosted_publications
           WHERE owner = ? AND target_type = ? AND target_id = ? AND source = 'inherited'`,
      ).bind(owner, target.type, target.id),
    );
  }

  // Any active direct Share on a target that becomes publicly accessible
  // conflicts with the inherited publication and its download policy.
  const conflicts: RestoreConflict[] = [];
  const conflictKeys = new Set<string>();
  for (const share of snapshot.shares) {
    if (!isAffected(share.target_type, share.target_id)) continue;
    if (!isCovered(share.target_type, share.target_id)) continue;
    const key = `${share.target_type}:${share.target_id}`;
    if (conflictKeys.has(key)) continue;
    conflictKeys.add(key);
    conflicts.push({
      targetType: share.target_type,
      targetId: share.target_id,
      name: targetName(share.target_type, share.target_id),
      access: "share",
    });
  }
  return { conflicts, plan: statements };
}

function findDirectAncestor(
  start: string | null,
  directFolders: ReadonlyMap<string, boolean>,
  postParent: ReadonlyMap<string, string | null>,
): string | null {
  let current = start;
  const seen = new Set<string>();
  while (current && !seen.has(current)) {
    seen.add(current);
    if (directFolders.has(current)) return current;
    current = postParent.get(current) ?? null;
  }
  return null;
}

const RETRYABLE = /NOT NULL constraint failed: hosted_publications\.id|UNIQUE constraint failed/i;

/**
 * Restore `refs` with explicit conflict resolution in one transaction.
 * Returns `confirmation-required` without writing anything when active
 * Share grants would be withdrawn by the restore.
 */
export async function restoreWithInheritedAccess(
  env: Env,
  owner: string,
  refs: readonly ItemRef[],
  parents: ReadonlyMap<string, string | null>,
  confirm: boolean,
  widensAccess: () => Promise<boolean>,
): Promise<
  | { status: "confirmation-required"; conflicts: RestoreConflict[] }
  | { status: "restored"; restored: RestoredItemPublic[] }
> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const planned = await planRestoreWithInheritedAccess(env, owner, refs, parents, confirm);
    if ((planned.conflicts.length > 0 || (await widensAccess())) && !confirm) {
      return { status: "confirmation-required", conflicts: planned.conflicts };
    }
    try {
      await env.DB.batch(planned.statements);
      return { status: "restored", restored: planned.restored };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/NOT NULL constraint failed: hosted_rate_limits\.key/.test(message)) {
        throw new PublicationError(409, "Access changed; review the restore again.");
      }
      if (attempt === 7 || !RETRYABLE.test(message)) throw error;
    }
  }
  throw new PublicationError(409, "Could not restore these items.");
}
