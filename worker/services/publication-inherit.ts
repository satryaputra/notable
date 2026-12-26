// Inherited public access for live descendants of a published folder.
//
// Direct grants stay independent. Inherited rows exist so every live
// descendant has a stable slug. Authorization still requires a live
// published ancestor, so a leftover inherited row cannot grant access
// after withdrawal. New files and folders pick up the same rules.

import * as filesRepo from "../db/repos/files";
import * as foldersRepo from "../db/repos/folders";
import * as sharesRepo from "../db/repos/shares";
import { resolveDeploymentConfig } from "../deployment";
import { hostedFileRestrictionsApply } from "../hosted-file-policy";
import { nextAvailableSlug, slugFromTitle } from "../hosted-slug";
import { newId } from "../lib/crypto";
import { now } from "../lib/util";
import type { Env, FileKind, FileRow, FolderRow, ShareTargetType } from "../types";
import { findPublication, PublicationError, type PublicationRow } from "./publication";
import {
  dropOrphanedSubtreeStatements,
  newPlannedPublication,
  type PlannedPublication,
  plannedPublicationStatements,
  syncDownloadStatement,
} from "./publication-batch";

const MEMBER_PUBLISH_KINDS = new Set<FileKind>(["notes", "excalidraw", "drawio"]);
const OWNER_PUBLISH_KINDS = new Set<FileKind>([
  "notes",
  "excalidraw",
  "drawio",
  "static-site",
  "file",
]);

export interface PublicationConflict {
  targetType: ShareTargetType;
  targetId: string;
  name: string;
  access: "share";
}

export interface FolderPublicationPreview {
  confirmRequired: true;
  futureInheritance: true;
  descendantFiles: number;
  descendantFolders: number;
  conflicts: PublicationConflict[];
  access: "private" | "share" | "public";
  publication: PublicationRow | null;
}

export function hostedMode(env: Env): boolean {
  const deployment = resolveDeploymentConfig(env);
  return deployment.ok && deployment.config.mode === "hosted";
}

export async function publishableKinds(env: Env, owner: string): Promise<Set<FileKind>> {
  if (await hostedFileRestrictionsApply(env, owner)) return MEMBER_PUBLISH_KINDS;
  return OWNER_PUBLISH_KINDS;
}

export async function loadLiveSubtree(
  env: Env,
  owner: string,
  folderId: string,
): Promise<{ folders: FolderRow[]; files: FileRow[] }> {
  const folderIds = await foldersRepo.descendantIds(env, owner, folderId);
  const folders = await foldersRepo.listByIds(env, owner, folderIds);
  const files =
    folderIds.length === 0
      ? []
      : ((
          await env.DB.prepare(
            `SELECT * FROM files
             WHERE owner = ? AND deleted_at IS NULL
               AND folder_id IN (SELECT value FROM json_each(?))
             ORDER BY updated_at DESC`,
          )
            .bind(owner, JSON.stringify(folderIds))
            .all<FileRow>()
        ).results ?? []);
  return { folders, files };
}

export async function assertSubtreeEligible(
  env: Env,
  owner: string,
  folderId: string,
): Promise<void> {
  const allowed = await publishableKinds(env, owner);
  const { files } = await loadLiveSubtree(env, owner, folderId);
  for (const file of files) {
    if (!allowed.has(file.kind)) {
      throw new PublicationError(403, "This folder contains items that cannot be published.");
    }
  }
}

