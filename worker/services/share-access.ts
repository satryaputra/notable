// Effective access for a file or folder: direct grants plus ancestor
// folder shares. Private is only truthful when neither applies.

import * as filesRepo from "../db/repos/files";
import * as foldersRepo from "../db/repos/folders";
import * as sharesRepo from "../db/repos/shares";
import type { Env, SharePublic, ShareTargetType } from "../types";
import { isShareActive, rowToSharePublic } from "../types";
import { findPublication, type PublicationPublic, publicationPublic } from "./publication";
import { targetCoveredByPublishedFolder } from "./publication-inherit";

export interface InheritedGrant {
  folderId: string;
  folderName: string;
}

export interface ShareAccessState {
  tokens: SharePublic[];
  access: "private" | "share" | "public";
  inherited: InheritedGrant[];
  canMakePrivate: boolean;
  publication: PublicationPublic | null;
}

export async function loadShareAccess(
  env: Env,
  owner: string,
  targetType: ShareTargetType,
  targetId: string,
): Promise<ShareAccessState | null> {
  const ancestorIds = await ancestorFolderIds(env, owner, targetType, targetId);
  if (ancestorIds === null) return null;

  const rows = await sharesRepo.listForTarget(env, owner, targetType, targetId);
  const nowMs = Date.now();
  const tokens = rows.filter((r) => !r.revoked_at).map((r) => rowToSharePublic(r));
  const inherited = await inheritedFromAncestors(env, owner, ancestorIds, nowMs);
  const hasDirect = rows.some((r) => isShareActive(r, nowMs));
  const storedPublication = await findPublication(env, owner, targetType, targetId);
  const inheritedPublic = await targetCoveredByPublishedFolder(env, owner, targetType, targetId);
  const publicationRow =
    storedPublication?.source === "inherited" && !inheritedPublic ? null : storedPublication;
  const publication = publicationRow ? await publicationPublic(env, owner, publicationRow) : null;
  const access =
    publication || inheritedPublic
      ? "public"
      : hasDirect || inherited.length > 0
        ? "share"
        : "private";
  return {
    tokens,
    access,
    inherited,
    canMakePrivate: inherited.length === 0 && !inheritedPublic,
    publication,
  };
}

async function ancestorFolderIds(
  env: Env,
  owner: string,
  targetType: ShareTargetType,
  targetId: string,
): Promise<string[] | null> {
  if (targetType === "file") {
    const file = await filesRepo.findById(env, owner, targetId);
    if (!file) return null;
    if (!file.folder_id) return [];
    return await foldersRepo.ancestorChain(env, owner, file.folder_id);
  }
  const folder = await foldersRepo.findById(env, owner, targetId);
  if (!folder) return null;
  if (!folder.parent_id) return [];
  return await foldersRepo.ancestorChain(env, owner, folder.parent_id);
}

async function inheritedFromAncestors(
  env: Env,
  owner: string,
  ancestorIds: string[],
  nowMs: number,
): Promise<InheritedGrant[]> {
  if (ancestorIds.length === 0) return [];

  // Two independent reads: active ancestor grants, then folder names.
  // Keep this at a pair of batched queries so a deep nest cannot fan
  // out one D1 round-trip per ancestor.
  const [shareRows, folders] = await Promise.all([
    sharesRepo.listActiveForTargets(env, owner, "folder", ancestorIds, nowMs),
    foldersRepo.listByIds(env, owner, ancestorIds),
  ]);
  const activeFolderIds = new Set(shareRows.map((row) => row.target_id));
  const foldersById = new Map(folders.map((folder) => [folder.id, folder]));
  const inherited: InheritedGrant[] = [];
  for (const folderId of ancestorIds) {
    if (!activeFolderIds.has(folderId)) continue;
    const folder = foldersById.get(folderId);
    if (!folder) continue;
    inherited.push({ folderId: folder.id, folderName: folder.name });
  }
  return inherited;
}
