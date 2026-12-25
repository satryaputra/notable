// Hosted identity linking for issue #19.
//
// Bind a configured verified GitHub provider ID and Clerk subject to an
// existing D1 user ID. Linking never matches by email, GitHub login,
// username or first-login order.
//
// Fail closed:
//   * Hosted Owner linking requires DEPLOYMENT_MODE=hosted, closed
//     registration, and OWNER_GITHUB_ID matching the sole admin user.
//   * Collisions on clerk_user_id, github_id, user_id or a reserved
//     public name abort with no write to either account.
//   * Re-linking the same triple is idempotent.

import * as identitiesRepo from "./db/repos/hosted-identities";
import * as reservedNamesRepo from "./db/repos/hosted-reserved-names";
import * as usersRepo from "./db/repos/users";
import { resolveDeploymentConfig } from "./deployment";
import { now } from "./lib/util";
import type { Env } from "./types";

export const OWNER_RESERVED_USERNAME = "satryaputra";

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

export interface LinkHostedOwnerIdentityInput {
  clerkUserId: string;
  githubId: string;
  githubLogin?: string | null;
  userId?: string;
}

export type LinkHostedIdentityFailure =
  | "invalid"
  | "user_missing"
  | "owner_mismatch"
  | "ambiguous_owner"
  | "collision"
  | "not_hosted"
  | "registration_open"
  | "not_migrated";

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
  const adminIds = await usersRepo.listAdminIds(env);
  if (adminIds.length === 0) return { ok: false, reason: "user_missing" };
  if (adminIds.length !== 1) return { ok: false, reason: "ambiguous_owner" };
  const userId = adminIds[0];
  if (!userId) return { ok: false, reason: "user_missing" };
  return { ok: true, userId };
}

function hostedOwnerConfig(
  env: Env,
):
  | { ok: true; ownerGithubId: string }
  | { ok: false; reason: "not_hosted" | "invalid" | "registration_open" } {
  const deployment = resolveDeploymentConfig(env);
  if (!deployment.ok || deployment.config.mode !== "hosted") {
    return { ok: false, reason: "not_hosted" };
  }
  if (deployment.config.registrationEnabled) {
    return { ok: false, reason: "registration_open" };
  }
  const ownerGithubId = deployment.config.ownerGithubId;
  if (!ownerGithubId || !GITHUB_ID.test(ownerGithubId)) {
    return { ok: false, reason: "invalid" };
  }
  return { ok: true, ownerGithubId };
}

async function reservedNameAvailable(
  env: Env,
  userId: string,
): Promise<{ ok: true } | { ok: false; reason: "collision" | "not_migrated" }> {
  try {
    const reserved = await reservedNamesRepo.findByName(env, OWNER_RESERVED_USERNAME);
    if (reserved && reserved.user_id !== userId) return { ok: false, reason: "collision" };
    return { ok: true };
  } catch {
    return { ok: false, reason: "not_migrated" };
  }
}

async function reserveOwnerUsername(env: Env, userId: string): Promise<LinkHostedIdentityResult> {
  const available = await reservedNameAvailable(env, userId);
  if (!available.ok) return available;
  const existing = await reservedNamesRepo.findByName(env, OWNER_RESERVED_USERNAME);
  if (existing) return { ok: true, userId, created: false };
  try {
    await reservedNamesRepo.insert(env, {
      name: OWNER_RESERVED_USERNAME,
      user_id: userId,
      created_at: now(),
    });
  } catch {
    const raced = await reservedNamesRepo.findByName(env, OWNER_RESERVED_USERNAME);
    if (raced?.user_id === userId) return { ok: true, userId, created: false };
    return { ok: false, reason: "collision" };
  }
  return { ok: true, userId, created: true };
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
    const available = await reservedNameAvailable(env, userId);
    if (!available.ok) return available;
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
      if (ownerGithubId && githubId === ownerGithubId) {
        const reserved = await reserveOwnerUsername(env, userId);
        if (!reserved.ok) return reserved;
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

  if (ownerGithubId && githubId === ownerGithubId) {
    const reserved = await reserveOwnerUsername(env, userId);
    if (!reserved.ok) return reserved;
  }
  return { ok: true, userId, created: true };
}

export async function linkHostedOwnerIdentity(
  env: Env,
  input: LinkHostedOwnerIdentityInput,
): Promise<LinkHostedIdentityResult> {
  const hosted = hostedOwnerConfig(env);
  if (!hosted.ok) return hosted;

  const githubId = input.githubId.trim();
  if (githubId !== hosted.ownerGithubId) {
    return { ok: false, reason: "owner_mismatch" };
  }

  const owner = await resolveOwnerUserId(env);
  if (!owner.ok) return { ok: false, reason: owner.reason };

  const requestedUserId = input.userId?.trim();
  if (requestedUserId && requestedUserId !== owner.userId) {
    return { ok: false, reason: "owner_mismatch" };
  }

  return await linkHostedWorkspaceIdentity(env, {
    userId: owner.userId,
    clerkUserId: input.clerkUserId,
    githubId,
    githubLogin: input.githubLogin,
  });
}
