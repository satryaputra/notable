// Hosted identity repository: Clerk subject and GitHub provider ID
// mapped onto the original workspace user. No HTTP and no Clerk I/O.

import { eq } from "drizzle-orm";
import type { Env } from "../../types";
import { getDb, t } from "../client";

export type HostedIdentityRow = typeof t.hostedIdentities.$inferSelect;

const LOGIN_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export async function recordSessionLogin(env: Env, userId: string, sid: string, ts: number) {
  // D1 serializes each batch as one transaction. Concurrent requests for the
  // same session cannot both advance the timestamp, even on different isolates.
  // Expired rows are purged in the same transaction so the table stays bounded.
  await env.DB.batch([
    env.DB.prepare("DELETE FROM hosted_login_sessions WHERE expires_at <= ?").bind(ts),
    env.DB.prepare(
      `UPDATE users SET last_login_at = ? WHERE id = ?
       AND (last_login_at IS NULL OR last_login_at < ?)
       AND NOT EXISTS (
         SELECT 1 FROM hosted_login_sessions WHERE user_id = ? AND session_id = ?
       )`,
    ).bind(ts, userId, ts, userId, sid),
    env.DB.prepare(
      "INSERT OR IGNORE INTO hosted_login_sessions (user_id, session_id, expires_at) VALUES (?, ?, ?)",
    ).bind(userId, sid, ts + LOGIN_SESSION_TTL_MS),
  ]);
}

export async function findByClerkUserId(
  env: Env,
  clerkUserId: string,
): Promise<HostedIdentityRow | null> {
  const db = getDb(env);
  const row = await db
    .select()
    .from(t.hostedIdentities)
    .where(eq(t.hostedIdentities.clerk_user_id, clerkUserId))
    .get();
  return row ?? null;
}

export async function findByGithubId(
  env: Env,
  githubId: string,
): Promise<HostedIdentityRow | null> {
  const db = getDb(env);
  const row = await db
    .select()
    .from(t.hostedIdentities)
    .where(eq(t.hostedIdentities.github_id, githubId))
    .get();
  return row ?? null;
}

export async function findByUserId(env: Env, userId: string): Promise<HostedIdentityRow | null> {
  const db = getDb(env);
  const row = await db
    .select()
    .from(t.hostedIdentities)
    .where(eq(t.hostedIdentities.user_id, userId))
    .get();
  return row ?? null;
}

export async function insert(env: Env, row: HostedIdentityRow): Promise<void> {
  const db = getDb(env);
  await db.insert(t.hostedIdentities).values(row).run();
}

export async function updateLogin(
  env: Env,
  userId: string,
  githubLogin: string | null,
  updatedAt: number,
): Promise<void> {
  const db = getDb(env);
  await db
    .update(t.hostedIdentities)
    .set({ github_login: githubLogin, updated_at: updatedAt })
    .where(eq(t.hostedIdentities.user_id, userId))
    .run();
}
