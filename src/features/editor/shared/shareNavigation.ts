// Shared folder navigation helpers.
//
// The shared-folder URL carries both the selected folder (`?folder=<id>`)
// and the selected Grid/List view (`?view=grid|list`). File URLs carry the
// same pair so header Back can return to the exact origin folder and view,
// and so reload/direct entry can resolve a safe destination.

import { folderPath } from "@/features/folders/FolderTree";
import type { FolderMeta, FolderSharePayload } from "@/lib/api/client";
import type { CollectionLayout } from "@/lib/explorerPrefs";

export type ShareView = "grid" | "list";

export function parseShareView(value: string | null | undefined): CollectionLayout | null {
  if (value === "list") return "list";
  if (value === "grid" || value === "cards") return "cards";
  return null;
}

export function shareViewParam(layout: CollectionLayout): ShareView {
  return layout === "list" ? "list" : "grid";
}

export function sharedFolderIds(root: FolderMeta, folders: readonly FolderMeta[]): Set<string> {
  return new Set([root.id, ...folders.map((f) => f.id)]);
}

/** A folder reference is usable only when it belongs to the shared subtree. */
export function resolveSharedFolderId(
  folderParam: string | null | undefined,
  root: FolderMeta,
  folders: readonly FolderMeta[],
): string {
  if (!folderParam) return root.id;
  return sharedFolderIds(root, folders).has(folderParam) ? folderParam : root.id;
}

/** Visible breadcrumb trail from the shared root down to `folderId`. */
export function sharedFolderTrail(
  root: FolderMeta,
  folders: readonly FolderMeta[],
  folderId: string,
): FolderMeta[] {
  const safeId = resolveSharedFolderId(folderId, root, folders);
  const byId = new Map<string, FolderMeta>([...folders, root].map((f) => [f.id, f]));
  const path = folderPath([...byId.values()], safeId);
  const start = path.findIndex((f) => f.id === root.id);
  return start >= 0 ? path.slice(start) : [root];
}

export function sharedFolderUrl(
  token: string,
  opts: {
    rootId?: string | null;
    folderId?: string | null;
    layout?: CollectionLayout | null;
  } = {},
): string {
  const params = new URLSearchParams();
  if (opts.folderId && (!opts.rootId || opts.folderId !== opts.rootId)) {
    params.set("folder", opts.folderId);
  }
  if (opts.layout) params.set("view", shareViewParam(opts.layout));
  const query = params.toString();
  return `/share/${encodeURIComponent(token)}${query ? `?${query}` : ""}`;
}

export function sharedFileUrl(
  token: string,
  fileId: string,
  opts: {
    rootId?: string | null;
    folderId?: string | null;
    layout?: CollectionLayout | null;
  } = {},
): string {
  const params = new URLSearchParams();
  if (opts.folderId && (!opts.rootId || opts.folderId !== opts.rootId)) {
    params.set("folder", opts.folderId);
  }
  if (opts.layout) params.set("view", shareViewParam(opts.layout));
  const query = params.toString();
  return `/share/${encodeURIComponent(token)}/files/${encodeURIComponent(fileId)}${query ? `?${query}` : ""}`;
}

/**
 * Resolves which folder header Back should return to.
 *
 * An explicit `folder` reference must be inside the shared subtree; anything
 * else falls back to the shared root. When no reference is present (direct
 * entry / reload / legacy link), use the file's containing folder only if
 * the shared subtree payload authorizes it.
 */
export function resolveSharedReturnFolder(
  payload: Pick<FolderSharePayload, "root" | "folders" | "files"> | null | undefined,
  fileId: string,
  requestedFolderId: string | null | undefined,
): string | null {
  if (!payload) return null;
  const ids = sharedFolderIds(payload.root, payload.folders);
  if (requestedFolderId) {
    return ids.has(requestedFolderId) && requestedFolderId !== payload.root.id
      ? requestedFolderId
      : null;
  }
  const parentId = payload.files.find((f) => f.id === fileId)?.folderId ?? null;
  return parentId && parentId !== payload.root.id && ids.has(parentId) ? parentId : null;
}

export function resolveSharedReturnUrl(
  token: string,
  payload: Pick<FolderSharePayload, "root" | "folders" | "files"> | null | undefined,
  fileId: string,
  requestedFolderId: string | null | undefined,
  requestedView: string | null | undefined,
): string {
  const layout = parseShareView(requestedView);
  const folderId = resolveSharedReturnFolder(payload, fileId, requestedFolderId);
  return sharedFolderUrl(token, {
    folderId,
    rootId: payload?.root.id ?? null,
    layout,
  });
}
