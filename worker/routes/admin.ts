// Admin-only routes mounted at `/api/admin`.
//
// Two resources: users and invites. Routes here delegate to the repo
// layer for data access and to delete-cascade for user deletion.

import { Hono } from "hono";
import * as identitiesRepo from "../db/repos/hosted-identities";
import * as invitesRepo from "../db/repos/invites";
import * as usersRepo from "../db/repos/users";
import { resolveDeploymentConfig } from "../deployment";
import { requestHostedAccountDeletion } from "../hosted-account";
import { newToken } from "../lib/crypto";
import { errorResponse, jsonResponse } from "../lib/responses";
import { now } from "../lib/util";
import { requireAdmin, requireSession } from "../middleware/auth";
import { parseJson, parseJsonOrEmpty } from "../middleware/body";
import { requireSelfHostedLocalAuth } from "../middleware/deployment";
import type { AppEnv } from "../middleware/types";
import { deleteUserCascade } from "../services/delete-cascade";
import type { UserRow } from "../types";
import { rowToAdminUserPublic, rowToHostedAdminUserPublic, rowToInvitePublic } from "../types";

const r = new Hono<AppEnv>();

r.use("*", requireSession, requireAdmin);

// ─── Users ───────────────────────────────────────────────────────────
r.get("/users", async (c) => {
  const deployment = resolveDeploymentConfig(c.env);
  if (deployment.ok && deployment.config.mode === "hosted") {
    const ownerGithubId = deployment.config.ownerGithubId;
    const rows = await usersRepo.listAllHostedAdmin(c.env);
    return jsonResponse({
      users: rows.map((row) => rowToHostedAdminUserPublic(row, ownerGithubId)),
    });
  }
  const rows = await usersRepo.listAllAdmin(c.env);
  return jsonResponse({ users: rows.map(rowToAdminUserPublic) });
});

interface PatchUserBody {
  isAdmin?: boolean;
  disabled?: boolean;
  firstName?: string;
  lastName?: string;
}

function trimName(s: unknown, max = 80): string {
  if (typeof s !== "string") return "";
  return s.trim().slice(0, max);
}

r.patch("/users/:id", async (c) => {
  const session = c.get("session");
  const targetId = c.req.param("id");
  if (targetId === session.userId) {
    return errorResponse(400, "cannot modify your own admin/disabled status");
  }
  const body = await parseJson<PatchUserBody>(c);
  if (body instanceof Response) return body;

  const deployment = resolveDeploymentConfig(c.env);
  const hostedConfig =
    deployment.ok && deployment.config.mode === "hosted" ? deployment.config : null;
  const targetIdentity = hostedConfig ? await identitiesRepo.findByUserId(c.env, targetId) : null;
  if (hostedConfig && !targetIdentity) return errorResponse(404, "user not found");
  if (hostedConfig && typeof body.isAdmin === "boolean") {
    return errorResponse(403, "hosted roles are fixed by the verified Owner identity");
  }

  const target = await usersRepo.findById(c.env, targetId);
  if (!target) return errorResponse(404, "user not found");
  if (hostedConfig && body.disabled === true) {
    if (targetIdentity?.github_id === hostedConfig.ownerGithubId) {
      return errorResponse(403, "the hosted Owner cannot be suspended");
    }
  }

  const patch: Partial<UserRow> = {};
  if (typeof body.isAdmin === "boolean") {
    patch.is_admin = body.isAdmin;
  }
  if (typeof body.disabled === "boolean") patch.disabled = body.disabled;
  if (typeof body.firstName === "string") patch.first_name = trimName(body.firstName);
  if (typeof body.lastName === "string") patch.last_name = trimName(body.lastName);
  if (Object.keys(patch).length === 0) return errorResponse(400, "no fields to update");
  patch.updated_at = now();

  await usersRepo.update(c.env, targetId, patch);
  if (hostedConfig) {
    const updated = await usersRepo.findByIdHostedAdmin(c.env, targetId);
    if (!updated) return errorResponse(404, "user not found");
    return jsonResponse(rowToHostedAdminUserPublic(updated, hostedConfig.ownerGithubId));
  }
  const updated = await usersRepo.findByIdAdmin(c.env, targetId);
  if (!updated) return errorResponse(404, "user not found");
  return jsonResponse(rowToAdminUserPublic(updated));
});