export async function assertFileEligible(env: Env, owner: string, kind: FileKind): Promise<void> {
  const allowed = await publishableKinds(env, owner);
  if (!allowed.has(kind)) {
    throw new PublicationError(403, "This item cannot be published.");
  }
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

export async function allocateOwnerSlug(
  title: string,
  fallback: string,
  requested: string | null,
  taken: Set<string>,
): Promise<string> {
  if (requested) {
    const { validateHostedSlug } = await import("../hosted-slug");
    const parsed = validateHostedSlug(requested);
    if (!parsed.ok) throw new PublicationError(400, parsed.message);
    if (taken.has(parsed.slug)) throw new PublicationError(409, "That slug is already in use.");
    taken.add(parsed.slug);
    return parsed.slug;
  }
  const slug = nextAvailableSlug(slugFromTitle(title, fallback), taken);
  taken.add(slug);
  return slug;
}

export async function listPublicationConflicts(
  env: Env,
  owner: string,
  folderId: string,
): Promise<PublicationConflict[]> {
  const { folders, files } = await loadLiveSubtree(env, owner, folderId);
  const ts = Date.now();
  const conflicts: PublicationConflict[] = [];
  const folderIds = folders.map((folder) => folder.id);
  const fileIds = files.map((file) => file.id);
  const rows = await env.DB.prepare(
    `SELECT target_type, target_id FROM shares
     WHERE owner = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
  )
    .bind(owner, ts)
    .all<{ target_type: ShareTargetType; target_id: string }>();
  const folderSet = new Set(folderIds);
  const fileSet = new Set(fileIds);
  const foldersById = new Map(folders.map((folder) => [folder.id, folder]));
  const filesById = new Map(files.map((file) => [file.id, file]));
  for (const row of rows.results ?? []) {
    if (row.target_type === "folder" && folderSet.has(row.target_id)) {
      conflicts.push({
        targetType: "folder",
        targetId: row.target_id,
        name: foldersById.get(row.target_id)?.name ?? "Folder",
        access: "share",
      });
    }
    if (row.target_type === "file" && fileSet.has(row.target_id)) {
      conflicts.push({
        targetType: "file",
        targetId: row.target_id,
        name: filesById.get(row.target_id)?.name ?? "File",
        access: "share",
      });
    }
  }
  return conflicts;
}

export async function folderHasPublishedAncestor(
  env: Env,
  owner: string,
  folderId: string | null,
): Promise<boolean> {
  if (!hostedMode(env) || !folderId) return false;
  const chain = await foldersRepo.ancestorChain(env, owner, folderId);
  for (const id of chain) {
    const pub = await findPublication(env, owner, "folder", id);
    if (pub?.source === "direct") {
      const folder = await foldersRepo.findById(env, owner, id);
      if (folder) return true;
    }
  }
  return false;
}

export async function targetCoveredByPublishedFolder(
  env: Env,
  owner: string,
  targetType: ShareTargetType,
  targetId: string,
): Promise<boolean> {
  if (targetType === "file") {
    const file = await filesRepo.findById(env, owner, targetId);
    if (!file) return false;
    return await folderHasPublishedAncestor(env, owner, file.folder_id);
  }
  const folder = await foldersRepo.findById(env, owner, targetId);
  if (!folder) return false;
  return await folderHasPublishedAncestor(env, owner, folder.parent_id);
}

async function insertInheritedPublication(
  env: Env,
  owner: string,
  targetType: ShareTargetType,
  targetId: string,
  slug: string,
  allowDownload: boolean,
): Promise<void> {
  const existing = await findPublication(env, owner, targetType, targetId);
  if (existing) return;
  const ts = now();
  const result = await env.DB.prepare(
    `INSERT INTO hosted_publications (
       id, owner, target_type, target_id, slug, allow_download, source,
       public_pin, public_position, created_at, updated_at
     )
     SELECT ?, ?, ?, ?, ?, ?, 'inherited', NULL, NULL, ?, ?
     WHERE NOT EXISTS (
       SELECT 1 FROM hosted_publications
       WHERE owner = ? AND target_type = ? AND target_id = ?
     )
     AND NOT EXISTS (
       SELECT 1 FROM hosted_publications WHERE owner = ? AND slug = ?
     )
     AND NOT EXISTS (
       SELECT 1 FROM hosted_retired_slugs
       WHERE owner = ? AND slug = ?
         AND NOT (target_type = ? AND target_id = ?)
     )`,
  )
    .bind(
      newId(),
      owner,
      targetType,
      targetId,
      slug,
      allowDownload ? 1 : 0,
      ts,
      ts,
      owner,
      targetType,
      targetId,
      owner,
      slug,
      owner,
      slug,
      targetType,
      targetId,
    )
    .run();
  // The guarded INSERT returns zero changes instead of throwing when a
  // concurrent writer claimed the slug or the target first. Never treat
  // that as a successful inherited publication: retry allocation or let
  // the caller roll back.
  if ((result.meta?.changes ?? 0) === 0) {
    throw new PublicationError(409, "Could not allocate a unique inherited publication slug.");
  }
}

async function reclaimOwnRetiredSlug(
  env: Env,
  owner: string,
  targetType: ShareTargetType,
  targetId: string,
): Promise<string | null> {
  const retired = await env.DB.prepare(
    `SELECT slug FROM hosted_retired_slugs
     WHERE owner = ? AND target_type = ? AND target_id = ?`,
  )
    .bind(owner, targetType, targetId)
    .first<{ slug: string }>();
  if (!retired) return null;
  const live = await env.DB.prepare(
    `SELECT 1 AS ok FROM hosted_publications WHERE owner = ? AND slug = ?`,
  )
    .bind(owner, retired.slug)
    .first<{ ok: number }>();
  if (live) return null;
  await env.DB.prepare(
    `DELETE FROM hosted_retired_slugs
     WHERE owner = ? AND slug = ? AND target_type = ? AND target_id = ?`,
  )
    .bind(owner, retired.slug, targetType, targetId)
    .run();
  return retired.slug;
}

async function inheritAllowDownload(
  env: Env,
  owner: string,
  folderId: string | null,
): Promise<boolean> {
  let current = folderId;
  const seen = new Set<string>();
  while (current) {
    if (seen.has(current)) break;
    seen.add(current);
    const pub = await findPublication(env, owner, "folder", current);
    if (pub?.source === "direct") {
      return pub.allow_download === true || pub.allow_download === 1;
    }
    const folder = await foldersRepo.findById(env, owner, current);
    current = folder?.parent_id ?? null;
  }
  return true;
}

export async function planInheritedDescendants(
  env: Env,
  owner: string,
  folderId: string,
  allowDownload: boolean,
  reserved: PlannedPublication[] = [],
): Promise<PlannedPublication[]> {
  const { folders, files } = await loadLiveSubtree(env, owner, folderId);
  const [live, retired] = await Promise.all([
    env.DB.prepare(
      `SELECT id, owner, target_type, target_id, slug, allow_download, source
       FROM hosted_publications WHERE owner = ?`,
    )
      .bind(owner)
      .all<PublicationRow>(),
    env.DB.prepare(
      `SELECT slug, target_type, target_id FROM hosted_retired_slugs
       WHERE owner = ? ORDER BY retired_at DESC`,
    )
      .bind(owner)
      .all<{ slug: string; target_type: string; target_id: string }>(),
  ]);
  const publications = new Map(
    (live.results ?? []).map((row) => [`${row.target_type}:${row.target_id}`, row]),
  );
  const liveSlugs = new Set((live.results ?? []).map((row) => row.slug));
  const taken = new Set([...liveSlugs, ...(retired.results ?? []).map((row) => row.slug)]);
  for (const row of reserved) {
    taken.add(row.slug);
    liveSlugs.add(row.slug);
  }
  const foldersById = new Map(folders.map((folder) => [folder.id, folder]));

  const downloadFor = (parentId: string | null): boolean => {
    let current = parentId;
    const seen = new Set<string>();
    while (current && current !== folderId && !seen.has(current)) {
      seen.add(current);
      const pub = publications.get(`folder:${current}`);
      if (pub?.source === "direct") {
        return pub.allow_download === true || pub.allow_download === 1;
      }
      current = foldersById.get(current)?.parent_id ?? null;
    }
    return allowDownload;
  };

  const plan: PlannedPublication[] = [];
  const targets: Array<{
    type: ShareTargetType;
    id: string;
    name: string;
    parent: string | null;
  }> = [
    ...folders
      .filter((folder) => folder.id !== folderId)
      .map((folder) => ({
        type: "folder" as const,
        id: folder.id,
        name: folder.name,
        parent: folder.parent_id,
      })),
    ...files.map((file) => ({
      type: "file" as const,
      id: file.id,
      name: file.name,
      parent: file.folder_id,
    })),
  ];
  for (const target of targets) {
    if (publications.has(`${target.type}:${target.id}`)) continue;
    const previous = (retired.results ?? []).find(
      (row) => row.target_type === target.type && row.target_id === target.id,
    );
    const reclaimed = previous && !liveSlugs.has(previous.slug) ? previous.slug : null;
    const slug =
      reclaimed ??
      (await allocateOwnerSlug(
        target.name,
        target.type === "folder" ? "folder" : "note",
        null,
        taken,
      ));
    taken.add(slug);
    liveSlugs.add(slug);
    plan.push(
      newPlannedPublication(
        target.type,
        target.id,
        slug,
        downloadFor(target.parent),
        "inherited",
        reclaimed !== null,
      ),
    );
  }
  return plan;
}

export async function inheritDescendants(
  env: Env,
  owner: string,
  folderId: string,
  allowDownload: boolean,
): Promise<void> {
  if (!hostedMode(env)) return;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const plan = await planInheritedDescendants(env, owner, folderId, allowDownload);
    if (plan.length === 0) return;
    try {
      await env.DB.batch(plannedPublicationStatements(env, owner, plan, now()));
      return;
    } catch (error) {
      if (attempt === 7) throw error;
    }
  }
}

export async function inheritNewTarget(
  env: Env,
  owner: string,
  targetType: ShareTargetType,
  targetId: string,
): Promise<void> {
  if (!hostedMode(env)) return;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    if (await findPublication(env, owner, targetType, targetId)) return;
    if (!(await targetCoveredByPublishedFolder(env, owner, targetType, targetId))) return;
    if (targetType === "file") {
      const file = await filesRepo.findById(env, owner, targetId);
      if (!file) return;
      await assertFileEligible(env, owner, file.kind);
      const taken = await takenSlugs(env, owner);
      const reclaimed = await reclaimOwnRetiredSlug(env, owner, "file", file.id);
      const slug = reclaimed ?? (await allocateOwnerSlug(file.name, "note", null, taken));
      try {
        await insertInheritedPublication(
          env,
          owner,
          "file",
          file.id,
          slug,
          await inheritAllowDownload(env, owner, file.folder_id),
        );
        return;
      } catch (error) {
        if (!(error instanceof PublicationError) || error.status !== 409 || attempt === 7) {
          throw error;
        }
      }
      continue;
    }
    const folder = await foldersRepo.findById(env, owner, targetId);
    if (!folder) return;
    const taken = await takenSlugs(env, owner);
    const reclaimed = await reclaimOwnRetiredSlug(env, owner, "folder", folder.id);
    const slug = reclaimed ?? (await allocateOwnerSlug(folder.name, "folder", null, taken));
    try {
      await insertInheritedPublication(
        env,
        owner,
        "folder",
        folder.id,
        slug,
        await inheritAllowDownload(env, owner, folder.parent_id),
      );
      return;
    } catch (error) {
      if (!(error instanceof PublicationError) || error.status !== 409 || attempt === 7) {
        throw error;
      }
    }
  }
}

export async function dropOrphanedInherited(
  env: Env,
  owner: string,
  targetType: ShareTargetType,
  targetId: string,
): Promise<void> {
  if (!hostedMode(env)) return;
  const pub = await findPublication(env, owner, targetType, targetId);
  if (pub?.source !== "inherited") return;
  if (await targetCoveredByPublishedFolder(env, owner, targetType, targetId)) return;
  const ts = now();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO hosted_retired_slugs (owner, slug, target_type, target_id, retired_at)
       SELECT owner, slug, target_type, target_id, ?
       FROM hosted_publications
       WHERE owner = ? AND target_type = ? AND target_id = ? AND source = 'inherited'
       ON CONFLICT(owner, slug) DO UPDATE SET retired_at = excluded.retired_at`,
    ).bind(ts, owner, targetType, targetId),
    env.DB.prepare(
      `DELETE FROM hosted_publications
       WHERE owner = ? AND target_type = ? AND target_id = ? AND source = 'inherited'`,
    ).bind(owner, targetType, targetId),
  ]);
}

