// Auth middleware: requireSession + requireAdmin.
//
// `requireSession` parses the cookie, verifies HMAC + expiry, re-loads
// the user row (so disable/demote/delete take effect immediately) and
// stores the resulting `Session` on the request context.
//
// `requireAdmin` depends on `requireSession`; mount it underneath so
// the session is already on `c.var`.

import type { MiddlewareHandler } from "hono";
import { validateSession } from "../auth";
import { validateHostedSession } from "../clerk-session";
import * as identitiesRepo from "../db/repos/hosted-identities";
import { resolveDeploymentConfig } from "../deployment";
import { hostedUsernameForUser } from "../hosted-onboarding";
import { errorResponse } from "../lib/responses";
import type { AppEnv } from "./types";

function hostedOnboardingPath(pathname: string): boolean {
  return pathname === "/api/me" || pathname.startsWith("/api/usernames");
}

export const requireSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  const deployment = resolveDeploymentConfig(c.env);
  if (deployment.ok && deployment.config.mode === "hosted") {
    const hosted = await validateHostedSession(c.req.raw, c.env);
    if (!hosted.ok) {
      if (hosted.reason === "throttled") {
        return errorResponse(429, "too many registration attempts");
      }
      if (hosted.reason === "unlinked") {
        return errorResponse(403, "registration is closed");
      }
      if (hosted.reason === "forbidden") return errorResponse(403, "forbidden");
      return errorResponse(401, "not authenticated");
    }
    c.set("session", hosted.session);
    if (!hostedOnboardingPath(c.req.path)) {
      const username = await hostedUsernameForUser(c.env, hosted.session.userId);
      if (!username) return errorResponse(403, "username required");
    }
    await next();
    return;
  }

  const session = await validateSession(c.req.raw, c.env);
  if (!session) return errorResponse(401, "not authenticated");
  c.set("session", session);
  await next();
};

export const requireHostedRecoverySession: MiddlewareHandler<AppEnv> = async (c, next) => {
  const deployment = resolveDeploymentConfig(c.env);
  if (!deployment.ok || deployment.config.mode !== "hosted" || deployment.config.preview) {
    return errorResponse(403, "hosted account recovery is unavailable");
  }
  const hosted = await validateHostedSession(c.req.raw, c.env, {
    allowPendingDeletion: true,
    allowSuspended: true,
  });
  if (!hosted.ok) return errorResponse(401, "not authenticated");
  c.set("session", hosted.session);
  await next();
};

export const requireAdmin: MiddlewareHandler<AppEnv> = async (c, next) => {
  const session = c.get("session");
  if (!session) return errorResponse(401, "not authenticated");
  if (!session.isAdmin) return errorResponse(403, "forbidden");
  const deployment = resolveDeploymentConfig(c.env);
  if (deployment.ok && deployment.config.mode === "hosted") {
    const ownerGithubId = deployment.config.ownerGithubId;
    if (!ownerGithubId) return errorResponse(403, "forbidden");
    const identity = await identitiesRepo.findByUserId(c.env, session.userId);
    if (!identity || identity.github_id !== ownerGithubId) {
      return errorResponse(403, "forbidden");
    }
  }
  await next();
};
