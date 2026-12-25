// Hosted identity repository: Clerk subject and GitHub provider ID
// mapped onto the original workspace user. No HTTP and no Clerk I/O.

import { eq } from "drizzle-orm";
import type { Env } from "../../types";
import { getDb, t } from "../client";

export type HostedIdentityRow = typeof t.hostedIdentities.$inferSelect;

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