export async function dropOrphanedInheritedSubtree(
  env: Env,
  owner: string,
  folderId: string,
): Promise<void> {
  if (!hostedMode(env)) return;
  await env.DB.batch(dropOrphanedSubtreeStatements(env, owner, folderId));
}

export async function publishedCoveringFolderNames(
  env: Env,
  owner: string,
  targetType: ShareTargetType,
  targetId: string,
): Promise<string[]> {
  if (!hostedMode(env)) return [];
  let folderId: string | null = null;
  if (targetType === "file") {
    const file = await filesRepo.findById(env, owner, targetId);
    folderId = file?.folder_id ?? null;
  } else {
    const folder = await foldersRepo.findById(env, owner, targetId);
    folderId = folder?.parent_id ?? null;
  }
  if (!folderId) return [];
  const chain = await foldersRepo.ancestorChain(env, owner, folderId);
  const names: string[] = [];
  for (const id of chain) {
    const pub = await findPublication(env, owner, "folder", id);
    if (pub?.source !== "direct") continue;
    const folder = await foldersRepo.findById(env, owner, id);
    if (folder) names.push(folder.name);
  }
  return names;
}

export async function assertMayCreateInFolder(
  env: Env,
  owner: string,
  folderId: string | null,
  kind: FileKind,
): Promise<void> {
  if (!folderId) return;
  if (!(await folderHasPublishedAncestor(env, owner, folderId))) return;
  await assertFileEligible(env, owner, kind);
}

