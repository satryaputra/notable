// Authenticated /api/me + /api/me/password.

import { Hono } from "hono";
import { changeOwnPassword } from "../auth";
import * as usersRepo from "../db/repos/users";
import { resolveDeploymentConfig } from "../deployment";
import { recoverHostedAccount, requestHostedAccountDeletion } from "../hosted-account";
import { workspaceFileCapabilities } from "../hosted-file-policy";
import { hostedOnboardingState } from "../hosted-onboarding";
import { errorResponse, jsonResponse } from "../lib/responses";
import { requireHostedRecoverySession, requireSession } from "../middleware/auth";
import { parseJson } from "../middleware/body";
import { requireSelfHostedLocalAuth } from "../middleware/deployment";
import type { AppEnv } from "../middleware/types";
import { QuotaError, workspaceUsage } from "../services/quota";

const r = new Hono<AppEnv>();

r.post("/deletion", requireSession, async (c) => {
  const body = await parseJson<{ confirm?: boolean }>(c);
  if (body instanceof Response) return body;
  if (body.confirm !== true) return errorResponse(400, "account deletion confirmation required");
  const session = c.get("session");
  try {
    const deletion = await requestHostedAccountDeletion(c.env, session.userId);
    return jsonResponse(deletion, { status: 202 });
  } catch (error) {
    if (error instanceof Error && error.message === "owner_protected") {
      return errorResponse(403, "the hosted Owner account cannot be deleted");
    }
    if (error instanceof Error && error.message === "user_not_found") {
      return errorResponse(404, "user not found");
    }
    if (error instanceof Error && error.message === "hosted_mode_required") {
      return errorResponse(403, "hosted account deletion is unavailable");
    }
    if (error instanceof Error && error.message === "owner_identity_unconfigured") {
      return errorResponse(503, "hosted Owner identity is not configured");
    }
    if (error instanceof Error && error.message === "cleanup_started") {
      return errorResponse(409, "permanent account cleanup has started");
    }
    throw error;
  }
});

r.post("/deletion/recover", requireHostedRecoverySession, async (c) => {
  const session = c.get("session");
  try {
    await recoverHostedAccount(c.env, session.userId);
    const user = await usersRepo.findById(c.env, session.userId);
    return jsonResponse({ ok: true, suspended: user?.disabled ?? true });
  } catch (error) {
    if (error instanceof Error && error.message === "hosted_mode_required") {
      return errorResponse(403, "hosted account recovery is unavailable");
    }
    if (error instanceof Error && error.message === "deletion_not_pending") {
      return errorResponse(409, "no pending account deletion");
    }
    if (
      error instanceof Error &&
      (error.message === "cleanup_started" || error.message === "recovery_expired")
    ) {
      return errorResponse(409, "account recovery window has ended");
    }
    throw error;
  }
});

r.get("/", requireSession, async (c) => {
  const session = c.get("session");
  // Re-read the row for current profile names. Session authorization
  // already reloaded the account and resolved its deployment-specific role.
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
    isAdmin: session.isAdmin,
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
