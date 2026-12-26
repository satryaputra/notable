// Hosted public profile projection. Usernames resolve to a live public
// identity; missing, retired, incomplete, disabled and hidden accounts
// share one unavailable result. Owner `/` uses the permanent GitHub ID.

import * as identitiesRepo from "./db/repos/hosted-identities";
import * as reservedNamesRepo from "./db/repos/hosted-reserved-names";
import * as usernamesRepo from "./db/repos/hosted-usernames";
import { resolveDeploymentConfig } from "./deployment";
import { hostedAccountIsActive } from "./hosted-account";
import {
  renderMarkdownToHtml,
  rewriteMarkdownAttachmentUrls,
  rewriteNoteAttachmentUrl,
} from "./hosted-note-html";
import { hostedUsernameForUser } from "./hosted-onboarding";
import { loadPublicCanvasProjection, type PublicWhiteboardPayload } from "./hosted-public-canvas";
import {
  isOwnerOnlyPublicationKind,
  ownerMayPublishKind,
  publicFileKindMayBeServed,
  publishedFileMayBeServed,
} from "./hosted-publication-eligibility";
import { normalizeHostedUsername, validateHostedUsername } from "./hosted-username";
import { loadNotePublicationSource } from "./services/note-publication-source";
import { publishableKinds } from "./services/publication-inherit";
import { readManifest } from "./services/static-site";
import type { Env, FileKind } from "./types";

export const PUBLIC_UNAVAILABLE = "This page is unavailable";

export type PublicProfileView = "grid" | "list";

export interface PublicProfileItem {
  type: "file" | "folder";
  id: string;
  name: string;
  slug: string;
  kind: string;
  sizeBytes: number | null;
  itemCount: number | null;
  updatedAt: number;
  hasThumb: boolean;
  thumbUpdatedAt: number;
}

export interface PublicProfile {
  username: string;
  githubId: string;
  avatarUrl: string;
  canonicalPath: string;
  items: PublicProfileItem[];
}

export interface PublicBreadcrumb {
  name: string;
  slug: string;
}

export interface PublicPublishedItem {
  username: string;
  githubId: string;
  avatarUrl: string;
  slug: string;
  name: string;
  type: "file" | "folder";
  kind: string;
  canonicalPath: string;
  allowDownload: boolean;
  updatedAt: number;
  markdownHtml: string | null;
  markdownSource: string | null;
  whiteboard: PublicWhiteboardPayload | null;
  diagramXml: string | null;
  fileId: string | null;
  breadcrumbs: PublicBreadcrumb[];
  items: PublicProfileItem[];
  parentPath: string | null;
  mime: string | null;
  sizeBytes: number | null;
  siteEntry: string | null;
}

export interface PublicProfileOwner {
  userId: string;
  username: string;
  githubId: string;
}

const APP_PATHS = new Set([
  "account",
  "account-recovery",
  "admin",
  "api",
  "assets",
  "dashboard",
  "drawio",
  "f",
  "favicon.svg",
  "favicon",
  "files",
  "folders",
  "inbox",
  "invite",
  "login",
  "onboarding",
  "projects",
  "public-sites",
  "recent",
  "recents",
  "s",
  "settings",
  "share",
  "shared",
  "shares",
  "sites",
  "starred",
  "tags",
  "trash",
  "users",
]);

export function githubAvatarUrl(githubId: string): string {
  return `https://avatars.githubusercontent.com/u/${encodeURIComponent(githubId)}`;
}

export function parseProfileView(raw: string | null): PublicProfileView {
  return raw === "list" ? "list" : "grid";
}

export function hostedPublicPath(
  pathname: string,
): { username: string | null; slug: string | null } | null {
  if (pathname === "/") return { username: null, slug: null };
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length === 0 || parts.length > 2) return null;
  const first = parts[0] ?? "";
  if (APP_PATHS.has(first) || first.includes(".")) return null;
  const username = normalizeHostedUsername(first);
  if (parts.length === 1) {
    if (username === "satryaputra") return { username, slug: null };
    const parsed = validateHostedUsername(username);
    if (!parsed.ok) return null;
    return { username: parsed.username, slug: null };
  }
  const slug = parts[1] ?? "";
  if (!slug || slug.includes(".")) return null;
  if (username === "satryaputra") return { username, slug };
  const parsed = validateHostedUsername(username);
  if (!parsed.ok) return null;
  return { username: parsed.username, slug };
}

