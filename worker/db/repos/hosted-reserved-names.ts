// Reserved hosted public names. The Owner username is stored here so a
// later claim cannot take it. Names are never used as ownership keys.

import { eq } from "drizzle-orm";
import type { Env } from "../../types";
import { getDb, t } from "../client";

export type HostedReservedNameRow = typeof t.hostedReservedNames.$inferSelect;

export async function findByName(env: Env, name: string): Promise<HostedReservedNameRow | null> {
  const db = getDb(env);
  const row = await db
    .select()
    .from(t.hostedReservedNames)
    .where(eq(t.hostedReservedNames.name, name))
    .get();
  return row ?? null;
}

export async function findByUserId(
  env: Env,
  userId: string,
): Promise<HostedReservedNameRow | null> {
  const db = getDb(env);
  const row = await db
    .select()
    .from(t.hostedReservedNames)
    .where(eq(t.hostedReservedNames.user_id, userId))
    .get();
  return row ?? null;
}