export interface DestinationAccess {
  access: "private" | "share" | "public";
  /** Nearest folder in the destination chain that grants the access. */
  grant: EffectiveVisibility["visibilityGrant"];
}

/** Effective access granted by a destination folder and its ancestors.
 *  Public overrides Share, matching `loadShareAccess` for visitors. */
export async function loadDestinationAccess(
  env: Env,
  owner: string,
  targetFolderId: string | null,
): Promise<DestinationAccess> {
  if (!hostedMode(env) || !targetFolderId) return { access: "private", grant: null };
  const chain = await foldersRepo.ancestorChain(env, owner, targetFolderId);
  if (chain.length === 0) return { access: "private", grant: null };
  const nowMs = Date.now();
  const [publications, shares, folders] = await Promise.all([
    env.DB.prepare(
      `SELECT target_id, source FROM hosted_publications
       WHERE owner = ? AND target_type = 'folder'
         AND target_id IN (SELECT value FROM json_each(?))`,
    )
      .bind(owner, JSON.stringify(chain))
      .all<{ target_id: string; source: string }>(),
    sharesRepo.listActiveForTargets(env, owner, "folder", chain, nowMs),
    foldersRepo.listByIds(env, owner, chain),
  ]);
  const direct = new Set(
    (publications.results ?? [])
      .filter((row) => row.source === "direct")
      .map((row) => row.target_id),
  );
  const shared = new Set(shares.map((row) => row.target_id));
  const folderById = new Map(folders.map((folder) => [folder.id, folder]));
  const grantFor = (id: string) => ({
    folderId: id,
    folderName: folderById.get(id)?.name ?? "Folder",
  });
  // `ancestorChain` is nearest-first. Check the whole chain for Public
  // before falling back to the nearest Share grant.
  for (const id of chain) {
    if (direct.has(id)) return { access: "public", grant: grantFor(id) };
  }
  for (const id of chain) {
    if (shared.has(id)) return { access: "share", grant: grantFor(id) };
  }
  return { access: "private", grant: null };
}