export async function resolvePublicProfileOwner(
  env: Env,
  username: string | null,
): Promise<PublicProfileOwner | null> {
  const deployment = resolveDeploymentConfig(env);
  if (!deployment.ok || deployment.config.mode !== "hosted") return null;

  let userId: string | null = null;
  let resolvedName: string | null = null;

  if (username === null) {
    const ownerGithubId = deployment.config.ownerGithubId;
    if (!ownerGithubId) return null;
    const identity = await identitiesRepo.findByGithubId(env, ownerGithubId);
    if (!identity) return null;
    userId = identity.user_id;
    resolvedName = (await hostedUsernameForUser(env, userId)) ?? "satryaputra";
  } else if (username === "satryaputra") {
    const reserved = await reservedNamesRepo.findByName(env, "satryaputra");
    if (!reserved) return null;
    const ownerGithubId = deployment.config.ownerGithubId;
    const identity = await identitiesRepo.findByUserId(env, reserved.user_id);
    if (!identity || (ownerGithubId && identity.github_id !== ownerGithubId)) return null;
    userId = reserved.user_id;
    resolvedName = "satryaputra";
  } else {
    const reserved = await reservedNamesRepo.findByName(env, username);
    if (reserved) {
      userId = reserved.user_id;
      resolvedName = reserved.name;
    } else {
      const claim = await usernamesRepo.findByName(env, username);
      if (!claim || claim.retired_at || !claim.user_id) return null;
      userId = claim.user_id;
      resolvedName = claim.name;
    }
  }

  if (!userId || !resolvedName) return null;
  if (!(await hostedAccountIsActive(env, userId))) return null;
  const claimed = await hostedUsernameForUser(env, userId);
  if (!claimed || claimed !== resolvedName) return null;
  const identity = await identitiesRepo.findByUserId(env, userId);
  if (!identity) return null;
  return { userId, username: resolvedName, githubId: identity.github_id };
}

interface PublicationRow {
  target_type: "file" | "folder";
  target_id: string;
  slug: string;
  source: "direct" | "inherited";
  allow_download: number;
  public_pin: number | null;
  public_position: number | null;
}

interface FileRowLite {
  id: string;
  committed_key: string | null;
  name: string;
  kind: string;
  mime: string | null;
  size_bytes: number;
  updated_at: number;
  has_thumb: number;
  thumb_updated_at: number;
  folder_id: string | null;
  deleted_at: number | null;
}

interface FolderRowLite {
  id: string;
  name: string;
  parent_id: string | null;
  updated_at: number;
  deleted_at: number | null;
}

function jsonIds(ids: readonly string[]): string {
  return JSON.stringify(ids);
}

async function livePublications(env: Env, owner: string): Promise<PublicationRow[]> {
  const result = await env.DB.prepare(
    `SELECT target_type, target_id, slug, source, allow_download, public_pin, public_position
     FROM hosted_publications WHERE owner = ?`,
  )
    .bind(owner)
    .all<PublicationRow>();
  const pubs = result.results ?? [];
  if (!pubs.some((pub) => pub.target_type === "file" && pub.source === "inherited")) return pubs;
  const allowed = await publishableKinds(env, owner);
  const ineligible = await env.DB.prepare(
    `SELECT id FROM files
     WHERE owner = ? AND kind NOT IN (SELECT value FROM json_each(?))`,
  )
    .bind(owner, JSON.stringify([...allowed]))
    .all<{ id: string }>();
  const hidden = new Set((ineligible.results ?? []).map((row) => row.id));
  if (hidden.size === 0) return pubs;
  return pubs.filter(
    (pub) =>
      !(pub.target_type === "file" && pub.source === "inherited" && hidden.has(pub.target_id)),
  );
}

async function loadFilesByIds(
  env: Env,
  owner: string,
  ids: readonly string[],
): Promise<FileRowLite[]> {
  if (ids.length === 0) return [];
  const result = await env.DB.prepare(
    `SELECT id, committed_key, name, kind, mime, size_bytes, updated_at, has_thumb, thumb_updated_at, folder_id, deleted_at
     FROM files WHERE owner = ? AND id IN (SELECT value FROM json_each(?))`,
  )
    .bind(owner, jsonIds(ids))
    .all<FileRowLite>();
  return result.results ?? [];
}

async function loadOwnerFolders(env: Env, owner: string): Promise<FolderRowLite[]> {
  const result = await env.DB.prepare(
    `SELECT id, name, parent_id, updated_at, deleted_at FROM folders WHERE owner = ?`,
  )
    .bind(owner)
    .all<FolderRowLite>();
  return result.results ?? [];
}

