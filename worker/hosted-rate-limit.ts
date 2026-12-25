// D1-backed throttles for hosted registration and username checks.

import { now } from "./lib/util";
import type { Env } from "./types";

export const HOSTED_REGISTRATION_LIMIT = 5;
export const HOSTED_REGISTRATION_WINDOW_MS = 10 * 60 * 1000;
export const HOSTED_NAME_CHECK_LIMIT = 30;
export const HOSTED_NAME_CHECK_WINDOW_MS = 60 * 1000;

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
  const ts = now();
  const existing = await env.DB.prepare(
    "SELECT window_start, count FROM hosted_rate_limits WHERE key = ?",
  )
    .bind(key)
    .first<{ window_start: number; count: number }>();

  if (!existing || ts - existing.window_start >= windowMs) {
    await env.DB.prepare(
      `INSERT INTO hosted_rate_limits (key, window_start, count) VALUES (?, ?, 1)
       ON CONFLICT(key) DO UPDATE SET window_start = excluded.window_start, count = 1`,
    )
      .bind(key, ts)
      .run();
    return true;
  }
  if (existing.count >= limit) return false;
  await env.DB.prepare("UPDATE hosted_rate_limits SET count = count + 1 WHERE key = ?")
    .bind(key)
    .run();
  return true;
}