export async function destinationWouldExpose(
  env: Env,
  owner: string,
  targetFolderId: string | null,
): Promise<boolean> {
  return (await loadDestinationAccess(env, owner, targetFolderId)).access !== "private";
}

const ACCESS_LEVEL = { private: 0, share: 1, public: 2 } as const;

export async function moveWouldWidenAccess(
  env: Env,
  owner: string,
  items: Array<{ type: ShareTargetType; id: string }>,
  targetFolderId: string | null,
): Promise<boolean> {
  const destination = await loadDestinationAccess(env, owner, targetFolderId);
  if (destination.access === "private") return false;
  const targetLevel = ACCESS_LEVEL[destination.access];
  const folderRows = await foldersRepo.listForOwner(env, owner);
  const folderById = new Map(folderRows.map((folder) => [folder.id, folder]));
  const scope: Array<{ type: ShareTargetType; id: string; parentId: string | null }> = [];
  for (const item of items) {
    scope.push({
      ...item,
      parentId:
        item.type === "folder"
          ? (folderById.get(item.id)?.parent_id ?? null)
          : ((await filesRepo.findById(env, owner, item.id))?.folder_id ?? null),
    });
    if (item.type !== "folder") continue;
    const { folders, files } = await loadLiveSubtree(env, owner, item.id);
    for (const folder of folders) {
      if (folder.id !== item.id) {
        scope.push({ type: "folder", id: folder.id, parentId: folder.parent_id });
      }
    }
    for (const file of files) {
      scope.push({ type: "file", id: file.id, parentId: file.folder_id });
    }
  }
  const visibility = await loadEffectiveVisibility(env, owner, scope, folderRows);
  for (const entry of visibility.values()) {
    if (ACCESS_LEVEL[entry.visibility] < targetLevel) return true;
  }
  return false;
}

export interface EffectiveVisibility {
  visibility: "private" | "share" | "public";
  visibilityGrant: { folderId: string; folderName: string } | null;
}

export interface MoveShareConflict extends PublicationConflict {
  linkCount: number;
}