async function loadFile(env: Env, id: string, owner: string): Promise<FileRowLite | null> {
  return (
    (await env.DB.prepare(
      `SELECT id, committed_key, name, kind, mime, size_bytes, updated_at, has_thumb, thumb_updated_at, folder_id, deleted_at
       FROM files WHERE id = ? AND owner = ?`,
    )
      .bind(id, owner)
      .first<FileRowLite>()) ?? null
  );
}

// Count only children that the public listing actually shows: authorized
// publication rows with a live, eligible file or folder. Ineligible Owner-only
// kinds and unpublished rows must neither appear nor inflate folder counts.
function visibleChildCounts(
  pubs: PublicationRow[],
  filesById: Map<string, FileRowLite>,
  foldersById: Map<string, FolderRowLite>,
  publishedFolderIds: Set<string>,
  ownerMayPublishOwnerOnlyKinds: boolean,
): { files: Map<string, number>; folders: Map<string, number> } {
  const fileCounts = new Map<string, number>();
  const folderCounts = new Map<string, number>();
  for (const pub of pubs) {
    if (pub.target_type === "folder") {
      const folder = foldersById.get(pub.target_id);
      if (!folder || folder.deleted_at != null || !folder.parent_id) continue;
      if (!publicationAuthorizes(pub, folder.parent_id, publishedFolderIds, foldersById)) continue;
      folderCounts.set(folder.parent_id, (folderCounts.get(folder.parent_id) ?? 0) + 1);
      continue;
    }
    const file = filesById.get(pub.target_id);
    if (!file || file.deleted_at != null || !file.folder_id) continue;
    if (!publicFileKindMayBeServed(file.kind, ownerMayPublishOwnerOnlyKinds)) continue;
    if (!publicationAuthorizes(pub, file.folder_id, publishedFolderIds, foldersById)) continue;
    fileCounts.set(file.folder_id, (fileCounts.get(file.folder_id) ?? 0) + 1);
  }
  return { files: fileCounts, folders: folderCounts };
}

function liveDirectPublishedFolderIds(
  pubs: PublicationRow[],
  foldersById: Map<string, FolderRowLite>,
): Set<string> {
  const ids = new Set<string>();
  for (const pub of pubs) {
    if (pub.target_type !== "folder" || pub.source !== "direct") continue;
    const folder = foldersById.get(pub.target_id);
    if (folder && folder.deleted_at == null) ids.add(folder.id);
  }
  return ids;
}

function publicationAuthorizes(
  pub: PublicationRow,
  parentFolderId: string | null,
  directPublishedFolderIds: Set<string>,
  foldersById: Map<string, FolderRowLite>,
): boolean {
  if (pub.source === "direct") return true;
  if (pub.source === "inherited") {
    return hasPublishedAncestor(parentFolderId, directPublishedFolderIds, foldersById);
  }
  return false;
}

function visibleBreadcrumbs(
  username: string,
  parentFolderId: string | null,
  pubs: PublicationRow[],
  foldersById: Map<string, FolderRowLite>,
  publishedFolderIds: Set<string>,
): PublicBreadcrumb[] {
  const crumbs: PublicBreadcrumb[] = [];
  let current = parentFolderId;
  const seen = new Set<string>();
  while (current) {
    if (seen.has(current)) break;
    seen.add(current);
    const folder = foldersById.get(current);
    if (!folder || folder.deleted_at != null) break;
    const pub = pubs.find((row) => row.target_type === "folder" && row.target_id === current);
    if (!pub || !publicationAuthorizes(pub, folder.parent_id, publishedFolderIds, foldersById)) {
      break;
    }
    crumbs.push({ name: folder.name, slug: pub.slug });
    current = folder.parent_id;
  }
  crumbs.reverse();
  void username;
  return crumbs;
}

