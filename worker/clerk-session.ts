// Hosted Clerk session verification.
//
// Uses the official Clerk Backend SDK to:
//   1. Verify the session JWT (signature, issuer, authorized party/origin).
//   2. Load the Clerk user and require a verified GitHub external account.
//   3. Resolve that stable GitHub provider ID onto a D1 workspace user.
//
// When registration is open, a verified unlinked GitHub identity becomes a
// regular incomplete member. Closed registration never creates a workspace.
// Self-hosted requests never enter this module's network path because
// `validateSession` returns to local cookie auth first.

import { createClerkClient, verifyToken } from "@clerk/backend";
import type { Session } from "./auth";
import * as identitiesRepo from "./db/repos/hosted-identities";
import * as usersRepo from "./db/repos/users";
import { resolveDeploymentConfig } from "./deployment";
import { isGithubProvider } from "./hosted-identity";
import { registerHostedMember } from "./hosted-onboarding";
import { hostedAccountDeletion } from "./hosted-account";
import {
  consumeHostedRateLimit,
  HOSTED_REGISTRATION_LIMIT,
  HOSTED_REGISTRATION_WINDOW_MS,
  hostedClientIp,
} from "./hosted-rate-limit";
import { now } from "./lib/util";
import type { Env } from "./types";

const SESSION_COOKIE = "__session";

export function hostedClerkConfigured(env: Env): boolean {
  return Boolean(
    env.CLERK_SECRET_KEY?.trim() && env.CLERK_ISSUER?.trim() && env.CLERK_PUBLISHABLE_KEY?.trim(),
  );
}

