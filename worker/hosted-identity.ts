// Hosted identity linking interface for issue #19.
//
// #18 authenticates already-linked identities. #19 calls
// `linkHostedWorkspaceIdentity` to bind the verified Owner (and later
// members) onto an existing D1 user. Linking never matches by email,
// GitHub login, username or first-login order.
//
// Fail closed:
//   * OWNER_GITHUB_ID must match the sole admin workspace user.
//   * Collisions on clerk_user_id, github_id or user_id abort with no write.
//   * Re-linking the same triple is idempotent.

import * as identitiesRepo from "./db/repos/hosted-identities";
import * as usersRepo from "./db/repos/users";
import { resolveDeploymentConfig } from "./deployment";
import { now } from "./lib/util";
import type { Env } from "./types";

export interface VerifiedGithubIdentity {
  clerkUserId: string;
  githubId: string;
  githubLogin: string | null;
}

export interface LinkHostedIdentityInput {
  userId: string;
  clerkUserId: string;
  githubId: string;
  githubLogin?: string | null;
}

export type LinkHostedIdentityFailure =
  | "invalid"
  | "user_missing"
  | "owner_mismatch"
  | "ambiguous_owner"
  | "collision";

export type LinkHostedIdentityResult =
  | { ok: true; userId: string; created: boolean }
  | { ok: false; reason: LinkHostedIdentityFailure };

const GITHUB_ID = /^[0-9]+$/;
const CLERK_USER_ID = /^user_[A-Za-z0-9]+$/;

export function isGithubProvider(provider: string): boolean {
  return provider === "oauth_github" || provider === "github";
}

export async function resolveOwnerUserId(
  env: Env,
): Promise<
  { ok: true; userId: string } | { ok: false; reason: "ambiguous_owner" | "user_missing" }
> {
  const admins = (await usersRepo.listAllAdmin(env)).filter((row) => row.is_admin);
  if (admins.length === 0) return { ok: false, reason: "user_missing" };
  if (admins.length !== 1) return { ok: false, reason: "ambiguous_owner" };
  return { ok: true, userId: admins[0].id };
}

export async function linkHostedWorkspaceIdentity(
  env: Env,
  input: LinkHostedIdentityInput,
): Promise<LinkHostedIdentityResult> {
  const userId = input.userId.trim();
  const clerkUserId = input.clerkUserId.trim();
  const githubId = input.githubId.trim();
  const githubLogin = input.githubLogin?.trim() || null;
  if (!userId || !CLERK_USER_ID.test(clerkUserId) || !GITHUB_ID.test(githubId)) {
    return { ok: false, reason: "invalid" };
  }

  const user = await usersRepo.findById(env, userId);
  if (!user) return { ok: false, reason: "user_missing" };

  const deployment = resolveDeploymentConfig(env);
  const ownerGithubId =
    deployment.ok && deployment.config.mode === "hosted" ? deployment.config.ownerGithubId : null;

  if (ownerGithubId && githubId === ownerGithubId) {
    const owner = await resolveOwnerUserId(env);
    if (!owner.ok) return { ok: false, reason: owner.reason };
    if (owner.userId !== userId || !user.is_admin) {
      return { ok: false, reason: "owner_mismatch" };
    }
  } else if (ownerGithubId && user.is_admin) {
    return { ok: false, reason: "owner_mismatch" };
  }

  const [byUser, byClerk, byGithub] = await Promise.all([
    identitiesRepo.findByUserId(env, userId),
    identitiesRepo.findByClerkUserId(env, clerkUserId),
    identitiesRepo.findByGithubId(env, githubId),
  ]);

  if (byUser || byClerk || byGithub) {
    const same =
      byUser &&
      byClerk &&
      byGithub &&
      byUser.user_id === userId &&
      byUser.clerk_user_id === clerkUserId &&
      byUser.github_id === githubId &&
      byClerk.user_id === userId &&
      byGithub.user_id === userId;
    if (same) {
      if (githubLogin && byUser.github_login !== githubLogin) {
        await identitiesRepo.updateLogin(env, userId, githubLogin, now());
      }
      return { ok: true, userId, created: false };
    }
    return { ok: false, reason: "collision" };
  }

  const ts = now();
  try {
    await identitiesRepo.insert(env, {
      user_id: userId,
      clerk_user_id: clerkUserId,
      github_id: githubId,
      github_login: githubLogin,
      created_at: ts,
      updated_at: ts,
    });
  } catch {
    return { ok: false, reason: "collision" };
  }
  return { ok: true, userId, created: true };
}