function folderListingItems(
  folderId: string,
  pubs: PublicationRow[],
  filesById: Map<string, FileRowLite>,
  foldersById: Map<string, FolderRowLite>,
  publishedFolderIds: Set<string>,
  ownerMayPublishOwnerOnlyKinds: boolean,
  counts: { files: Map<string, number>; folders: Map<string, number> },
): PublicProfileItem[] {
  const items: Array<PublicProfileItem & { pin: number | null; position: number | null }> = [];
  for (const pub of pubs) {
    if (pub.target_type === "folder") {
      const folder = foldersById.get(pub.target_id);
      if (!folder || folder.deleted_at != null || folder.parent_id !== folderId) continue;
      if (!publicationAuthorizes(pub, folder.parent_id, publishedFolderIds, foldersById)) continue;
      items.push({
        type: "folder",
        id: folder.id,
        name: folder.name,
        slug: pub.slug,
        kind: "folder",
        sizeBytes: null,
        itemCount: (counts.files.get(folder.id) ?? 0) + (counts.folders.get(folder.id) ?? 0),
        updatedAt: folder.updated_at,
        hasThumb: false,
        thumbUpdatedAt: 0,
        pin: pub.public_pin,
        position: pub.public_position,
      });
      continue;
    }
    const file = filesById.get(pub.target_id);
    if (!file || file.deleted_at != null || file.folder_id !== folderId) continue;
    if (!publicFileKindMayBeServed(file.kind, ownerMayPublishOwnerOnlyKinds)) continue;
    if (!publicationAuthorizes(pub, file.folder_id, publishedFolderIds, foldersById)) continue;
    items.push({
      type: "file",
      id: file.id,
      name: file.name,
      slug: pub.slug,
      kind: file.kind,
      sizeBytes: file.size_bytes,
      itemCount: null,
      updatedAt: file.updated_at,
      hasThumb: Boolean(file.has_thumb),
      thumbUpdatedAt: file.thumb_updated_at,
      pin: pub.public_pin,
      position: pub.public_position,
    });
  }
  return sortPublicItems(items);
}

function hasPublishedAncestor(
  folderId: string | null,
  publishedFolderIds: Set<string>,
  foldersById: Map<string, FolderRowLite>,
): boolean {
  let current = folderId;
  const seen = new Set<string>();
  while (current) {
    if (publishedFolderIds.has(current)) return true;
    if (seen.has(current)) break;
    seen.add(current);
    current = foldersById.get(current)?.parent_id ?? null;
  }
  return false;
}

function sortPublicItems(
  items: Array<PublicProfileItem & { pin: number | null; position: number | null }>,
): PublicProfileItem[] {
  return [...items]
    .sort((a, b) => {
      const aPinned = a.pin != null;
      const bPinned = b.pin != null;
      if (aPinned !== bPinned) return aPinned ? -1 : 1;
      if (aPinned && bPinned && a.pin !== b.pin) return (b.pin ?? 0) - (a.pin ?? 0);
      if (a.position != null || b.position != null) {
        return (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER);
      }
      if (a.type !== b.type) return a.type === "folder" ? -1 : 1;
      return b.updatedAt - a.updatedAt || a.name.localeCompare(b.name);
    })
    .map(({ pin: _pin, position: _position, ...item }) => item);
}

export async function loadPublicProfile(
  env: Env,
  username: string | null,
): Promise<PublicProfile | null> {
  const resolved = await resolvePublicProfileOwner(env, username);
  if (!resolved) return null;
  const pubs = await livePublications(env, resolved.userId);
  const fileIds = pubs.filter((pub) => pub.target_type === "file").map((pub) => pub.target_id);
  const [files, folders] = await Promise.all([
    loadFilesByIds(env, resolved.userId, fileIds),
    loadOwnerFolders(env, resolved.userId),
  ]);
  const filesById = new Map(files.map((file) => [file.id, file]));
  const foldersById = new Map(folders.map((folder) => [folder.id, folder]));
  const publishedFolderIds = liveDirectPublishedFolderIds(pubs, foldersById);
  const hasOwnerOnlyKind = files.some((file) => isOwnerOnlyPublicationKind(file.kind));
  const ownerMayPublishOwnerOnlyKinds =
    !hasOwnerOnlyKind || (await ownerMayPublishKind(env, resolved.userId, "file"));
  const counts = visibleChildCounts(
    pubs,
    filesById,
    foldersById,
    publishedFolderIds,
    ownerMayPublishOwnerOnlyKinds,
  );
  const items: Array<PublicProfileItem & { pin: number | null; position: number | null }> = [];

  for (const pub of pubs) {
    if (pub.target_type === "folder") {
      const folder = foldersById.get(pub.target_id);
      if (!folder || folder.deleted_at != null) continue;
      if (!publicationAuthorizes(pub, folder.parent_id, publishedFolderIds, foldersById)) continue;
      if (hasPublishedAncestor(folder.parent_id, publishedFolderIds, foldersById)) continue;
      items.push({
        type: "folder",
        id: folder.id,
        name: folder.name,
        slug: pub.slug,
        kind: "folder",
        sizeBytes: null,
        itemCount: (counts.files.get(folder.id) ?? 0) + (counts.folders.get(folder.id) ?? 0),
        updatedAt: folder.updated_at,
        hasThumb: false,
        thumbUpdatedAt: 0,
        pin: pub.public_pin,
        position: pub.public_position,
      });
      continue;
    }
    const file = filesById.get(pub.target_id);
    if (!file || file.deleted_at != null) continue;
    if (!publicFileKindMayBeServed(file.kind, ownerMayPublishOwnerOnlyKinds)) continue;
    if (!publicationAuthorizes(pub, file.folder_id, publishedFolderIds, foldersById)) continue;
    if (hasPublishedAncestor(file.folder_id, publishedFolderIds, foldersById)) continue;
    items.push({
      type: "file",
      id: file.id,
      name: file.name,
      slug: pub.slug,
      kind: file.kind,
      sizeBytes: file.size_bytes,
      itemCount: null,
      updatedAt: file.updated_at,
      hasThumb: Boolean(file.has_thumb),
      thumbUpdatedAt: file.thumb_updated_at,
      pin: pub.public_pin,
      position: pub.public_position,
    });
  }

  return {
    username: resolved.username,
    githubId: resolved.githubId,
    avatarUrl: githubAvatarUrl(resolved.githubId),
    canonicalPath: `/${resolved.username}`,
    items: sortPublicItems(items),
  };
}

