import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getPlatformProxy } from "wrangler";
import {
  linkHostedOwnerIdentity,
  linkHostedWorkspaceIdentity,
  OWNER_RESERVED_USERNAME,
} from "./hosted-identity";
import type { Env } from "./types";

// Local D1 rehearsal for Owner identity linking (T05, T18). Uses disposable
// persistence, synthetic IDs and an empty env file. Never reads .dev.vars
// or contacts Clerk, GitHub or a remote database.

const ROOT = process.cwd();
const WRANGLER_BIN = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const WRANGLER_CONFIG = path.join(ROOT, "wrangler.hosted.toml");
const LINK_SCRIPT = path.join(ROOT, "scripts", "link-hosted-owner.mjs");
const OWNER_GITHUB_ID = "9001";
const OWNER_CLERK_ID = "user_owner";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

let tempRoot = "";
let persistDir = "";
let emptyEnvFile = "";
let proxy: Awaited<ReturnType<typeof getPlatformProxy>> | null = null;
let env: Env;

function wranglerEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CI: "1",
    WRANGLER_SEND_METRICS: "false",
    NO_UPDATE_NOTIFIER: "1",
  };
}

function parseCliJson(stdout: string): unknown {
  const lines = stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("{"));
  const last = lines.at(-1);
  if (!last) throw new Error(`CLI stdout had no JSON: ${stdout}`);
  return JSON.parse(last);
}

async function openProxy(): Promise<void> {
  proxy = await getPlatformProxy({
    configPath: WRANGLER_CONFIG,
    persist: { path: path.join(persistDir, "v3") },
    remoteBindings: false,
    envFiles: [emptyEnvFile],
  });
  env = {
    ...(proxy.env as Env),
    DEPLOYMENT_MODE: "hosted",
    HOSTED_DOMAIN: "http://localhost:5113",
    REGISTRATION_ENABLED: "false",
    OWNER_GITHUB_ID,
  };
}

async function closeProxy(): Promise<void> {
  await proxy?.dispose();
  proxy = null;
}

function db(): D1Database {
  const binding = (proxy?.env as Env | undefined)?.DB;
  if (!binding) throw new Error("D1 proxy is not open");
  return binding;
}

async function sql(command: string): Promise<void> {
  await db().prepare(command).run();
}

async function sqlRows<T>(command: string): Promise<T[]> {
  const result = await db().prepare(command).all<T>();
  return result.results ?? [];
}

async function seedUser(id: string, email: string, admin: boolean): Promise<void> {
  const ts = Date.now();
  await sql(
    `INSERT INTO users (id, email, password_hash, first_name, last_name, is_admin, disabled, created_at, updated_at, last_login_at) VALUES ('${id}', '${email}', 'preserved-password-hash', 'Owner', 'User', ${admin ? 1 : 0}, 0, ${ts}, ${ts}, NULL)`,
  );
}

async function inventory() {
  return {
    users: await sqlRows("SELECT id, email, password_hash, is_admin FROM users ORDER BY id"),
    identities: await sqlRows(
      "SELECT user_id, clerk_user_id, github_id, github_login FROM hosted_identities ORDER BY user_id",
    ),
    reserved: await sqlRows("SELECT name, user_id FROM hosted_reserved_names ORDER BY name"),
    files: await sqlRows("SELECT id, owner, name, version FROM files ORDER BY id"),
  };
}

function hostedEnv(overrides: Partial<Env> = {}): Env {
  return { ...env, ...overrides };
}

function runCli(args: string[]) {
  return spawnSync(process.execPath, [LINK_SCRIPT, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: wranglerEnv(),
  });
}

