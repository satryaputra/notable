#!/usr/bin/env node
// Local-only Owner identity linking for issue #19.
//
// Binds an explicit Clerk subject and verified GitHub provider ID to the
// existing sole-admin D1 user. Never matches by email, username or first
// login. Refuses --remote and never reads .dev.vars or production config.
//
//   pnpm hosted:link-owner -- --local --persist-to <dir> \
//     --clerk-user-id user_xxx --github-id 123 --owner-github-id 123

// biome-ignore-all lint/suspicious/noConsole: CLI script reports to stdout/stderr
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";

const ROOT = path.resolve(import.meta.dirname, "..");
const DEFAULT_CONFIG = path.join(ROOT, "wrangler.hosted.toml");
const OWNER_RESERVED_USERNAME = "satryaputra";
const GITHUB_ID = /^[0-9]+$/;
const CLERK_USER_ID = /^user_[A-Za-z0-9]+$/;
const FORBIDDEN_FLAGS = new Set([
  "--remote",
  "--email",
  "--username",
  "--github-login-match",
  "--first-login",
]);

class CliError extends Error {
  constructor(message) {
    super(message);
    this.name = "CliError";
  }
}

function fail(message) {
  throw new CliError(message);
}

function parseArgs(argv) {
  const out = {
    local: false,
    persistTo: "",
    config: DEFAULT_CONFIG,
    clerkUserId: "",
    githubId: "",
    githubLogin: "",
    userId: "",
    ownerGithubId: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (FORBIDDEN_FLAGS.has(arg) || arg.startsWith("--remote=")) {
      fail(`Owner linking is local-only and never matches by ${arg.replace(/^--/, "")}.`);
    }
    const next = () => {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) fail(`Missing value for ${arg}`);
      i += 1;
      return value;
    };
    if (arg === "--local") out.local = true;
    else if (arg === "--persist-to") out.persistTo = next();
    else if (arg === "--config") out.config = path.resolve(next());
    else if (arg === "--clerk-user-id") out.clerkUserId = next();
    else if (arg === "--github-id") out.githubId = next();
    else if (arg === "--github-login") out.githubLogin = next();
    else if (arg === "--user-id") out.userId = next();
    else if (arg === "--owner-github-id") out.ownerGithubId = next();
    else fail(`Unknown argument: ${arg}`);
  }
  return out;
}