export async function loadPublicPublishedItem(
  env: Env,
  username: string,
  slug: string,
): Promise<PublicPublishedItem | null> {
  const resolved = await resolvePublicProfileOwner(env, username);
  if (!resolved) return null;
  const pub = await env.DB.prepare(
    `SELECT target_type, target_id, slug, source, allow_download, public_pin, public_position
     FROM hosted_publications WHERE owner = ? AND slug = ?`,
  )
    .bind(resolved.userId, slug)
    .first<PublicationRow>();
  if (!pub) return null;

  const folders = await loadOwnerFolders(env, resolved.userId);
  const foldersById = new Map(folders.map((folder) => [folder.id, folder]));
  const pubs = await livePublications(env, resolved.userId);
  const publishedFolderIds = liveDirectPublishedFolderIds(pubs, foldersById);

  if (pub.target_type === "folder") {
    const folder = foldersById.get(pub.target_id) ?? null;
    if (!folder || folder.deleted_at != null) return null;
    if (!publicationAuthorizes(pub, folder.parent_id, publishedFolderIds, foldersById)) return null;
    const fileIds = pubs.filter((row) => row.target_type === "file").map((row) => row.target_id);
    const files = await loadFilesByIds(env, resolved.userId, fileIds);
    const filesById = new Map(files.map((file) => [file.id, file]));
    const hasOwnerOnlyKind = files.some((file) => isOwnerOnlyPublicationKind(file.kind));
    const ownerMayPublishOwnerOnlyKinds =
      !hasOwnerOnlyKind || (await ownerMayPublishKind(env, resolved.userId, "file"));
    const counts = visibleChildCounts(
      pubs,
      filesById,
      foldersById,
      publishedFolderIds,
      ownerMayPublishOwnerOnlyKinds,
    );
    const breadcrumbs = visibleBreadcrumbs(
      resolved.username,
      folder.parent_id,
      pubs,
      foldersById,
      publishedFolderIds,
    );
    const parent = breadcrumbs.at(-1);
    return {
      username: resolved.username,
      githubId: resolved.githubId,
      avatarUrl: githubAvatarUrl(resolved.githubId),
      slug: pub.slug,
      name: folder.name,
      type: "folder",
      kind: "folder",
      canonicalPath: `/${resolved.username}/${pub.slug}`,
      allowDownload: Boolean(pub.allow_download),
      updatedAt: folder.updated_at,
      markdownHtml: null,
      markdownSource: null,
      whiteboard: null,
      diagramXml: null,
      fileId: null,
      breadcrumbs,
      items: folderListingItems(
        folder.id,
        pubs,
        filesById,
        foldersById,
        publishedFolderIds,
        ownerMayPublishOwnerOnlyKinds,
        counts,
      ),
      parentPath: parent ? `/${resolved.username}/${parent.slug}` : `/${resolved.username}`,
      mime: null,
      sizeBytes: null,
      siteEntry: null,
    };
  }
  const file = await loadFile(env, pub.target_id, resolved.userId);
  if (!file || file.deleted_at != null) return null;
  if (!(await publishedFileMayBeServed(env, resolved.userId, file.kind))) return null;
  if (!publicationAuthorizes(pub, file.folder_id, publishedFolderIds, foldersById)) return null;
  if (
    pub.source === "inherited" &&
    !(await publishableKinds(env, resolved.userId)).has(file.kind as FileKind)
  ) {
    return null;
  }
  // A legacy BlockNote blob has no Markdown projection: refuse publication
  // with a generic 404 instead of showing an empty article. Only Notes get
  // the Markdown guard; other published kinds keep their own projections.
  const note = file.kind === "notes" ? await loadNotePublicationSource(env, file) : null;
  if (note?.state === "unsupported") return null;
  const markdown = note?.state === "markdown" ? note.source : null;
  const canvas = await loadPublicCanvasProjection(env, file.id, file.kind);
  const siteEntry =
    file.kind === "static-site" ? ((await readManifest(env, file.id))?.entry ?? null) : null;
  const attachmentPrefix = `/api/public/${encodeURIComponent(resolved.username)}/notes/${encodeURIComponent(pub.slug)}/attachments`;
  const publicSource = markdown
    ? rewriteMarkdownAttachmentUrls(markdown, file.id, attachmentPrefix)
    : null;
  const breadcrumbs = visibleBreadcrumbs(
    resolved.username,
    file.folder_id,
    pubs,
    foldersById,
    publishedFolderIds,
  );
  const parent = breadcrumbs.at(-1);
  return {
    username: resolved.username,
    githubId: resolved.githubId,
    avatarUrl: githubAvatarUrl(resolved.githubId),
    slug: pub.slug,
    name: file.name,
    type: "file",
    kind: file.kind,
    canonicalPath: `/${resolved.username}/${pub.slug}`,
    allowDownload: Boolean(pub.allow_download),
    updatedAt: file.updated_at,
    markdownSource: publicSource,
    markdownHtml: markdown
      ? renderMarkdownToHtml(markdown, {
          imageUrl: (src) => rewriteNoteAttachmentUrl(file.id, attachmentPrefix, src),
        })
      : null,
    whiteboard: canvas.whiteboard,
    diagramXml: canvas.diagramXml,
    fileId: file.id,
    breadcrumbs,
    items: [],
    parentPath: parent ? `/${resolved.username}/${parent.slug}` : `/${resolved.username}`,
    mime: file.mime,
    sizeBytes: file.size_bytes,
    siteEntry,
  };
}