beforeAll(async () => {
  tempRoot = mkdtempSync(path.join(tmpdir(), "notable-owner-link-"));
  persistDir = path.join(tempRoot, "state");
  emptyEnvFile = path.join(tempRoot, "empty.env");
  mkdirSync(persistDir, { recursive: true });
  writeFileSync(emptyEnvFile, "");
  execFileSync(
    process.execPath,
    [
      WRANGLER_BIN,
      "d1",
      "migrations",
      "apply",
      "DB",
      "--config",
      WRANGLER_CONFIG,
      "--local",
      "--persist-to",
      persistDir,
    ],
    {
      cwd: ROOT,
      env: wranglerEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  await openProxy();
}, 120_000);

async function forceReservationInsertFailure(): Promise<void> {
  await sql("DROP TRIGGER IF EXISTS hosted_reserved_names_fail_insert");
  await sql(`CREATE TRIGGER hosted_reserved_names_fail_insert
    BEFORE INSERT ON hosted_reserved_names
    BEGIN
      SELECT RAISE(ABORT, 'forced reservation failure');
    END`);
}

async function clearReservationInsertFailure(): Promise<void> {
  await sql("DROP TRIGGER IF EXISTS hosted_reserved_names_fail_insert");
}

beforeEach(async () => {
  await clearReservationInsertFailure();
  await sql("DELETE FROM hosted_reserved_names");
  await sql("DELETE FROM hosted_identities");
  await sql("DELETE FROM files");
  await sql("DELETE FROM users");
  await seedUser("user-owner", "owner@hosted-link.test", true);
  await sql(
    `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES ('file-keep', 'user-owner', NULL, 'Keep me', 'notes', 3, 12, NULL, 0, 0, 1, 1, NULL, NULL, NULL)`,
  );
});

afterAll(async () => {
  await closeProxy();
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

describe("Owner identity linking", () => {
  it("binds the configured GitHub ID and Clerk subject to the existing Owner user", async () => {
    const before = await inventory();
    const first = await linkHostedOwnerIdentity(hostedEnv(), {
      clerkUserId: OWNER_CLERK_ID,
      githubId: OWNER_GITHUB_ID,
      githubLogin: "satryaputra",
    });
    expect(first).toEqual({ ok: true, userId: "user-owner", created: true });

    const second = await linkHostedOwnerIdentity(hostedEnv(), {
      clerkUserId: OWNER_CLERK_ID,
      githubId: OWNER_GITHUB_ID,
      githubLogin: "satryaputra",
    });
    expect(second).toEqual({ ok: true, userId: "user-owner", created: false });

    const after = await inventory();
    expect(after.users).toEqual(before.users);
    expect(after.files).toEqual(before.files);
    expect(after.identities).toEqual([
      {
        user_id: "user-owner",
        clerk_user_id: OWNER_CLERK_ID,
        github_id: OWNER_GITHUB_ID,
        github_login: "satryaputra",
      },
    ]);
    expect(after.reserved).toEqual([{ name: OWNER_RESERVED_USERNAME, user_id: "user-owner" }]);
    expect(
      (await sqlRows<{ count: number }>("SELECT COUNT(*) AS count FROM users"))[0]?.count,
    ).toBe(1);
  });

  it("rejects a mismatched GitHub ID without writing identities or reserved names", async () => {
    const before = await inventory();
    const result = await linkHostedOwnerIdentity(hostedEnv(), {
      clerkUserId: OWNER_CLERK_ID,
      githubId: "9002",
      githubLogin: "satryaputra",
    });
    expect(result).toEqual({ ok: false, reason: "owner_mismatch" });
    expect(await inventory()).toEqual(before);
  });

  it("rejects binding the Owner GitHub ID onto a different user ID", async () => {
    await seedUser("user-other", "other@hosted-link.test", false);
    const before = await inventory();
    const result = await linkHostedOwnerIdentity(hostedEnv(), {
      clerkUserId: OWNER_CLERK_ID,
      githubId: OWNER_GITHUB_ID,
      userId: "user-other",
    });
    expect(result).toEqual({ ok: false, reason: "owner_mismatch" });
    expect(await inventory()).toEqual(before);
  });

  it("rejects ambiguous Owner matches when more than one admin exists", async () => {
    await seedUser("user-admin-2", "admin2@hosted-link.test", true);
    const before = await inventory();
    const result = await linkHostedOwnerIdentity(hostedEnv(), {
      clerkUserId: OWNER_CLERK_ID,
      githubId: OWNER_GITHUB_ID,
    });
    expect(result).toEqual({ ok: false, reason: "ambiguous_owner" });
    expect(await inventory()).toEqual(before);
  });

  it("rejects reused Clerk or GitHub identifiers and leaves both accounts unchanged", async () => {
    await seedUser("user-member", "member@hosted-link.test", false);
    const linked = await linkHostedWorkspaceIdentity(hostedEnv(), {
      userId: "user-member",
      clerkUserId: "user_member",
      githubId: "2001",
      githubLogin: "member-notes",
    });
    expect(linked.ok).toBe(true);
    const before = await inventory();

    const reusedClerk = await linkHostedOwnerIdentity(hostedEnv(), {
      clerkUserId: "user_member",
      githubId: OWNER_GITHUB_ID,
    });
    expect(reusedClerk).toEqual({ ok: false, reason: "collision" });
    expect(await inventory()).toEqual(before);

    await seedUser("user-other", "other@hosted-link.test", false);
    const beforeReuse = await inventory();
    const reusedGithub = await linkHostedWorkspaceIdentity(hostedEnv(), {
      userId: "user-other",
      clerkUserId: "user_other",
      githubId: "2001",
    });
    expect(reusedGithub).toEqual({ ok: false, reason: "collision" });
    expect(await inventory()).toEqual(beforeReuse);
  });

  it("does not claim ownership from email, username or a reserved public name collision", async () => {
    await seedUser("user-member", "satryaputra@hosted-link.test", false);
    await sql(
      `INSERT INTO hosted_reserved_names (name, user_id, created_at) VALUES ('${OWNER_RESERVED_USERNAME}', 'user-member', 1)`,
    );
    const before = await inventory();
    const result = await linkHostedOwnerIdentity(hostedEnv(), {
      clerkUserId: OWNER_CLERK_ID,
      githubId: OWNER_GITHUB_ID,
      githubLogin: "satryaputra",
    });
    expect(result).toEqual({ ok: false, reason: "collision" });
    expect(await inventory()).toEqual(before);
  });

  it("refuses linking when registration is open or hosted config is missing", async () => {
    const before = await inventory();
    expect(
      await linkHostedOwnerIdentity(hostedEnv({ REGISTRATION_ENABLED: "true" }), {
        clerkUserId: OWNER_CLERK_ID,
        githubId: OWNER_GITHUB_ID,
      }),
    ).toEqual({ ok: false, reason: "registration_open" });
    expect(
      await linkHostedOwnerIdentity(
        hostedEnv({ DEPLOYMENT_MODE: undefined, HOSTED_DOMAIN: undefined }),
        {
          clerkUserId: OWNER_CLERK_ID,
          githubId: OWNER_GITHUB_ID,
        },
      ),
    ).toEqual({ ok: false, reason: "not_hosted" });
    expect(await inventory()).toEqual(before);
  });

  it("refuses remote, email, username and github-login matching before opening D1", () => {
    const remote = runCli([
      "--remote",
      "--persist-to",
      persistDir,
      "--clerk-user-id",
      OWNER_CLERK_ID,
      "--github-id",
      OWNER_GITHUB_ID,
      "--owner-github-id",
      OWNER_GITHUB_ID,
    ]);
    expect(remote.status).toBe(1);
    expect(remote.stderr).toMatch(/local-only|never matches/i);

    const email = runCli([
      "--local",
      "--email",
      "owner@hosted-link.test",
      "--persist-to",
      persistDir,
      "--clerk-user-id",
      OWNER_CLERK_ID,
      "--github-id",
      OWNER_GITHUB_ID,
      "--owner-github-id",
      OWNER_GITHUB_ID,
    ]);
    expect(email.status).toBe(1);

    const username = runCli([
      "--local",
      "--username",
      "satryaputra",
      "--persist-to",
      persistDir,
      "--clerk-user-id",
      OWNER_CLERK_ID,
      "--github-id",
      OWNER_GITHUB_ID,
      "--owner-github-id",
      OWNER_GITHUB_ID,
    ]);
    expect(username.status).toBe(1);
    expect(username.stderr).toMatch(/never matches/i);

    const githubLoginMatch = runCli([
      "--local",
      "--github-login-match",
      "satryaputra",
      "--persist-to",
      persistDir,
      "--clerk-user-id",
      OWNER_CLERK_ID,
      "--github-id",
      OWNER_GITHUB_ID,
      "--owner-github-id",
      OWNER_GITHUB_ID,
    ]);
    expect(githubLoginMatch.status).toBe(1);
    expect(githubLoginMatch.stderr).toMatch(/never matches/i);
  });

  it("rejects the self-hosted config without changing local data", async () => {
    const before = await inventory();
    await closeProxy();
    try {
      const selfHostedConfig = runCli([
        "--local",
        "--config",
        path.join(ROOT, "wrangler.toml"),
        "--persist-to",
        persistDir,
        "--clerk-user-id",
        OWNER_CLERK_ID,
        "--github-id",
        OWNER_GITHUB_ID,
        "--owner-github-id",
        OWNER_GITHUB_ID,
      ]);
      expect(selfHostedConfig.status).toBe(1);
      expect(selfHostedConfig.stderr).toContain("not_hosted");
    } finally {
      await openProxy();
    }
    expect(await inventory()).toEqual(before);
  });

  it("links the same Owner idempotently through two local CLI runs", async () => {
    const before = await inventory();
    await closeProxy();
    try {
      const first = runCli([
        "--local",
        "--persist-to",
        persistDir,
        "--clerk-user-id",
        OWNER_CLERK_ID,
        "--github-id",
        OWNER_GITHUB_ID,
        "--github-login",
        "satryaputra",
        "--owner-github-id",
        OWNER_GITHUB_ID,
      ]);
      expect(first.status).toBe(0);
      expect(parseCliJson(first.stdout)).toEqual({ ok: true, userId: "user-owner", created: true });

      const second = runCli([
        "--local",
        "--persist-to",
        persistDir,
        "--clerk-user-id",
        OWNER_CLERK_ID,
        "--github-id",
        OWNER_GITHUB_ID,
        "--github-login",
        "satryaputra",
        "--owner-github-id",
        OWNER_GITHUB_ID,
      ]);
      expect(second.status).toBe(0);
      expect(parseCliJson(second.stdout)).toEqual({
        ok: true,
        userId: "user-owner",
        created: false,
      });
    } finally {
      await openProxy();
    }
    const after = await inventory();
    expect(after.users).toEqual(before.users);
    expect(after.files).toEqual(before.files);
    expect(after.identities).toHaveLength(1);
  });

  it("rolls back the identity write when username reservation fails", async () => {
    const before = await inventory();
    await forceReservationInsertFailure();
    try {
      const result = await linkHostedOwnerIdentity(hostedEnv(), {
        clerkUserId: OWNER_CLERK_ID,
        githubId: OWNER_GITHUB_ID,
        githubLogin: "satryaputra",
      });
      expect(result).toEqual({ ok: false, reason: "collision" });
      expect(await inventory()).toEqual(before);
    } finally {
      await clearReservationInsertFailure();
    }
  });

  it("rolls back a login update when username reservation fails", async () => {
    const ts = Date.now();
    await sql(
      `INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at) VALUES ('user-owner', '${OWNER_CLERK_ID}', '${OWNER_GITHUB_ID}', 'previous-login', ${ts}, ${ts})`,
    );
    const before = await inventory();
    await forceReservationInsertFailure();
    try {
      const result = await linkHostedOwnerIdentity(hostedEnv(), {
        clerkUserId: OWNER_CLERK_ID,
        githubId: OWNER_GITHUB_ID,
        githubLogin: "satryaputra",
      });
      expect(result).toEqual({ ok: false, reason: "collision" });
      expect(await inventory()).toEqual(before);
    } finally {
      await clearReservationInsertFailure();
    }
  });

  it("rolls back the local CLI identity write when username reservation fails", async () => {
    const before = await inventory();
    await forceReservationInsertFailure();
    await closeProxy();
    try {
      const failed = runCli([
        "--local",
        "--persist-to",
        persistDir,
        "--clerk-user-id",
        OWNER_CLERK_ID,
        "--github-id",
        OWNER_GITHUB_ID,
        "--github-login",
        "satryaputra",
        "--owner-github-id",
        OWNER_GITHUB_ID,
      ]);
      expect(failed.status).toBe(1);
      expect(failed.stderr).toContain("collision");
    } finally {
      await openProxy();
      await clearReservationInsertFailure();
    }
    expect(await inventory()).toEqual(before);
  });
});
