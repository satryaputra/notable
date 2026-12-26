// User repository: pure data access for `users`.
//
// No HTTP, no Response objects, no business rules. Routes/services
// compose these functions to do the higher-level work.

import { asc, eq, sql } from "drizzle-orm";
import { now } from "../../lib/util";
import type { AdminUserRow, Env, HostedAdminUserRow, UserRow } from "../../types";
import { getDb, t } from "../client";

export async function findById(env: Env, id: string): Promise<UserRow | null> {
  const db = getDb(env);
  const row = await db.select().from(t.users).where(eq(t.users.id, id)).get();
  return row ?? null;
}

export async function findByEmail(env: Env, email: string): Promise<UserRow | null> {
  const db = getDb(env);
  const row = await db.select().from(t.users).where(eq(t.users.email, email.toLowerCase())).get();
  return row ?? null;
}

export async function listAdminIds(env: Env): Promise<string[]> {
  const db = getDb(env);
  const rows = await db
    .select({ id: t.users.id })
    .from(t.users)
    .where(eq(t.users.is_admin, true))
    .orderBy(asc(t.users.created_at))
    .all();
  return rows.map((row) => row.id);
}

// `file_count` excludes Trash (it's what the user sees); `storage_bytes`
// includes it (trashed blobs still occupy R2 until purged).
// Correlated subqueries: drizzle renders `${column}` without a table
// prefix inside raw sql, so `${t.users.id}` would resolve to `files.id`
// here. Qualify both sides explicitly.
const fileCountSql = sql<number>`COALESCE((SELECT COUNT(*) FROM files f WHERE f.owner = users.id AND f.deleted_at IS NULL), 0)`;
const storageBytesSql = sql<number>`COALESCE((SELECT SUM(f.size_bytes) FROM files f WHERE f.owner = users.id), 0)`;

// Admin list: every user with their owned-file count and storage use.
export async function listAllAdmin(env: Env): Promise<AdminUserRow[]> {
  const db = getDb(env);
  const rows = await db
    .select({
      id: t.users.id,
      email: t.users.email,
      password_hash: t.users.password_hash,
      first_name: t.users.first_name,
      last_name: t.users.last_name,
      is_admin: t.users.is_admin,
      disabled: t.users.disabled,
      created_at: t.users.created_at,
      updated_at: t.users.updated_at,
      last_login_at: t.users.last_login_at,
      file_count: fileCountSql,
      storage_bytes: storageBytesSql,
    })
    .from(t.users)
    .orderBy(asc(t.users.created_at))
    .all();
  return rows;
}

async function queryHostedAdmin(env: Env, userId?: string): Promise<HostedAdminUserRow[]> {
  const scope = userId ? "AND u.id = ?" : "";
  const statement = env.DB.prepare(
    `WITH file_totals AS (
       SELECT f.owner,
              SUM(CASE WHEN f.deleted_at IS NULL THEN 1 ELSE 0 END) AS file_count,
              COALESCE(SUM(
                f.size_bytes + COALESCE(s.thumb_bytes, 0) + COALESCE(s.attachment_bytes, 0)
              ), 0) AS storage_bytes
       FROM files f
       LEFT JOIN file_storage_bytes s ON s.file_id = f.id
       GROUP BY f.owner
     ),
     publication_totals AS (
       SELECT p.owner, COUNT(*) AS publication_count
       FROM hosted_publications p
       WHERE p.source = 'direct'
         AND (
           (p.target_type = 'file' AND EXISTS (
             SELECT 1 FROM files f
             WHERE f.id = p.target_id AND f.owner = p.owner AND f.deleted_at IS NULL
           ))
           OR
           (p.target_type = 'folder' AND EXISTS (
             SELECT 1 FROM folders f
             WHERE f.id = p.target_id AND f.owner = p.owner AND f.deleted_at IS NULL
           ))
         )
       GROUP BY p.owner
     ),
     reserved_names AS (
       SELECT user_id, MIN(name) AS name
       FROM hosted_reserved_names
       GROUP BY user_id
     )
     SELECT u.id, u.email, u.first_name, u.last_name,
            u.is_admin, u.disabled, u.created_at, u.updated_at, u.last_login_at,
            COALESCE(ft.file_count, 0) AS file_count,
            COALESCE(ft.storage_bytes, 0) AS storage_bytes,
            i.github_id, i.github_login,
            COALESCE(hn.name, rn.name, i.github_login) AS username,
            COALESCE(pt.publication_count, 0) AS publication_count
     FROM users u
     INNER JOIN hosted_identities i ON i.user_id = u.id
     LEFT JOIN hosted_usernames hn ON hn.user_id = u.id AND hn.retired_at IS NULL
     LEFT JOIN reserved_names rn ON rn.user_id = u.id
     LEFT JOIN file_totals ft ON ft.owner = u.id
     LEFT JOIN publication_totals pt ON pt.owner = u.id
     WHERE 1 = 1 ${scope}
     ORDER BY u.created_at ASC`,
  );
  const result = userId
    ? await statement.bind(userId).all<HostedAdminUserRow>()
    : await statement.all<HostedAdminUserRow>();
  return result.results ?? [];
}