export async function listMoveShareConflicts(
  env: Env,
  owner: string,
  items: Array<{ type: ShareTargetType; id: string }>,
): Promise<MoveShareConflict[]> {
  const folderNames = new Map<string, string>();
  const fileNames = new Map<string, string>();
  const scopeFolders = new Set<string>();
  const scopeFiles = new Set<string>();
  for (const item of items) {
    if (item.type === "file") {
      const file = await filesRepo.findById(env, owner, item.id);
      if (file) {
        scopeFiles.add(file.id);
        fileNames.set(file.id, file.name);
      }
      continue;
    }

    const root = await foldersRepo.findById(env, owner, item.id);
    if (root) folderNames.set(root.id, root.name);
    const subtree = await loadLiveSubtree(env, owner, item.id);
    for (const folder of subtree.folders) {
      scopeFolders.add(folder.id);
      folderNames.set(folder.id, folder.name);
    }
    for (const file of subtree.files) {
      scopeFiles.add(file.id);
      fileNames.set(file.id, file.name);
    }
  }
  if (scopeFolders.size === 0 && scopeFiles.size === 0) return [];

  const scopeKeys = JSON.stringify([
    ...[...scopeFolders].map((id) => `folder:${id}`),
    ...[...scopeFiles].map((id) => `file:${id}`),
  ]);
  const rows = await env.DB.prepare(
    `SELECT target_type, target_id, COUNT(*) AS link_count
     FROM shares
     WHERE owner = ? AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at > ?)
       AND target_type || ':' || target_id IN (
         SELECT value FROM json_each(?)
       )
     GROUP BY target_type, target_id
     ORDER BY target_type, target_id`,
  )
    .bind(owner, Date.now(), scopeKeys)
    .all<{ target_type: ShareTargetType; target_id: string; link_count: number }>();
  return (rows.results ?? []).flatMap((row) => {
    const name =
      row.target_type === "folder" ? folderNames.get(row.target_id) : fileNames.get(row.target_id);
    if (!name) return [];
    return [
      {
        targetType: row.target_type,
        targetId: row.target_id,
        name,
        access: "share" as const,
        linkCount: row.link_count,
      },
    ];
  });
}

export async function loadEffectiveVisibility(
  env: Env,
  owner: string,
  items: Array<{ type: ShareTargetType; id: string; parentId: string | null }>,
  folderRows?: FolderRow[],
): Promise<Map<string, EffectiveVisibility>> {
  const result = new Map<string, EffectiveVisibility>();
  const privateState: EffectiveVisibility = { visibility: "private", visibilityGrant: null };
  if (!hostedMode(env) || items.length === 0) {
    for (const item of items) result.set(`${item.type}:${item.id}`, privateState);
    return result;
  }

  const folders = folderRows ?? (await foldersRepo.listForOwner(env, owner));
  const folderById = new Map(folders.map((folder) => [folder.id, folder]));
  const publicationKeys = new Set<string>();
  for (const item of items) {
    publicationKeys.add(`${item.type}:${item.id}`);
    let parentId = item.parentId;
    const seen = new Set<string>();
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId);
      publicationKeys.add(`folder:${parentId}`);
      parentId = folderById.get(parentId)?.parent_id ?? null;
    }
  }
  const publicationKeyList = JSON.stringify([...publicationKeys]);
  const [publications, shares] = await Promise.all([
    env.DB.prepare(
      `SELECT target_type, target_id, source
       FROM hosted_publications
       WHERE owner = ? AND target_type || ':' || target_id IN (
         SELECT value FROM json_each(?)
       )`,
    )
      .bind(owner, publicationKeyList)
      .all<{ target_type: ShareTargetType; target_id: string; source: string }>(),
    env.DB.prepare(
      `SELECT target_type, target_id, COUNT(*) AS count
       FROM shares
       WHERE owner = ? AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > ?)
         AND target_type || ':' || target_id IN (
           SELECT value FROM json_each(?)
         )
       GROUP BY target_type, target_id`,
    )
      .bind(owner, Date.now(), publicationKeyList)
      .all<{ target_type: ShareTargetType; target_id: string; count: number }>(),
  ]);
  const publicationByTarget = new Map(
    (publications.results ?? []).map((publication) => [
      `${publication.target_type}:${publication.target_id}`,
      publication,
    ]),
  );
  const shareCountByTarget = new Map(
    (shares.results ?? []).map((share) => [`${share.target_type}:${share.target_id}`, share.count]),
  );

  for (const item of items) {
    const publication = publicationByTarget.get(`${item.type}:${item.id}`);
    if (publication?.source === "direct") {
      result.set(`${item.type}:${item.id}`, { visibility: "public", visibilityGrant: null });
      continue;
    }

    let parentId = item.parentId;
    const seen = new Set<string>();
    let publicGrant: EffectiveVisibility["visibilityGrant"] = null;
    let shareGrant: EffectiveVisibility["visibilityGrant"] = null;
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId);
      const parent = folderById.get(parentId);
      if (!parent) break;
      if (!publicGrant && publicationByTarget.get(`folder:${parentId}`)?.source === "direct") {
        publicGrant = { folderId: parent.id, folderName: parent.name };
      }
      if (!shareGrant && (shareCountByTarget.get(`folder:${parentId}`) ?? 0) > 0) {
        shareGrant = { folderId: parent.id, folderName: parent.name };
      }
      if (publicGrant && shareGrant) break;
      parentId = parent.parent_id;
    }

    if (publicGrant) {
      result.set(`${item.type}:${item.id}`, { visibility: "public", visibilityGrant: publicGrant });
    } else if ((shareCountByTarget.get(`${item.type}:${item.id}`) ?? 0) > 0) {
      result.set(`${item.type}:${item.id}`, { visibility: "share", visibilityGrant: null });
    } else if (shareGrant) {
      result.set(`${item.type}:${item.id}`, { visibility: "share", visibilityGrant: shareGrant });
    } else {
      result.set(`${item.type}:${item.id}`, privateState);
    }
  }
  return result;
}