export async function loadPublicThumbFile(
  env: Env,
  username: string,
  fileId: string,
): Promise<{ id: string } | null> {
  const resolved = await resolvePublicProfileOwner(env, username);
  if (!resolved) return null;
  const file = await loadFile(env, fileId, resolved.userId);
  if (!file || file.deleted_at != null || !file.has_thumb) return null;
  if (!(await publishedFileMayBeServed(env, resolved.userId, file.kind))) return null;

  const folders = await loadOwnerFolders(env, resolved.userId);
  const foldersById = new Map(folders.map((folder) => [folder.id, folder]));
  const pubs = await livePublications(env, resolved.userId);
  const publishedFolderIds = liveDirectPublishedFolderIds(pubs, foldersById);
  const filePub = pubs.find((pub) => pub.target_type === "file" && pub.target_id === file.id);
  if (
    filePub?.source !== "direct" &&
    !(await publishableKinds(env, resolved.userId)).has(file.kind as FileKind)
  ) {
    return null;
  }
  if (filePub && publicationAuthorizes(filePub, file.folder_id, publishedFolderIds, foldersById)) {
    return { id: file.id };
  }
  if (!hasPublishedAncestor(file.folder_id, publishedFolderIds, foldersById)) return null;
  return { id: file.id };
}

export function publicProfileJson(profile: PublicProfile) {
  return {
    username: profile.username,
    avatarUrl: profile.avatarUrl,
    canonicalPath: profile.canonicalPath,
    items: profile.items.map((item) => ({
      type: item.type,
      name: item.name,
      slug: item.slug,
      kind: item.kind,
      sizeBytes: item.sizeBytes,
      itemCount: item.itemCount,
      updatedAt: item.updatedAt,
      previewUrl: item.hasThumb ? `/api/public/${profile.username}/thumbs/${item.id}` : null,
    })),
  };
}
