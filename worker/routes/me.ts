// Authenticated /api/me + /api/me/password.

import { Hono } from "hono";
import { changeOwnPassword } from "../auth";
import * as usersRepo from "../db/repos/users";
import { resolveDeploymentConfig } from "../deployment";
import { workspaceFileCapabilities } from "../hosted-file-policy";
import { hostedOnboardingState } from "../hosted-onboarding";
import { errorResponse, jsonResponse } from "../lib/responses";
import { requireSession } from "../middleware/auth";
import { parseJson } from "../middleware/body";
import { requireSelfHostedLocalAuth } from "../middleware/deployment";
import type { AppEnv } from "../middleware/types";
import { QuotaError, workspaceUsage } from "../services/quota";

const r = new Hono<AppEnv>();

r.get("/", requireSession, async (c) => {
  const session = c.get("session");
  // Re-read the user row so the SPA always sees up-to-date first/last
  // names and admin flags after a profile change. validateSession
  // already touched this row once for authz; the second read is a
  // single primary-key lookup.
  const row = await usersRepo.findById(c.env, session.userId);
  if (!row) return errorResponse(401, "not authenticated");
  const deployment = resolveDeploymentConfig(c.env);
  const hosted =
    deployment.ok && deployment.config.mode === "hosted"
      ? await hostedOnboardingState(c.env, row.id, {
          githubId: "",
          githubLogin: session.githubLogin ?? null,
          avatarUrl: session.avatarUrl ?? null,
        })
      : {
          username: null,
          onboardingComplete: true,
          suggestedUsername: null,
          avatarUrl: null,
          githubLogin: null,
        };
  const capabilities = await workspaceFileCapabilities(c.env, row.id);
  let usage: Awaited<ReturnType<typeof workspaceUsage>>;
  try {
    usage = await workspaceUsage(c.env, row.id);
  } catch (error) {
    if (error instanceof QuotaError) return errorResponse(error.status, error.message);
    throw error;
  }
  return jsonResponse({
    id: row.id,
    email: row.email,
    firstName: row.first_name,
    lastName: row.last_name,
    isAdmin: row.is_admin,
    expiresAt: session.expiresAt,
    capabilities,
    ...hosted,
    ...(usage ? { usage } : {}),
  });
});

interface ChangePasswordBody {
  currentPassword?: string;
  newPassword?: string;
}

r.post("/password", requireSelfHostedLocalAuth, requireSession, async (c) => {
  const session = c.get("session");
  const body = await parseJson<ChangePasswordBody>(c);
  if (body instanceof Response) return body;
  const result = await changeOwnPassword(
    c.env,
    session.userId,
    body.currentPassword || "",
    body.newPassword || "",
  );
  if (result.ok) return jsonResponse({ ok: true });
  if (result.reason === "hosted_mode") {
    return errorResponse(403, "local authentication is disabled in hosted mode");
  }
  if (result.reason === "weak") {
    return errorResponse(400, "new password must be at least 8 characters");
  }
  if (result.reason === "invalid_current") {
    return errorResponse(401, "current password incorrect");
  }
  return errorResponse(500, "could not change password");
});

export default r;