export async function assertMoveEligible(
  env: Env,
  owner: string,
  items: Array<{ type: ShareTargetType; id: string }>,
  targetFolderId: string | null,
): Promise<void> {
  if (!(await destinationWouldExpose(env, owner, targetFolderId))) return;
  for (const item of items) {
    if (item.type === "folder") {
      await assertSubtreeEligible(env, owner, item.id);
    } else {
      const file = await filesRepo.findById(env, owner, item.id);
      if (file) await assertFileEligible(env, owner, file.kind);
    }
  }
}

export async function restoreWouldWidenAccess(
  env: Env,
  owner: string,
  items: Array<{ type: ShareTargetType; id: string }>,
  parents: ReadonlyMap<string, string | null>,
): Promise<boolean> {
  if (!hostedMode(env)) return false;
  const restoredFolders = await foldersRestoredWith(env, owner, items);
  for (const item of items) {
    if (
      !(await restoreDestinationIsPublic(env, owner, parents.get(item.id) ?? null, restoredFolders))
    ) {
      continue;
    }
    const publication = await findPublication(env, owner, item.type, item.id);
    if (publication?.source !== "direct") return true;
  }
  return false;
}

export async function assertRestoreEligible(
  env: Env,
  owner: string,
  items: Array<{ type: ShareTargetType; id: string }>,
  files: ReadonlyMap<string, FileRow>,
  parents: ReadonlyMap<string, string | null>,
): Promise<void> {
  if (!hostedMode(env)) return;
  const restoredFolders = await foldersRestoredWith(env, owner, items);
  for (const item of items) {
    const exposedByDestination = await restoreDestinationIsPublic(
      env,
      owner,
      parents.get(item.id) ?? null,
      restoredFolders,
    );
    const directlyPublished =
      (await findPublication(env, owner, item.type, item.id))?.source === "direct";

    if (item.type === "file") {
      if (!exposedByDestination && !directlyPublished) continue;
      const file = files.get(item.id);
      if (file) await assertFileEligible(env, owner, file.kind);
      continue;
    }

    let subtreePublished = directlyPublished;
    if (!exposedByDestination && !subtreePublished) {
      const grant = await env.DB.prepare(
        `WITH RECURSIVE tree(id) AS (
           SELECT id FROM folders WHERE id = ? AND owner = ?
           UNION ALL
           SELECT f.id FROM folders f JOIN tree ON f.parent_id = tree.id
           WHERE f.owner = ?
         )
         SELECT EXISTS (
           SELECT 1 FROM hosted_publications p
           WHERE p.owner = ? AND p.source = 'direct'
             AND (
               (p.target_type = 'folder' AND p.target_id IN (SELECT id FROM tree))
               OR (p.target_type = 'file' AND p.target_id IN (
                 SELECT id FROM files WHERE owner = ? AND folder_id IN (SELECT id FROM tree)
               ))
             )
         ) AS granted`,
      )
        .bind(item.id, owner, owner, owner, owner)
        .first<{ granted: number }>();
      subtreePublished = grant?.granted === 1;
    }
    if (!exposedByDestination && !subtreePublished) continue;

    const allowed = await publishableKinds(env, owner);
    const descendants = await env.DB.prepare(
      `WITH RECURSIVE tree(id) AS (
         SELECT id FROM folders WHERE id = ? AND owner = ?
         UNION ALL
         SELECT f.id FROM folders f JOIN tree ON f.parent_id = tree.id
         WHERE f.owner = ?
       )
       SELECT kind FROM files
       WHERE owner = ? AND folder_id IN (SELECT id FROM tree)
         AND (deleted_at IS NULL OR trashed_via = ?)`,
    )
      .bind(item.id, owner, owner, owner, item.id)
      .all<{ kind: FileKind }>();
    for (const descendant of descendants.results ?? []) {
      if (!allowed.has(descendant.kind)) {
        throw new PublicationError(403, "This folder contains items that cannot be published.");
      }
    }
  }
}

