// D1-backed throttles for hosted registration and username checks.

import { now } from "./lib/util";
import type { Env } from "./types";

export const HOSTED_REGISTRATION_LIMIT = 5;
export const HOSTED_REGISTRATION_WINDOW_MS = 10 * 60 * 1000;
export const HOSTED_NAME_CHECK_LIMIT = 30;
export const HOSTED_NAME_CHECK_WINDOW_MS = 60 * 1000;
export const HOSTED_WRITE_LIMIT = 80;
export const HOSTED_WRITE_WINDOW_MS = 60 * 1000;

export function hostedClientIp(req: Request): string {
  const connecting = req.headers.get("cf-connecting-ip")?.trim();
  if (connecting) return connecting;
  const forwarded = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || "unknown";
}

export async function consumeHostedRateLimit(
  env: Env,
  key: string,
  limit: number,
  windowMs: number,
): Promise<boolean> {
  if (limit < 1) return false;
  const ts = now();
  // One conditional upsert: D1 serializes this statement, so concurrent
  // consumers cannot all observe a stale count. RETURNING is empty when
  // the current window is already exhausted.
  const consumed = await env.DB.prepare(
    `INSERT INTO hosted_rate_limits (key, window_start, count) VALUES (?, ?, 1)
     ON CONFLICT(key) DO UPDATE SET
       window_start = CASE
         WHEN ? - hosted_rate_limits.window_start >= ? THEN ?
         ELSE hosted_rate_limits.window_start
       END,
       count = CASE
         WHEN ? - hosted_rate_limits.window_start >= ? THEN 1
         ELSE hosted_rate_limits.count + 1
       END
     WHERE ? - hosted_rate_limits.window_start >= ?
        OR hosted_rate_limits.count < ?
     RETURNING count`,
  )
    .bind(key, ts, ts, windowMs, ts, ts, windowMs, ts, windowMs, limit)
    .first<{ count: number }>();
  return consumed !== null;
}