function sqlString(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

async function query(db, sql) {
  const result = await db.prepare(sql).all();
  return result.results ?? [];
}

async function first(db, sql) {
  return (await query(db, sql))[0] ?? null;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.local) fail("Pass --local. Owner linking never runs against a remote database.");
  if (!args.persistTo) fail("Pass --persist-to with an isolated local D1 directory.");
  if (path.resolve(args.config) === path.join(ROOT, "wrangler.production.toml")) {
    fail("Owner linking refuses wrangler.production.toml.");
  }

  const clerkUserId = args.clerkUserId.trim();
  const githubId = args.githubId.trim();
  const ownerGithubId = (args.ownerGithubId || process.env.OWNER_GITHUB_ID || "").trim();
  const githubLogin = args.githubLogin.trim() || null;
  const requestedUserId = args.userId.trim();
  if (
    !CLERK_USER_ID.test(clerkUserId) ||
    !GITHUB_ID.test(githubId) ||
    !GITHUB_ID.test(ownerGithubId)
  ) {
    fail(JSON.stringify({ ok: false, reason: "invalid" }));
  }
  if (githubId !== ownerGithubId) {
    fail(JSON.stringify({ ok: false, reason: "owner_mismatch" }));
  }

  const persistTo = path.resolve(args.persistTo);
  const emptyDir = mkdtempSync(path.join(tmpdir(), "notable-link-owner-env-"));
  const emptyEnv = path.join(emptyDir, "empty.env");
  writeFileSync(emptyEnv, "");

  const { getPlatformProxy } = await import("wrangler");
  const proxy = await getPlatformProxy({
    configPath: args.config,
    persist: { path: path.join(persistTo, "v3") },
    remoteBindings: false,
    envFiles: [emptyEnv],
  });

  try {
    const db = proxy.env.DB;
    const deploymentMode = String(proxy.env.DEPLOYMENT_MODE ?? "");
    const hostedDomain = String(proxy.env.HOSTED_DOMAIN ?? "").trim();
    if (!db || deploymentMode !== "hosted" || !hostedDomain) {
      fail(JSON.stringify({ ok: false, reason: "not_hosted" }));
    }
    if (String(proxy.env.REGISTRATION_ENABLED ?? "false") === "true") {
      fail(JSON.stringify({ ok: false, reason: "registration_open" }));
    }

    try {
      await first(db, "SELECT name FROM hosted_reserved_names LIMIT 1");
      await first(db, "SELECT user_id FROM hosted_identities LIMIT 1");
    } catch {
      fail(JSON.stringify({ ok: false, reason: "not_migrated" }));
    }

    const admins = await query(
      db,
      "SELECT id FROM users WHERE is_admin = 1 ORDER BY created_at ASC",
    );
    if (admins.length === 0) fail(JSON.stringify({ ok: false, reason: "user_missing" }));
    if (admins.length !== 1) fail(JSON.stringify({ ok: false, reason: "ambiguous_owner" }));
    const ownerId = admins[0].id;
    if (requestedUserId && requestedUserId !== ownerId) {
      fail(JSON.stringify({ ok: false, reason: "owner_mismatch" }));
    }

    const owner = await first(
      db,
      `SELECT id, is_admin FROM users WHERE id = ${sqlString(ownerId)}`,
    );
    if (!owner) fail(JSON.stringify({ ok: false, reason: "user_missing" }));
    if (owner.is_admin !== 1 && owner.is_admin !== true) {
      fail(JSON.stringify({ ok: false, reason: "owner_mismatch" }));
    }

    const reserved = await first(
      db,
      `SELECT user_id FROM hosted_reserved_names WHERE name = ${sqlString(OWNER_RESERVED_USERNAME)}`,
    );
    if (reserved && reserved.user_id !== ownerId) {
      fail(JSON.stringify({ ok: false, reason: "collision" }));
    }

    const byUser = await first(
      db,
      `SELECT user_id, clerk_user_id, github_id, github_login FROM hosted_identities WHERE user_id = ${sqlString(ownerId)}`,
    );
    const byClerk = await first(
      db,
      `SELECT user_id, clerk_user_id, github_id FROM hosted_identities WHERE clerk_user_id = ${sqlString(clerkUserId)}`,
    );
    const byGithub = await first(
      db,
      `SELECT user_id, clerk_user_id, github_id FROM hosted_identities WHERE github_id = ${sqlString(githubId)}`,
    );

    const ts = Date.now();
    let created = false;
    const statements = [];
    const loginChanged = Boolean(byUser && githubLogin && byUser.github_login !== githubLogin);
    if (byUser || byClerk || byGithub) {
      const same =
        byUser &&
        byClerk &&
        byGithub &&
        byUser.user_id === ownerId &&
        byUser.clerk_user_id === clerkUserId &&
        byUser.github_id === githubId &&
        byClerk.user_id === ownerId &&
        byGithub.user_id === ownerId;
      if (!same) fail(JSON.stringify({ ok: false, reason: "collision" }));
      if (loginChanged) {
        statements.push(
          db
            .prepare(
              "UPDATE hosted_identities SET github_login = ?, updated_at = ? WHERE user_id = ?",
            )
            .bind(githubLogin, ts, ownerId),
        );
      }
    } else {
      statements.push(
        db
          .prepare(
            "INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .bind(ownerId, clerkUserId, githubId, githubLogin, ts, ts),
      );
      created = true;
    }

    if (!reserved) {
      statements.push(
        db
          .prepare("INSERT INTO hosted_reserved_names (name, user_id, created_at) VALUES (?, ?, ?)")
          .bind(OWNER_RESERVED_USERNAME, ownerId, ts),
      );
    }

    if (statements.length > 0) {
      try {
        const only = statements[0];
        if (statements.length === 1 && only) await only.run();
        else await db.batch(statements);
      } catch (error) {
        if (!created && !loginChanged && statements.length === 1) {
          const raced = await first(
            db,
            `SELECT user_id FROM hosted_reserved_names WHERE name = ${sqlString(OWNER_RESERVED_USERNAME)}`,
          );
          if (raced?.user_id === ownerId) {
            console.log(JSON.stringify({ ok: true, userId: ownerId, created: false }));
            return;
          }
        }
        if (loginChanged && statements.length === 1 && byUser) throw error;
        fail(JSON.stringify({ ok: false, reason: "collision" }));
      }
    }

    console.log(JSON.stringify({ ok: true, userId: ownerId, created }));
  } finally {
    await proxy.dispose();
    rmSync(emptyDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
