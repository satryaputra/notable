// Hosted username availability and permanent claims.

import { Hono } from "hono";
import { resolveDeploymentConfig } from "../deployment";
import { claimHostedUsername, hostedUsernameAvailability } from "../hosted-onboarding";
import {
  consumeHostedRateLimit,
  HOSTED_NAME_CHECK_LIMIT,
  HOSTED_NAME_CHECK_WINDOW_MS,
  hostedClientIp,
} from "../hosted-rate-limit";
import { errorResponse, jsonResponse } from "../lib/responses";
import { requireSession } from "../middleware/auth";
import { parseJson } from "../middleware/body";
import type { AppEnv } from "../middleware/types";

const r = new Hono<AppEnv>();

r.use("*", async (c, next) => {
  const deployment = resolveDeploymentConfig(c.env);
  if (!deployment.ok || deployment.config.mode !== "hosted") {
    return errorResponse(404, "not found");
  }
  await next();
});

r.use("*", requireSession);

r.get("/availability", async (c) => {
  const session = c.get("session");
  const allowed = await consumeHostedRateLimit(
    c.env,
    `name:${session.userId}:${hostedClientIp(c.req.raw)}`,
    HOSTED_NAME_CHECK_LIMIT,
    HOSTED_NAME_CHECK_WINDOW_MS,
  );
  if (!allowed) return errorResponse(429, "too many username checks");
  const username = c.req.query("username") ?? "";
  const result = await hostedUsernameAvailability(c.env, username, session.userId);
  return jsonResponse(result);
});

r.post("/claim", async (c) => {
  const session = c.get("session");
  const allowed = await consumeHostedRateLimit(
    c.env,
    `claim:${session.userId}:${hostedClientIp(c.req.raw)}`,
    HOSTED_NAME_CHECK_LIMIT,
    HOSTED_NAME_CHECK_WINDOW_MS,
  );
  if (!allowed) return errorResponse(429, "too many username checks");
  const body = await parseJson<{ username?: unknown }>(c);
  if (body instanceof Response) return body;
  if (
    body === null ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    typeof body.username !== "string"
  ) {
    return errorResponse(400, "Use 1–39 letters, numbers, or single hyphens.");
  }
  const result = await claimHostedUsername(c.env, session.userId, body.username);
  if (result.ok) return jsonResponse({ username: result.username });
  if (result.reason === "taken" || result.reason === "retired" || result.reason === "complete") {
    return errorResponse(409, result.message);
  }
  return errorResponse(400, result.message);
});

export default r;
