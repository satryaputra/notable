// Hosted public profile projection. Usernames resolve to a live public
// identity; missing, retired, incomplete, disabled and hidden accounts
// share one unavailable result. Owner `/` uses the permanent GitHub ID.

import * as identitiesRepo from "./db/repos/hosted-identities";
import * as reservedNamesRepo from "./db/repos/hosted-reserved-names";
import * as usernamesRepo from "./db/repos/hosted-usernames";
import * as usersRepo from "./db/repos/users";
import { resolveDeploymentConfig } from "./deployment";
import { hostedUsernameForUser } from "./hosted-onboarding";
import { normalizeHostedUsername, validateHostedUsername } from "./hosted-username";
import type { Env } from "./types";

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

export interface PublicPublishedItem {
  username: string;
  githubId: string;
  avatarUrl: string;
  slug: string;
  name: string;
  type: "file" | "folder";
  kind: string;
  canonicalPath: string;
}

const APP_PATHS = new Set([
  "account",
  "admin",
  "api",
  "assets",
  "dashboard",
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

async function resolvePublicUser(
  env: Env,
  username: string | null,
): Promise<{ userId: string; username: string; githubId: string } | null> {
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
  const user = await usersRepo.findById(env, userId);
  if (!user || user.disabled) return null;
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
  public_pin: number | null;
  public_position: number | null;
}

interface FileRowLite {
  id: string;
  name: string;
  kind: string;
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

async function livePublications(env: Env, owner: string): Promise<PublicationRow[]> {
  const result = await env.DB.prepare(
    `SELECT target_type, target_id, slug, source, public_pin, public_position
     FROM hosted_publications WHERE owner = ?`,
  )
    .bind(owner)
    .all<PublicationRow>();
  return result.results ?? [];
}

async function loadFile(env: Env, id: string, owner: string): Promise<FileRowLite | null> {
  return (
    (await env.DB.prepare(
      `SELECT id, name, kind, size_bytes, updated_at, has_thumb, thumb_updated_at, folder_id, deleted_at
       FROM files WHERE id = ? AND owner = ?`,
    )
      .bind(id, owner)
      .first<FileRowLite>()) ?? null
  );
}

async function loadFolder(env: Env, id: string, owner: string): Promise<FolderRowLite | null> {
  return (
    (await env.DB.prepare(
      `SELECT id, name, parent_id, updated_at, deleted_at FROM folders WHERE id = ? AND owner = ?`,
    )
      .bind(id, owner)
      .first<FolderRowLite>()) ?? null
  );
}

async function publishedFolderIds(
  env: Env,
  owner: string,
  pubs: PublicationRow[],
): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const pub of pubs) {
    if (pub.target_type !== "folder") continue;
    const folder = await loadFolder(env, pub.target_id, owner);
    if (folder && folder.deleted_at == null) ids.add(folder.id);
  }
  return ids;
}

async function publicChildCount(env: Env, owner: string, folderId: string): Promise<number> {
  const files = await env.DB.prepare(
    `SELECT COUNT(*) AS count FROM files WHERE owner = ? AND folder_id = ? AND deleted_at IS NULL`,
  )
    .bind(owner, folderId)
    .first<{ count: number }>();
  const folders = await env.DB.prepare(
    `SELECT COUNT(*) AS count FROM folders WHERE owner = ? AND parent_id = ? AND deleted_at IS NULL`,
  )
    .bind(owner, folderId)
    .first<{ count: number }>();
  return (files?.count ?? 0) + (folders?.count ?? 0);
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
  const resolved = await resolvePublicUser(env, username);
  if (!resolved) return null;
  const pubs = await livePublications(env, resolved.userId);
  const folderIds = await publishedFolderIds(env, resolved.userId, pubs);
  const items: Array<PublicProfileItem & { pin: number | null; position: number | null }> = [];

  for (const pub of pubs) {
    if (pub.target_type === "folder") {
      const folder = await loadFolder(env, pub.target_id, resolved.userId);
      if (!folder || folder.deleted_at != null) continue;
      if (folder.parent_id && folderIds.has(folder.parent_id)) continue;
      items.push({
        type: "folder",
        id: folder.id,
        name: folder.name,
        slug: pub.slug,
        kind: "folder",
        sizeBytes: null,
        itemCount: await publicChildCount(env, resolved.userId, folder.id),
        updatedAt: folder.updated_at,
        hasThumb: false,
        thumbUpdatedAt: 0,
        pin: pub.public_pin,
        position: pub.public_position,
      });
      continue;
    }
    const file = await loadFile(env, pub.target_id, resolved.userId);
    if (!file || file.deleted_at != null) continue;
    if (file.folder_id && folderIds.has(file.folder_id)) continue;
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
  const profile = await loadPublicProfile(env, username);
  if (!profile) return null;
  const resolved = await resolvePublicUser(env, username);
  if (!resolved) return null;
  const pub = await env.DB.prepare(
    `SELECT target_type, target_id, slug FROM hosted_publications WHERE owner = ? AND slug = ?`,
  )
    .bind(resolved.userId, slug)
    .first<{ target_type: "file" | "folder"; target_id: string; slug: string }>();
  if (!pub) return null;
  if (pub.target_type === "folder") {
    const folder = await loadFolder(env, pub.target_id, resolved.userId);
    if (!folder || folder.deleted_at != null) return null;
    return {
      username: profile.username,
      githubId: profile.githubId,
      avatarUrl: profile.avatarUrl,
      slug: pub.slug,
      name: folder.name,
      type: "folder",
      kind: "folder",
      canonicalPath: `/${profile.username}/${pub.slug}`,
    };
  }
  const file = await loadFile(env, pub.target_id, resolved.userId);
  if (!file || file.deleted_at != null) return null;
  return {
    username: profile.username,
    githubId: profile.githubId,
    avatarUrl: profile.avatarUrl,
    slug: pub.slug,
    name: file.name,
    type: "file",
    kind: file.kind,
    canonicalPath: `/${profile.username}/${pub.slug}`,
  };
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