export function readClerkSessionToken(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (header) {
    const match = /^Bearer\s+(\S+)/i.exec(header.trim());
    if (match?.[1]) return match[1];
  }
  const cookie = req.headers.get("cookie") || "";
  const found = cookie.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`));
  if (!found?.[1]) return null;
  try {
    return decodeURIComponent(found[1]);
  } catch {
    return null;
  }
}

// D1 is authoritative. This bounded cache only avoids repeat round trips.
const recordedHostedLogins = new Set<string>();

async function recordHostedLoginBestEffort(env: Env, userId: string, sid: string) {
  if (!sid) return;
  const key = `${userId}:${sid}`;
  if (recordedHostedLogins.has(key)) return;
  try {
    await identitiesRepo.recordSessionLogin(env, userId, sid, now());
    if (recordedHostedLogins.size >= 1024) {
      const oldest = recordedHostedLogins.values().next();
      if (!oldest.done) recordedHostedLogins.delete(oldest.value);
    }
    recordedHostedLogins.add(key);
  } catch {
    // A tracking failure must not reject a valid session. Retry next request.
  }
}

function normalizePem(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  return value.replace(/\\n/g, "\n");
}

const workerFetch = fetch.bind(globalThis);

interface ClerkExternalAccountJson {
  provider?: string;
  provider_user_id?: string;
  username?: string | null;
  image_url?: string | null;
  verification?: { status?: string } | null;
}

async function loadVerifiedGithubAccount(
  env: Env,
  clerkUserId: string,
): Promise<{ githubId: string; githubLogin: string | null; avatarUrl: string | null } | null> {
  try {
    const clerk = createClerkClient({
      secretKey: env.CLERK_SECRET_KEY,
      apiUrl: env.CLERK_API_URL?.trim() || undefined,
    });
    const user = await clerk.users.getUser(clerkUserId);
    const github = user.externalAccounts.find(
      (account) =>
        isGithubProvider(account.provider) &&
        account.verification?.status === "verified" &&
        account.providerUserId,
    );
    if (!github) return null;
    return {
      githubId: github.providerUserId,
      githubLogin: github.username,
      avatarUrl: github.imageUrl || user.imageUrl || null,
    };
  } catch {
    // @clerk/backend reads unbound `fetch` when NODE_ENV=test, which
    // throws Illegal invocation on Workers. Fall back to a bound fetch
    // against the same Backend API resource the SDK uses.
    return await loadVerifiedGithubAccountOverHttp(env, clerkUserId);
  }
}

async function loadVerifiedGithubAccountOverHttp(
  env: Env,
  clerkUserId: string,
): Promise<{ githubId: string; githubLogin: string | null; avatarUrl: string | null } | null> {
  const apiUrl = (env.CLERK_API_URL?.trim() || "https://api.clerk.com").replace(/\/$/, "");
  const secret = env.CLERK_SECRET_KEY?.trim();
  if (!secret) return null;
  const response = await workerFetch(`${apiUrl}/v1/users/${encodeURIComponent(clerkUserId)}`, {
    headers: { authorization: `Bearer ${secret}` },
  });
  if (!response.ok) return null;
  const body = (await response.json()) as {
    image_url?: string | null;
    external_accounts?: ClerkExternalAccountJson[];
  };
  const github = (body.external_accounts ?? []).find(
    (account) =>
      isGithubProvider(account.provider ?? "") &&
      account.verification?.status === "verified" &&
      account.provider_user_id,
  );
  if (!github?.provider_user_id) return null;
  return {
    githubId: github.provider_user_id,
    githubLogin: github.username ?? null,
    avatarUrl: github.image_url || body.image_url || null,
  };
}

export type HostedAuthFailure = "unauthenticated" | "unlinked" | "forbidden" | "throttled";

export interface HostedSessionOptions {
  /** Only account recovery may authenticate a deletion-pending identity. */
  allowPendingDeletion?: boolean;
  /** Recovery must not clear suspension, but the owner may recover the account. */
  allowSuspended?: boolean;
}

export async function validateHostedSession(
  req: Request,
  env: Env,
  options: HostedSessionOptions = {},
): Promise<{ ok: true; session: Session } | { ok: false; reason: HostedAuthFailure }> {
  const deployment = resolveDeploymentConfig(env);
  if (!deployment.ok || deployment.config.mode !== "hosted" || !deployment.config.hostedOrigin) {
    return { ok: false, reason: "unauthenticated" };
  }
  if (!hostedClerkConfigured(env)) return { ok: false, reason: "unauthenticated" };

  const token = readClerkSessionToken(req);
  if (!token) return { ok: false, reason: "unauthenticated" };

  let clerkUserId = "";
  let expiresAt = 0;
  let clerkSessionId = "";
  try {
    const verified = await verifyToken(token, {
      secretKey: env.CLERK_SECRET_KEY,
      jwtKey: normalizePem(env.CLERK_JWT_KEY),
      issuer: env.CLERK_ISSUER,
      authorizedParties: [deployment.config.hostedOrigin],
      apiUrl: env.CLERK_API_URL?.trim() || undefined,
    });
    clerkUserId = typeof verified.sub === "string" ? verified.sub : "";
    expiresAt = typeof verified.exp === "number" ? verified.exp * 1000 : 0;
    clerkSessionId = typeof verified.sid === "string" ? verified.sid.trim() : "";
  } catch {
    return { ok: false, reason: "unauthenticated" };
  }
  if (!clerkUserId) return { ok: false, reason: "unauthenticated" };

  let githubId = "";
  let githubLogin: string | null = null;
  let avatarUrl: string | null = null;
  try {
    const github = await loadVerifiedGithubAccount(env, clerkUserId);
    if (!github) return { ok: false, reason: "unauthenticated" };
    githubId = github.githubId;
    githubLogin = github.githubLogin;
    avatarUrl = github.avatarUrl;
  } catch {
    return { ok: false, reason: "unauthenticated" };
  }

  let identity = await identitiesRepo.findByClerkUserId(env, clerkUserId);
  if (!identity) {
    if (deployment.config.registrationEnabled && githubId !== deployment.config.ownerGithubId) {
      const allowed = await consumeHostedRateLimit(
        env,
        `register:${hostedClientIp(req)}`,
        HOSTED_REGISTRATION_LIMIT,
        HOSTED_REGISTRATION_WINDOW_MS,
      );
      if (!allowed) return { ok: false, reason: "throttled" };
    }
    const registered = await registerHostedMember(env, {
      clerkUserId,
      githubId,
      githubLogin,
    });
    if (!registered.ok) return { ok: false, reason: "unlinked" };
    identity = await identitiesRepo.findByClerkUserId(env, clerkUserId);
    if (!identity) return { ok: false, reason: "unlinked" };
  }
  if (identity.github_id !== githubId) return { ok: false, reason: "unauthenticated" };

  const byGithub = await identitiesRepo.findByGithubId(env, githubId);
  if (!byGithub || byGithub.user_id !== identity.user_id) {
    return { ok: false, reason: "unauthenticated" };
  }

  const row = await usersRepo.findById(env, identity.user_id);
  if (!row || (row.disabled && !options.allowSuspended)) {
    return { ok: false, reason: "unauthenticated" };
  }
  const deletion = await hostedAccountDeletion(env, row.id);
  if (deletion && !options.allowPendingDeletion) {
    return { ok: false, reason: "unauthenticated" };
  }
  const isOwner = githubId === deployment.config.ownerGithubId;

  if ((identity.github_login ?? null) !== (githubLogin ?? null)) {
    await identitiesRepo.updateLogin(env, identity.user_id, githubLogin, now()).catch(() => {
      // The display handle is optional and never used to authorize a session.
    });
  }
  await recordHostedLoginBestEffort(env, row.id, clerkSessionId);

  return {
    ok: true,
    session: {
      userId: row.id,
      email: row.email,
      isAdmin: isOwner,
      expiresAt,
      githubLogin,
      avatarUrl,
    },
  };
}
