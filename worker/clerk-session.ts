// Hosted Clerk session verification.
//
// Uses the official Clerk Backend SDK to:
//   1. Verify the session JWT (signature, issuer, authorized party/origin).
//   2. Load the Clerk user and require a verified GitHub external account.
//   3. Resolve that stable GitHub provider ID onto a D1 workspace user.
//
// Registration stays closed in this ticket: an unlinked identity never
// creates a user. Self-hosted requests never enter this module's network
// path because `validateSession` returns to local cookie auth first.

import { createClerkClient, verifyToken } from "@clerk/backend";
import type { Session } from "./auth";
import * as identitiesRepo from "./db/repos/hosted-identities";
import * as usersRepo from "./db/repos/users";
import { resolveDeploymentConfig } from "./deployment";
import { isGithubProvider, resolveOwnerUserId } from "./hosted-identity";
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

// Remember which Clerk session IDs already recorded last_login_at in this
// isolate so later requests on the same signed session skip D1 writes.
const recordedHostedLogins = new Map<string, number>();

function hostedLoginSessionKey(userId: string, sessionId: string): string {
  return `${userId}:${sessionId}`;
}

function pruneRecordedHostedLogins(nowMs: number): void {
  for (const [key, expiresAt] of recordedHostedLogins) {
    if (expiresAt <= nowMs) recordedHostedLogins.delete(key);
  }
}

function shouldRecordHostedLogin(userId: string, sessionId: string): boolean {
  const nowMs = Date.now();
  pruneRecordedHostedLogins(nowMs);
  const key = hostedLoginSessionKey(userId, sessionId);
  const recordedUntil = recordedHostedLogins.get(key);
  return !(recordedUntil && recordedUntil > nowMs);
}

const HOSTED_LOGIN_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function rememberHostedLogin(userId: string, sessionId: string, expiresAt: number): void {
  const nowMs = Date.now();
  recordedHostedLogins.set(
    hostedLoginSessionKey(userId, sessionId),
    Math.max(expiresAt, nowMs + HOSTED_LOGIN_SESSION_TTL_MS),
  );
}

async function recordHostedLoginBestEffort(
  env: Env,
  userId: string,
  sessionId: string,
  expiresAt: number,
): Promise<void> {
  if (!shouldRecordHostedLogin(userId, sessionId)) return;
  try {
    await usersRepo.bumpLastLogin(env, userId);
    rememberHostedLogin(userId, sessionId, expiresAt);
  } catch {
    // Login tracking is best-effort and must not reject a valid session.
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
  verification?: { status?: string } | null;
}

async function loadVerifiedGithubAccount(
  env: Env,
  clerkUserId: string,
): Promise<{ githubId: string; githubLogin: string | null } | null> {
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
    return { githubId: github.providerUserId, githubLogin: github.username };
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
): Promise<{ githubId: string; githubLogin: string | null } | null> {
  const apiUrl = (env.CLERK_API_URL?.trim() || "https://api.clerk.com").replace(/\/$/, "");
  const secret = env.CLERK_SECRET_KEY?.trim();
  if (!secret) return null;
  const response = await workerFetch(`${apiUrl}/v1/users/${encodeURIComponent(clerkUserId)}`, {
    headers: { authorization: `Bearer ${secret}` },
  });
  if (!response.ok) return null;
  const body = (await response.json()) as { external_accounts?: ClerkExternalAccountJson[] };
  const github = (body.external_accounts ?? []).find(
    (account) =>
      isGithubProvider(account.provider ?? "") &&
      account.verification?.status === "verified" &&
      account.provider_user_id,
  );
  if (!github?.provider_user_id) return null;
  return { githubId: github.provider_user_id, githubLogin: github.username ?? null };
}

export type HostedAuthFailure = "unauthenticated" | "unlinked" | "forbidden";

export async function validateHostedSession(
  req: Request,
  env: Env,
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
  try {
    const github = await loadVerifiedGithubAccount(env, clerkUserId);
    if (!github) return { ok: false, reason: "unauthenticated" };
    githubId = github.githubId;
    githubLogin = github.githubLogin;
  } catch {
    return { ok: false, reason: "unauthenticated" };
  }

  const identity = await identitiesRepo.findByClerkUserId(env, clerkUserId);
  if (!identity) {
    // Closed registration: never create a workspace for a new Clerk user.
    return { ok: false, reason: "unlinked" };
  }
  if (identity.github_id !== githubId) return { ok: false, reason: "unauthenticated" };

  const byGithub = await identitiesRepo.findByGithubId(env, githubId);
  if (!byGithub || byGithub.user_id !== identity.user_id) {
    return { ok: false, reason: "unauthenticated" };
  }

  const ownerGithubId = deployment.config.ownerGithubId;
  if (ownerGithubId && githubId === ownerGithubId) {
    const owner = await resolveOwnerUserId(env);
    if (!owner.ok || owner.userId !== identity.user_id) {
      return { ok: false, reason: "forbidden" };
    }
  }

  const row = await usersRepo.findById(env, identity.user_id);
  if (!row || row.disabled) return { ok: false, reason: "unauthenticated" };
  if (row.is_admin && githubId !== ownerGithubId) {
    return { ok: false, reason: "forbidden" };
  }

  if ((identity.github_login ?? null) !== (githubLogin ?? null)) {
    await identitiesRepo.updateLogin(env, identity.user_id, githubLogin, now());
  }
  await recordHostedLoginBestEffort(env, row.id, clerkSessionId || clerkUserId, expiresAt);

  return {
    ok: true,
    session: {
      userId: row.id,
      email: row.email,
      isAdmin: row.is_admin,
      expiresAt,
    },
  };
}