r.post("/users/:id/deletion", async (c) => {
  const deployment = resolveDeploymentConfig(c.env);
  if (!deployment.ok || deployment.config.mode !== "hosted") {
    return errorResponse(404, "not found");
  }
  const body = await parseJson<{ confirm?: boolean }>(c);
  if (body instanceof Response) return body;
  if (body.confirm !== true) return errorResponse(400, "account deletion confirmation required");
  try {
    const deletion = await requestHostedAccountDeletion(c.env, c.req.param("id"));
    return jsonResponse(deletion, { status: 202 });
  } catch (error) {
    if (error instanceof Error && error.message === "hosted_mode_required") {
      return errorResponse(403, "hosted account deletion is unavailable");
    }
    if (error instanceof Error && error.message === "owner_protected") {
      return errorResponse(400, "the hosted Owner account cannot be deleted");
    }
    if (error instanceof Error && error.message === "user_not_found") {
      return errorResponse(404, "user not found");
    }
    if (error instanceof Error && error.message === "cleanup_started") {
      return errorResponse(409, "permanent account cleanup has started");
    }
    throw error;
  }
});

r.delete("/users/:id", async (c) => {
  const deployment = resolveDeploymentConfig(c.env);
  if (deployment.ok && deployment.config.mode === "hosted") {
    return errorResponse(403, "hosted accounts can be suspended, not deleted by an administrator");
  }
  const session = c.get("session");
  const targetId = c.req.param("id");
  if (targetId === session.userId) {
    return errorResponse(400, "cannot delete yourself");
  }
  const target = await usersRepo.findById(c.env, targetId);
  if (!target) return errorResponse(404, "user not found");
  await deleteUserCascade(c.env, targetId);
  return jsonResponse({ ok: true });
});

// ─── Invites ─────────────────────────────────────────────────────────
r.get("/invites", requireSelfHostedLocalAuth, async (c) => {
  const rows = await invitesRepo.listAllAdmin(c.env);
  const ts = now();
  return jsonResponse({ invites: rows.map((row) => rowToInvitePublic(row, ts)) });
});

interface CreateInviteBody {
  expiresInHours?: number | null;
  note?: string | null;
}

const MAX_INVITE_NOTE = 200;

r.post("/invites", requireSelfHostedLocalAuth, async (c) => {
  const session = c.get("session");
  const body = await parseJsonOrEmpty<CreateInviteBody>(c);

  let expiresAt: number | null = null;
  if (body.expiresInHours !== null && body.expiresInHours !== undefined) {
    const hours = Number(body.expiresInHours);
    if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 365 * 10) {
      return errorResponse(400, "invalid expiresInHours");
    }
    expiresAt = Date.now() + Math.floor(hours * 60 * 60 * 1000);
  }

  // Optional free-form note; blank collapses to null.
  let note: string | null = null;
  if (body.note !== null && body.note !== undefined) {
    if (typeof body.note !== "string") return errorResponse(400, "invalid note");
    const trimmed = body.note.trim();
    if (trimmed.length > MAX_INVITE_NOTE) {
      return errorResponse(400, `note must be at most ${MAX_INVITE_NOTE} characters`);
    }
    note = trimmed || null;
  }

  const token = newToken();
  const ts = now();
  await invitesRepo.insert(c.env, {
    token,
    created_by: session.userId,
    created_at: ts,
    expires_at: expiresAt,
    note,
  });

  // Origin used to construct the share URL. Falls back to the request's
  // Origin header for the rare case where the URL parser couldn't pin
  // it down (e.g. proxied behind a reverse proxy that strips host).
  const origin = new URL(c.req.url).origin || c.req.header("origin") || null;
  const url = origin ? `${origin}/invite/${token}` : `/invite/${token}`;
  return jsonResponse({ token, url, expiresAt, createdAt: ts, note });
});

r.delete("/invites/:token", requireSelfHostedLocalAuth, async (c) => {
  const token = c.req.param("token");
  const meta = await invitesRepo.findRevokeMeta(c.env, token);
  if (!meta) return errorResponse(404, "invite not found");
  if (meta.used_at) return errorResponse(409, "invite already used");
  await invitesRepo.revoke(c.env, token);
  return jsonResponse({ ok: true });
});

export default r;
