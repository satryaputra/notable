// Hosted registration and username claims.
//
// A new GitHub identity becomes a regular member only when registration
// is open. The Owner GitHub ID never auto-creates a workspace. Username
// claims are permanent and unique across reserved, active and retired names.

import * as identitiesRepo from "./db/repos/hosted-identities";
import * as reservedNamesRepo from "./db/repos/hosted-reserved-names";
import * as usernamesRepo from "./db/repos/hosted-usernames";
import { resolveDeploymentConfig } from "./deployment";
import {
  normalizeHostedUsername,
  suggestedHostedUsername,
  validateHostedUsername,
} from "./hosted-username";
import { newId } from "./lib/crypto";
import { now } from "./lib/util";
import type { Env } from "./types";

const HOSTED_UNUSABLE_PASSWORD = "unusable-hosted-hash";

export interface HostedProfile {
  githubId: string;
  githubLogin: string | null;
  avatarUrl: string | null;
}

export async function hostedUsernameForUser(env: Env, userId: string): Promise<string | null> {
  const reserved = await reservedNamesRepo.findByUserId(env, userId);
  if (reserved) return reserved.name;
  const claim = await usernamesRepo.findByUserId(env, userId);
  return claim?.name ?? null;
}

export async function registerHostedMember(
  env: Env,
  input: {
    clerkUserId: string;
    githubId: string;
    githubLogin: string | null;
  },
): Promise<{ ok: true; userId: string } | { ok: false; reason: "closed" | "owner" | "collision" }> {
  const deployment = resolveDeploymentConfig(env);
  if (!deployment.ok || deployment.config.mode !== "hosted") {
    return { ok: false, reason: "closed" };
  }
  if (!deployment.config.registrationEnabled) return { ok: false, reason: "closed" };
  if (input.githubId === deployment.config.ownerGithubId) {
    return { ok: false, reason: "owner" };
  }

  const existingGithub = await identitiesRepo.findByGithubId(env, input.githubId);
  if (existingGithub) return { ok: false, reason: "collision" };
  const existingClerk = await identitiesRepo.findByClerkUserId(env, input.clerkUserId);
  if (existingClerk) return { ok: true, userId: existingClerk.user_id };

  const ts = now();
  const userId = newId();
  const login = input.githubLogin?.trim() || "member";
  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO users (id, email, password_hash, first_name, last_name, is_admin, disabled, created_at, updated_at, last_login_at)
         VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, NULL)`,
      ).bind(
        userId,
        `hosted.${input.githubId}@users.noreply.notable.invalid`,
        HOSTED_UNUSABLE_PASSWORD,
        login,
        "",
        ts,
        ts,
      ),
      env.DB.prepare(
        `INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).bind(userId, input.clerkUserId, input.githubId, input.githubLogin, ts, ts),
    ]);
  } catch {
    const raced = await identitiesRepo.findByClerkUserId(env, input.clerkUserId);
    if (raced) return { ok: true, userId: raced.user_id };
    return { ok: false, reason: "collision" };
  }
  return { ok: true, userId };
}

export async function hostedOnboardingState(
  env: Env,
  userId: string,
  profile: HostedProfile,
): Promise<{
  username: string | null;
  onboardingComplete: boolean;
  suggestedUsername: string | null;
  avatarUrl: string | null;
  githubLogin: string | null;
}> {
  const username = await hostedUsernameForUser(env, userId);
  return {
    username,
    onboardingComplete: Boolean(username),
    suggestedUsername: suggestedHostedUsername(profile.githubLogin),
    avatarUrl: profile.avatarUrl,
    githubLogin: profile.githubLogin,
  };
}

export async function hostedUsernameAvailability(
  env: Env,
  raw: string,
  userId?: string,
): Promise<{
  username: string;
  available: boolean;
  reason: "invalid" | "reserved" | "taken" | "retired" | null;
}> {
  const parsed = validateHostedUsername(raw);
  if (!parsed.ok) {
    return {
      username: normalizeHostedUsername(raw),
      available: false,
      reason: parsed.reason,
    };
  }
  if (userId) {
    const own = await hostedUsernameForUser(env, userId);
    if (own === parsed.username) {
      return { username: parsed.username, available: true, reason: null };
    }
  }
  const reserved = await reservedNamesRepo.findByName(env, parsed.username);
  if (reserved) {
    return {
      username: parsed.username,
      available: reserved.user_id === userId,
      reason: reserved.user_id === userId ? null : "taken",
    };
  }
  const claimed = await usernamesRepo.findByName(env, parsed.username);
  if (claimed) {
    if (claimed.retired_at || !claimed.user_id) {
      return { username: parsed.username, available: false, reason: "retired" };
    }
    return {
      username: parsed.username,
      available: claimed.user_id === userId,
      reason: claimed.user_id === userId ? null : "taken",
    };
  }
  return { username: parsed.username, available: true, reason: null };
}

export async function claimHostedUsername(
  env: Env,
  userId: string,
  raw: string,
): Promise<
  | { ok: true; username: string }
  | {
      ok: false;
      reason: "invalid" | "reserved" | "taken" | "retired" | "complete";
      message: string;
    }
> {
  const existing = await hostedUsernameForUser(env, userId);
  if (existing) {
    return { ok: false, reason: "complete", message: "This account already has a username." };
  }
  const availability = await hostedUsernameAvailability(env, raw, userId);
  if (!availability.available) {
    const message =
      availability.reason === "taken"
        ? "That username is taken."
        : availability.reason === "retired"
          ? "That username is retired."
          : availability.reason === "reserved"
            ? "That username is reserved."
            : "Use 1–39 letters, numbers, or single hyphens.";
    return {
      ok: false,
      reason: availability.reason ?? "invalid",
      message,
    };
  }
  try {
    await usernamesRepo.insert(env, {
      name: availability.username,
      userId,
      createdAt: now(),
    });
  } catch {
    const raced = await usernamesRepo.findByUserId(env, userId);
    if (raced?.name === availability.username) return { ok: true, username: raced.name };
    return { ok: false, reason: "taken", message: "That username is taken." };
  }
  return { ok: true, username: availability.username };
}
