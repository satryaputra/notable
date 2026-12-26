// Hosted username claims. Names stay reserved after retirement.

import { eq } from "drizzle-orm";
import type { Env } from "../../types";
import { getDb, t } from "../client";

export type HostedUsernameRow = typeof t.hostedUsernames.$inferSelect;

export async function findByName(env: Env, name: string): Promise<HostedUsernameRow | null> {
  const db = getDb(env);
  const row = await db
    .select()
    .from(t.hostedUsernames)
    .where(eq(t.hostedUsernames.name, name))
    .get();
  return row ?? null;
}

export async function findByUserId(env: Env, userId: string): Promise<HostedUsernameRow | null> {
  const db = getDb(env);
  const row = await db
    .select()
    .from(t.hostedUsernames)
    .where(eq(t.hostedUsernames.user_id, userId))
    .get();
  return row ?? null;
}

export async function insert(
  env: Env,
  row: { name: string; userId: string; createdAt: number },
): Promise<void> {
  const db = getDb(env);
  await db
    .insert(t.hostedUsernames)
    .values({
      name: row.name,
      user_id: row.userId,
      retired_at: null,
      created_at: row.createdAt,
    })
    .run();
}