async function foldersRestoredWith(
  env: Env,
  owner: string,
  items: Array<{ type: ShareTargetType; id: string }>,
): Promise<Set<string>> {
  const roots = items.filter((item) => item.type === "folder").map((item) => item.id);
  if (roots.length === 0) return new Set();
  const descendants = await env.DB.prepare(
    `SELECT id FROM folders
     WHERE owner = ? AND (
       id IN (SELECT value FROM json_each(?))
       OR trashed_via IN (SELECT value FROM json_each(?))
     )`,
  )
    .bind(owner, JSON.stringify(roots), JSON.stringify(roots))
    .all<{ id: string }>();
  return new Set((descendants.results ?? []).map((folder) => folder.id));
}

async function restoreDestinationIsPublic(
  env: Env,
  owner: string,
  folderId: string | null,
  restoredFolders: ReadonlySet<string>,
): Promise<boolean> {
  let current = folderId;
  const seen = new Set<string>();
  while (current && !seen.has(current)) {
    seen.add(current);
    const folder = await foldersRepo.findByIdIncludingTrashed(env, owner, current);
    if (!folder || (folder.deleted_at !== null && !restoredFolders.has(current))) return false;
    const publication = await findPublication(env, owner, "folder", current);
    if (publication?.source === "direct") return true;
    current = folder.parent_id;
  }
  return false;
}

export async function applyMoveInheritance(
  env: Env,
  owner: string,
  items: Array<{ type: ShareTargetType; id: string }>,
): Promise<void> {
  if (!hostedMode(env)) return;
  for (const item of items) {
    if (item.type === "folder") {
      await inheritNewTarget(env, owner, "folder", item.id);
      const folder = await foldersRepo.findById(env, owner, item.id);
      if (!folder) continue;
      const pub = await findPublication(env, owner, "folder", item.id);
      const folderDirect = pub?.source === "direct";
      const covered = await targetCoveredByPublishedFolder(env, owner, "folder", item.id);
      if (folderDirect || covered) {
        let allow = !pub || pub.allow_download === true || pub.allow_download === 1;
        if (!folderDirect && covered) {
          allow = await inheritAllowDownload(env, owner, folder.parent_id);
          await env.DB.prepare(
            `UPDATE hosted_publications SET allow_download = ?, updated_at = ?
             WHERE owner = ? AND target_type = 'folder' AND target_id = ?
               AND source = 'inherited' AND allow_download <> ?`,
          )
            .bind(allow ? 1 : 0, now(), owner, item.id, allow ? 1 : 0)
            .run();
        }
        await inheritDescendants(env, owner, item.id, allow);
        if (folderDirect) {
          await syncDownloadStatement(env, owner, item.id).run();
        } else if (covered) {
          const chain = await foldersRepo.ancestorChain(env, owner, folder.parent_id ?? "");
          for (const ancestor of chain) {
            const ancestorPub = await findPublication(env, owner, "folder", ancestor);
            if (ancestorPub?.source === "direct") {
              await syncDownloadStatement(env, owner, ancestor).run();
              break;
            }
          }
        }
      } else {
        await dropOrphanedInheritedSubtree(env, owner, item.id);
      }
    } else {
      await inheritNewTarget(env, owner, "file", item.id);
      await dropOrphanedInherited(env, owner, "file", item.id);
      const file = await filesRepo.findById(env, owner, item.id);
      if (file && (await targetCoveredByPublishedFolder(env, owner, "file", item.id))) {
        const allow = (await inheritAllowDownload(env, owner, file.folder_id)) ? 1 : 0;
        await env.DB.prepare(
          `UPDATE hosted_publications SET allow_download = ?, updated_at = ?
           WHERE owner = ? AND target_type = 'file' AND target_id = ?
             AND source = 'inherited' AND allow_download <> ?`,
        )
          .bind(allow, now(), owner, item.id, allow)
          .run();
      }
    }
  }
}
