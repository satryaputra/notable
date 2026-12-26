// Faithful pre-migration workspace seeding for D1 upgrade rehearsals.
//
// The current Worker's schema includes columns added by later migrations
// (notably `files.committed_key` from 0020), so it cannot author rows against
// an early historical schema. These helpers write only columns that existed in
// migrations 0000-0004 (and remain valid through 0005); the tests then apply
// the real migration chain before starting the current Worker on the upgraded
// database. R2 blobs are written through the Worker's own API after the schema
// upgrade, preserving real object keys and read paths.

import { pbkdf2Sync, randomBytes } from "node:crypto";

/** Matches `worker/passwords.ts` (PBKDF2-SHA-256, 100k iterations, base64url). */
export function legacyPasswordHash(password: string): string {
  const salt = randomBytes(16);
  const derived = pbkdf2Sync(password, salt, 100_000, 32, "sha256");
  return `pbkdf2$sha256$100000$${Buffer.from(salt).toString("base64url")}$${Buffer.from(derived).toString("base64url")}`;
}

/** Canonical pre-0020 notes blob (`scenes/<id>.json`). */
export function legacyNotesBlob(source: string): string {
  return JSON.stringify({ kind: "notes", format: "markdown-v1", source });
}

export interface LegacyUser {
  id: string;
  email: string;
  passwordHash: string;
  isAdmin: boolean;
}

export interface LegacyFolder {
  id: string;
  owner: string;
  parentId: string | null;
  name: string;
  deletedAt?: number | null;
  trashedVia?: string | null;
  starredAt?: number | null;
  icon?: string | null;
  color?: string | null;
  description?: string | null;
  status?: string | null;
  pinnedAt?: number | null;
}

export interface LegacyFile {
  id: string;
  owner: string;
  folderId: string | null;
  name: string;
  kind: string;
  sizeBytes: number;
  mime?: string | null;
  deletedAt?: number | null;
  trashedVia?: string | null;
  starredAt?: number | null;
}

export interface LegacyTag {
  id: string;
  owner: string;
  name: string;
}

export interface LegacyTagging {
  tagId: string;
  targetType: "file" | "folder";
  targetId: string;
  owner: string;
}

export interface LegacyShare {
  token: string;
  owner: string;
  targetType: "file" | "folder";
  targetId: string;
  permission: "read" | "write";
  allowDownload: boolean;
  label: string;
  expiresAt: number | null;
  revokedAt: number | null;
  lastAccessedAt?: number | null;
}

export interface LegacyWorkspace {
  users: LegacyUser[];
  folders: LegacyFolder[];
  files: LegacyFile[];
  tags?: LegacyTag[];
  taggings?: LegacyTagging[];
  shares: LegacyShare[];
}

function quote(value: string | null): string {
  return value === null ? "NULL" : `'${value.replaceAll("'", "''")}'`;
}

function nullableNumber(value: number | null | undefined): string {
  return value === null || value === undefined ? "NULL" : String(value);
}

/** Insert rows using only columns available in migrations 0000-0004. */
export function seedLegacyWorkspace(
  sql: (command: string) => unknown,
  workspace: LegacyWorkspace,
  ts = Date.now(),
): void {
  for (const user of workspace.users) {
    sql(
      `INSERT INTO users (id, email, password_hash, first_name, last_name, is_admin, disabled, created_at, updated_at, last_login_at) VALUES (${quote(user.id)}, ${quote(user.email)}, ${quote(user.passwordHash)}, 'Legacy', 'Owner', ${user.isAdmin ? 1 : 0}, 0, ${ts}, ${ts}, NULL)`,
    );
  }
  for (const folder of workspace.folders) {
    sql(
      `INSERT INTO folders (id, owner, parent_id, name, created_at, updated_at, deleted_at, trashed_via, starred_at, icon, color, description, status, pinned_at) VALUES (${quote(folder.id)}, ${quote(folder.owner)}, ${quote(folder.parentId)}, ${quote(folder.name)}, ${ts}, ${ts}, ${nullableNumber(folder.deletedAt)}, ${quote(folder.trashedVia ?? null)}, ${nullableNumber(folder.starredAt)}, ${quote(folder.icon ?? null)}, ${quote(folder.color ?? null)}, ${quote(folder.description ?? null)}, ${quote(folder.status ?? null)}, ${nullableNumber(folder.pinnedAt)})`,
    );
  }
  for (const file of workspace.files) {
    sql(
      `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES (${quote(file.id)}, ${quote(file.owner)}, ${quote(file.folderId)}, ${quote(file.name)}, ${quote(file.kind)}, 1, ${file.sizeBytes}, ${quote(file.mime ?? null)}, 0, 0, ${ts}, ${ts}, ${nullableNumber(file.deletedAt)}, ${quote(file.trashedVia ?? null)}, ${nullableNumber(file.starredAt)})`,
    );
  }
  for (const tag of workspace.tags ?? []) {
    sql(
      `INSERT INTO tags (id, owner, name, created_at) VALUES (${quote(tag.id)}, ${quote(tag.owner)}, ${quote(tag.name)}, ${ts})`,
    );
  }
  for (const tagging of workspace.taggings ?? []) {
    sql(
      `INSERT INTO taggings (tag_id, target_type, target_id, owner, created_at) VALUES (${quote(tagging.tagId)}, ${quote(tagging.targetType)}, ${quote(tagging.targetId)}, ${quote(tagging.owner)}, ${ts})`,
    );
  }
  for (const share of workspace.shares) {
    sql(
      `INSERT INTO shares (token, owner, target_type, target_id, permission, allow_download, label, created_at, expires_at, revoked_at, last_accessed_at) VALUES (${quote(share.token)}, ${quote(share.owner)}, ${quote(share.targetType)}, ${quote(share.targetId)}, ${quote(share.permission)}, ${share.allowDownload ? 1 : 0}, ${quote(share.label)}, ${ts - 120_000}, ${nullableNumber(share.expiresAt)}, ${nullableNumber(share.revokedAt)}, ${nullableNumber(share.lastAccessedAt)})`,
    );
  }
}