export async function listAllHostedAdmin(env: Env): Promise<HostedAdminUserRow[]> {
  return await queryHostedAdmin(env);
}

export async function findByIdHostedAdmin(
  env: Env,
  id: string,
): Promise<HostedAdminUserRow | null> {
  return (await queryHostedAdmin(env, id))[0] ?? null;
}

export async function findByIdAdmin(env: Env, id: string): Promise<AdminUserRow | null> {
  const db = getDb(env);
  const row = await db
    .select({
      id: t.users.id,
      email: t.users.email,
      password_hash: t.users.password_hash,
      first_name: t.users.first_name,
      last_name: t.users.last_name,
      is_admin: t.users.is_admin,
      disabled: t.users.disabled,
      created_at: t.users.created_at,
      updated_at: t.users.updated_at,
      last_login_at: t.users.last_login_at,
      file_count: fileCountSql,
      storage_bytes: storageBytesSql,
    })
    .from(t.users)
    .where(eq(t.users.id, id))
    .get();
  return row ?? null;
}

// Public-facing display name for share pages ("Shared by …"). Never
// exposes the email; returns null when the user is gone or has no name.
export async function displayName(
  env: Env,
  id: string,
): Promise<{ firstName: string; lastName: string } | null> {
  const db = getDb(env);
  const row = await db
    .select({ firstName: t.users.first_name, lastName: t.users.last_name })
    .from(t.users)
    .where(eq(t.users.id, id))
    .get();
  if (!row) return null;
  const firstName = row.firstName.trim();
  const lastName = row.lastName.trim();
  if (!firstName && !lastName) return null;
  return { firstName, lastName };
}

export async function insert(env: Env, row: UserRow): Promise<void> {
  const db = getDb(env);
  await db.insert(t.users).values(row).run();
}

export async function update(env: Env, id: string, patch: Partial<UserRow>): Promise<void> {
  const db = getDb(env);
  await db.update(t.users).set(patch).where(eq(t.users.id, id)).run();
}

export async function bumpLastLogin(env: Env, id: string): Promise<number> {
  const ts = now();
  const db = getDb(env);
  await db.update(t.users).set({ last_login_at: ts }).where(eq(t.users.id, id)).run();
  return ts;
}

export async function deleteById(env: Env, id: string): Promise<void> {
  const db = getDb(env);
  await db.delete(t.users).where(eq(t.users.id, id)).run();
}

export async function existsById(env: Env, id: string): Promise<boolean> {
  const db = getDb(env);
  const row = await db.select({ id: t.users.id }).from(t.users).where(eq(t.users.id, id)).get();
  return !!row;
}
