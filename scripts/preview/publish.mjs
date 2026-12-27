#!/usr/bin/env node
/**
 * Trusted publisher for isolated per-PR Cloudflare Workers Previews.
 *
 * Inputs come exclusively from the validated artifact (`stagingDir`,
 * `workerConfig`), independently verified PR identity (`expected`),
 * parent-provisioned resources (`resources`) and explicit Development-only
 * credentials (`env`). No PR code is executed here: only the already bundled
 * `worker/index.js` is handed to the local trusted Wrangler CLI.
 *
 * All side effects are injected through `api(method, path, body?, headers?)`
 * (account-relative Cloudflare REST paths, unwrapped result or throw) and
 * `run(executable, args, options)` (async, no shell). The default `run` uses
 * `execFile` against the repository's local Wrangler CLI and never includes
 * captured output in errors or return values.
 *
 * No environment fallback, no shell, no GitHub Actions, no live calls on
 * import. Private generated configs and the secrets file live in a 0700 temp
 * directory that is removed in `finally`, including on failure.
 */
import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  assertNoProductionBindings,
  BUNDLED_WORKER_ENTRY,
  PREVIEW_WORKER_NAME,
  previewWorkerConfig,
} from "./build-artifact.mjs";
import { validateMergeSha } from "./build-gate.mjs";
import { OWNER_REPO } from "./policy.mjs";
import {
  DEVELOPMENT_CLERK_ISSUER_PATTERN,
  OWNER_USER_ID,
  previewResourceNames,
  seedPreviewWorkspace,
} from "./seed.mjs";

const DRIZZLE_DIR = path.resolve(import.meta.dirname, "../../drizzle");
const LOCAL_WRANGLER_CLI = path.resolve(
  import.meta.dirname,
  "../../node_modules/wrangler/bin/wrangler.js",
);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SQL_RE = /^[0-9]{4}_[a-z0-9_]+\.sql$/;
const GITHUB_ID_RE = /^[1-9][0-9]*$/;
const CLERK_USER_ID_RE = /^user_[A-Za-z0-9]+$/;
const CLERK_SECRET_RE = /^sk_test_[A-Za-z0-9_-]{16,}$/;
const CLERK_PUBLISHABLE_RE = /^pk_test_[A-Za-z0-9+/]+={0,2}$/;

const SAFE_OS_ENV_KEYS = Object.freeze([
  "PATH",
  "HOME",
  "USERPROFILE",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "TEMP",
  "TMP",
  "APPDATA",
  "LOCALAPPDATA",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
]);
const SAFE_CLOUDFLARE_ENV_KEYS = Object.freeze([
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_API_URL",
]);
const RUN_TIMEOUT_MS = 10 * 60 * 1000;

export class PublishError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "PublishError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new PublishError(code, message);
}

function hasControlChars(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function tomlString(value) {
  if (typeof value !== "string" || value === "" || hasControlChars(value)) {
    fail("INVALID_CONFIG_VALUE", "TOML values must be non-empty single-line strings");
  }
  return JSON.stringify(value);
}

function encodeObjectKey(key) {
  if (typeof key !== "string" || key === "" || key.includes("\\") || hasControlChars(key)) {
    fail("INVALID_OBJECT_KEY", "R2 object key is unsafe");
  }
  const segments = key.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    fail("INVALID_OBJECT_KEY", "R2 object key is unsafe");
  }
  return segments.map(encodeURIComponent).join("/");
}

function validateEnv(env) {
  if (typeof env !== "object" || env === null || Array.isArray(env)) {
    fail("INVALID_ENV", "explicit Development environment is required");
  }
  const issuer = env.CLERK_ISSUER;
  const secretKey = env.CLERK_SECRET_KEY;
  const publishableKey = env.CLERK_PUBLISHABLE_KEY;
  const jwtKey = env.CLERK_JWT_KEY;
  const ownerGithubId = env.OWNER_GITHUB_ID;
  const clerkUserId = env.CLERK_USER_ID;
  const sessionSecret = env.SESSION_SECRET;

  if (typeof issuer !== "string" || !DEVELOPMENT_CLERK_ISSUER_PATTERN.test(issuer)) {
    fail("INVALID_ENV", "CLERK_ISSUER must be a Development Clerk accounts.dev issuer");
  }
  if (typeof secretKey !== "string" || !CLERK_SECRET_RE.test(secretKey)) {
    fail("INVALID_ENV", "CLERK_SECRET_KEY must be a Development test key");
  }
  if (typeof publishableKey !== "string" || !CLERK_PUBLISHABLE_RE.test(publishableKey)) {
    fail("INVALID_ENV", "CLERK_PUBLISHABLE_KEY must be a Development test key");
  }
  let decodedPublishable = "";
  try {
    decodedPublishable = Buffer.from(publishableKey.slice("pk_test_".length), "base64").toString(
      "utf8",
    );
  } catch {
    fail("INVALID_ENV", "CLERK_PUBLISHABLE_KEY is malformed");
  }
  if (decodedPublishable !== `${new URL(issuer).hostname}$`) {
    fail("INVALID_ENV", "CLERK_PUBLISHABLE_KEY must target a Development Clerk instance");
  }
  if (typeof jwtKey !== "string" || jwtKey.trim() === "" || jwtKey.includes("\0")) {
    fail("INVALID_ENV", "CLERK_JWT_KEY is required");
  }
  if (typeof ownerGithubId !== "string" || !GITHUB_ID_RE.test(ownerGithubId)) {
    fail("INVALID_ENV", "OWNER_GITHUB_ID must be a numeric GitHub ID");
  }
  if (typeof clerkUserId !== "string" || !CLERK_USER_ID_RE.test(clerkUserId)) {
    fail("INVALID_ENV", "CLERK_USER_ID must be a Clerk user ID");
  }
  if (typeof sessionSecret !== "string" || sessionSecret.length < 16) {
    fail("INVALID_ENV", "SESSION_SECRET is required");
  }
  if (/sk_live_|pk_live_|clerk\.accounts\.com/.test(`${issuer} ${secretKey} ${publishableKey}`)) {
    fail("INVALID_ENV", "production Clerk credentials are not allowed for previews");
  }
  return {
    CLERK_ISSUER: issuer,
    CLERK_SECRET_KEY: secretKey,
    CLERK_PUBLISHABLE_KEY: publishableKey,
    CLERK_JWT_KEY: jwtKey,
    OWNER_GITHUB_ID: ownerGithubId,
    CLERK_USER_ID: clerkUserId,
    SESSION_SECRET: sessionSecret,
  };
}

/** Deterministic, isolated signing secret per PR across deployments. */
export function deriveSessionSecret(masterSecret, prNumber) {
  if (typeof masterSecret !== "string" || masterSecret.length < 16) {
    fail("INVALID_ENV", "SESSION_SECRET is required");
  }
  return createHmac("sha256", masterSecret)
    .update(`notable-preview-session:${prNumber}`, "utf8")
    .digest("base64url");
}

function trustedMigrationNames() {
  return readdirSync(DRIZZLE_DIR)
    .filter((name) => SQL_RE.test(name))
    .sort();
}

function assertSafeFile(full, label) {
  let stat;
  try {
    stat = lstatSync(full);
  } catch {
    fail("INVALID_STAGING", `missing ${label}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) fail("INVALID_STAGING", `unsafe ${label}`);
  return stat;
}

function assertStaging(stagingDir, workerConfig) {
  const canonical = previewWorkerConfig({
    main: `./${BUNDLED_WORKER_ENTRY}`,
    assetsDir: "./dist-hosted",
  });
  if (typeof workerConfig !== "string" || workerConfig !== canonical) {
    fail("INVALID_WORKER_CONFIG", "workerConfig must be the generated preview worker config");
  }
  assertNoProductionBindings(workerConfig);
  if (typeof stagingDir !== "string" || stagingDir === "") {
    fail("INVALID_STAGING", "stagingDir is required");
  }
  const root = path.resolve(stagingDir);
  let stat;
  try {
    stat = lstatSync(root);
    realpathSync(root);
  } catch {
    fail("INVALID_STAGING", "stagingDir is unavailable");
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    fail("INVALID_STAGING", "stagingDir must be a real directory");
  }
  assertSafeFile(path.join(root, BUNDLED_WORKER_ENTRY), "bundled worker entry");
  assertSafeFile(path.join(root, "dist-hosted", "index.html"), "index.html");

  const migrationsDir = path.join(root, "migrations");
  let migrationStat;
  try {
    migrationStat = lstatSync(migrationsDir);
  } catch {
    fail("INVALID_STAGING", "missing staged migrations directory");
  }
  if (migrationStat.isSymbolicLink() || !migrationStat.isDirectory()) {
    fail("INVALID_STAGING", "unsafe staged migrations directory");
  }
  const expected = trustedMigrationNames();
  const staged = readdirSync(migrationsDir).sort();
  if (staged.length !== expected.length || staged.some((name, i) => name !== expected[i])) {
    fail("INVALID_STAGING", "staged migrations must match the trusted migration set");
  }
  for (const name of staged) {
    assertSafeFile(path.join(migrationsDir, name), `migration ${name}`);
  }
  return root;
}

/** Generate the preview-only Wrangler config for one PR. */
export function buildPreviewConfig({
  stagingDir,
  prNumber,
  databaseId,
  databaseName,
  bucketName,
  host,
  mergeSha,
}) {
  if (!validateMergeSha(mergeSha)) fail("INVALID_MERGE_SHA", "expected.merge_sha is required");
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    fail("INVALID_PR", "prNumber must be a positive safe integer");
  }
  const root = path.resolve(String(stagingDir ?? ""));
  const main = tomlString(path.join(root, BUNDLED_WORKER_ENTRY));
  const assetsDir = tomlString(path.join(root, "dist-hosted"));
  const domain = tomlString(`https://${host}`);
  const config = [
    `# Generated preview-only configuration for pr-${prNumber}.`,
    "# Production bindings, routes and secrets are never present here.",
    `name = ${tomlString(PREVIEW_WORKER_NAME)}`,
    `main = ${main}`,
    'compatibility_date = "2024-09-23"',
    'compatibility_flags = ["nodejs_compat"]',
    "",
    "workers_dev = false",
    "preview_urls = false",
    "",
    "[assets]",
    `directory = ${assetsDir}`,
    'binding = "ASSETS"',
    'not_found_handling = "single-page-application"',
    "run_worker_first = true",
    "",
    "[previews.vars]",
    'ALLOWED_ORIGINS = ""',
    'MAX_STORAGE_MB = "100"',
    'MAX_DOCUMENT_MB = "10"',
    'MAX_ATTACHMENT_MB = "5"',
    'MAX_FILES = "500"',
    'MAX_FOLDERS = "100"',
    'DEPLOYMENT_MODE = "hosted"',
    `HOSTED_DOMAIN = ${domain}`,
    'REGISTRATION_ENABLED = "false"',
    `PREVIEW_SHA = ${tomlString(mergeSha)}`,
    "",
    "[[previews.d1_databases]]",
    'binding = "DB"',
    `database_name = ${tomlString(databaseName)}`,
    `database_id = ${tomlString(databaseId)}`,
    "",
    "[[previews.r2_buckets]]",
    'binding = "R2"',
    `bucket_name = ${tomlString(bucketName)}`,
    "",
  ].join("\n");
  if (
    config.includes("notable.satryaputra.com") ||
    /\[triggers\]|\[\[routes\]\]|\[vars\]|^\[\[d1_databases\]\]|^\[\[r2_buckets\]\]|sk_live_|pk_live_/m.test(
      config,
    )
  ) {
    fail("INVALID_CONFIG", "generated config must remain preview-only");
  }
  return config;
}

/** Dedicated config for `wrangler d1 migrations apply DB --remote`. */
export function buildMigrationConfig({ stagingDir, databaseId, databaseName }) {
  const migrationsDir = tomlString(path.resolve(stagingDir, "migrations"));
  return [
    "# Dedicated migration config targeting only the PR's preview D1 database.",
    `name = ${tomlString(PREVIEW_WORKER_NAME)}`,
    'compatibility_date = "2024-09-23"',
    'compatibility_flags = ["nodejs_compat"]',
    "",
    "[[d1_databases]]",
    'binding = "DB"',
    `database_name = ${tomlString(databaseName)}`,
    `database_id = ${tomlString(databaseId)}`,
    `migrations_dir = ${migrationsDir}`,
    'migrations_table = "d1_migrations"',
    "",
  ].join("\n");
}

/** D1 binding adapter over account-relative Cloudflare REST endpoints. */
export function createCloudflareD1Adapter({ api, databaseId }) {
  if (typeof api !== "function") fail("INVALID_API", "api is required");
  if (typeof databaseId !== "string" || !UUID_RE.test(databaseId)) {
    fail("INVALID_RESOURCE", "databaseId must be a UUID");
  }
  const endpoint = `/d1/database/${databaseId}/query`;

  async function request(body) {
    let result;
    try {
      result = await api("POST", endpoint, body);
    } catch {
      fail("API_FAILED", `D1 query failed for ${databaseId}`);
    }
    if (!Array.isArray(result)) fail("API_FAILED", "malformed D1 query response");
    return result;
  }

  function statement(sql, params = []) {
    return {
      sql,
      params,
      bind(...next) {
        return statement(sql, next);
      },
      async all() {
        const [entry] = await request({ sql, params });
        return {
          success: entry?.success !== false,
          results: Array.isArray(entry?.results) ? entry.results : [],
        };
      },
      async run() {
        // Only batch() may write, so every seeded D1 insert is atomic.
        fail("NON_ATOMIC_D1_WRITE", "D1 writes must use batch()");
      },
    };
  }

  return {
    prepare(sql) {
      if (typeof sql !== "string") fail("INVALID_DB", "SQL is required");
      return statement(sql);
    },
    async batch(statements) {
      if (!Array.isArray(statements) || statements.length === 0) {
        fail("INVALID_DB", "D1 batch requires statements");
      }
      const payload = statements.map((item) => ({
        sql: item?.sql,
        params: Array.isArray(item?.params) ? item.params : [],
      }));
      const results = await request({ batch: payload });
      if (
        results.length !== payload.length ||
        results.some((entry) => !entry || typeof entry !== "object" || entry.success === false)
      ) {
        fail("API_FAILED", "D1 batch did not succeed for every statement");
      }
      return results;
    },
  };
}

/** R2 binding adapter over account-relative Cloudflare REST endpoints. */
export function createCloudflareR2Adapter({ api, bucketName }) {
  if (typeof api !== "function") fail("INVALID_API", "api is required");
  if (typeof bucketName !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(bucketName)) {
    fail("INVALID_RESOURCE", "bucketName is invalid");
  }
  const base = `/r2/buckets/${bucketName}/objects`;

  async function request(method, requestPath, body, headers) {
    try {
      return await api(method, requestPath, body, headers);
    } catch {
      fail("API_FAILED", `R2 ${method} failed for ${bucketName}`);
    }
  }

  return {
    async list({ limit = 1 } = {}) {
      if (!Number.isInteger(limit) || limit <= 0 || limit > 999) {
        fail("INVALID_BUCKET", "invalid R2 list limit");
      }
      const response = await request("GET", `${base}?per_page=${limit + 1}`);
      const entries = Array.isArray(response)
        ? response
        : response && Array.isArray(response.objects)
          ? response.objects
          : null;
      if (!entries || entries.some((entry) => !entry || typeof entry.key !== "string")) {
        fail("API_FAILED", "malformed R2 list response");
      }
      return {
        objects: entries.slice(0, limit).map((entry) => ({ key: entry.key, size: entry.size })),
        truncated: entries.length > limit,
      };
    },
    async get(key) {
      return { body: await request("GET", `${base}/${encodeObjectKey(key)}`) };
    },
    async put(key, body) {
      if (typeof body !== "string" && !(body instanceof Uint8Array)) {
        fail("INVALID_BUCKET", "R2 body must be a string or bytes");
      }
      await request("PUT", `${base}/${encodeObjectKey(key)}`, body, {
        "Content-Type": "application/octet-stream",
      });
    },
    async delete(keys) {
      if (!Array.isArray(keys) || keys.some((key) => typeof key !== "string")) {
        fail("INVALID_BUCKET", "R2 delete requires an array of keys");
      }
      for (const key of keys) encodeObjectKey(key);
      await request("DELETE", base, keys);
    },
  };
}

function buildRunEnv(env) {
  const out = { CI: "true", NO_COLOR: "1" };
  for (const key of SAFE_OS_ENV_KEYS) {
    if (process.env[key] !== undefined) out[key] = process.env[key];
  }
  for (const key of SAFE_CLOUDFLARE_ENV_KEYS) {
    if (typeof env[key] === "string" && env[key] !== "") out[key] = env[key];
  }
  return out;
}

const execFileAsync = promisify(execFile);

/** Safe default runner: local trusted Wrangler via execFile, no shell, no logs. */
export async function defaultRun(executable, args, options = {}) {
  if (typeof executable !== "string" || !Array.isArray(args)) {
    fail("INVALID_RUN", "run requires an executable and arguments");
  }
  try {
    await execFileAsync(executable, args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      timeout: RUN_TIMEOUT_MS,
    });
  } catch (error) {
    fail(error?.killed ? "RUN_TIMEOUT" : "RUN_FAILED", `wrangler ${args[0] ?? ""} failed`);
  }
  return { ok: true };
}

function localWrangler() {
  let stat;
  try {
    stat = lstatSync(LOCAL_WRANGLER_CLI);
  } catch {
    fail("WRANGLER_UNAVAILABLE", "local trusted Wrangler CLI is not installed");
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    fail("WRANGLER_UNAVAILABLE", "local trusted Wrangler CLI is unavailable");
  }
  return { executable: process.execPath, prefixArgs: [LOCAL_WRANGLER_CLI] };
}

function writePrivateFile(full, text) {
  writeFileSync(full, text, { encoding: "utf8", mode: 0o600 });
  chmodSync(full, 0o600);
}

/**
 * Validate, migrate, seed and publish an isolated Workers Preview for one PR.
 * Returns only non-secret metadata; throws PublishError on failure.
 */
export async function publish({
  prNumber,
  stagingDir,
  workerConfig,
  expected = {},
  resources = {},
  api,
  env,
  run,
  beforePublish,
  now,
} = {}) {
  let names;
  try {
    names = previewResourceNames(prNumber);
  } catch {
    fail("INVALID_PR", "prNumber must be a positive safe integer");
  }
  if (typeof expected !== "object" || expected === null || Array.isArray(expected)) {
    fail("INVALID_EXPECTED", "expected identity is required");
  }
  if (!validateMergeSha(expected.merge_sha)) {
    fail("INVALID_MERGE_SHA", "expected.merge_sha must be a 40-hex SHA");
  }
  if (expected.pr_number !== undefined && expected.pr_number !== names.prNumber) {
    fail("IDENTITY_MISMATCH", "expected PR number does not match prNumber");
  }
  if (expected.repository !== undefined && expected.repository !== OWNER_REPO) {
    fail("IDENTITY_MISMATCH", "expected repository is not the owner repository");
  }

  const root = assertStaging(stagingDir, workerConfig);
  if (typeof api !== "function") fail("INVALID_API", "api is required");
  if (run !== undefined && typeof run !== "function") fail("INVALID_RUN", "run must be a function");
  if (typeof resources !== "object" || resources === null || Array.isArray(resources)) {
    fail("INVALID_RESOURCE", "provisioned resources are required");
  }
  if (typeof resources.databaseId !== "string" || !UUID_RE.test(resources.databaseId)) {
    fail("INVALID_RESOURCE", "resources.databaseId must be a UUID");
  }
  if (resources.bucketName !== names.bucketName || resources.host !== names.host) {
    fail("INVALID_RESOURCE", "resources must match the exact PR preview names");
  }

  const devEnv = validateEnv(env);
  const command = run === undefined ? localWrangler() : { executable: "wrangler", prefixArgs: [] };
  const runCommand = run ?? defaultRun;
  const runEnv = buildRunEnv(env);
  const previewName = `pr-${names.prNumber}`;
  const secrets = {
    CLERK_ISSUER: devEnv.CLERK_ISSUER,
    CLERK_SECRET_KEY: devEnv.CLERK_SECRET_KEY,
    CLERK_PUBLISHABLE_KEY: devEnv.CLERK_PUBLISHABLE_KEY,
    CLERK_JWT_KEY: devEnv.CLERK_JWT_KEY,
    OWNER_GITHUB_ID: devEnv.OWNER_GITHUB_ID,
    SESSION_SECRET: deriveSessionSecret(devEnv.SESSION_SECRET, names.prNumber, expected.merge_sha),
  };

  async function invokeRun(wranglerArgs) {
    try {
      await runCommand(command.executable, [...command.prefixArgs, ...wranglerArgs], {
        cwd: privateDir,
        env: runEnv,
        timeout: RUN_TIMEOUT_MS,
        shell: false,
      });
    } catch (error) {
      fail(
        error?.code === "RUN_TIMEOUT" ? "RUN_TIMEOUT" : "RUN_FAILED",
        `wrangler ${wranglerArgs[0] ?? ""} failed`,
      );
    }
  }

  const privateDir = mkdtempSync(path.join(tmpdir(), "notable-preview-publish-"));
  chmodSync(privateDir, 0o700);
  try {
    const migrationConfigPath = path.join(privateDir, "wrangler.preview-migrations.toml");
    const previewConfigPath = path.join(privateDir, "wrangler.preview.toml");
    const secretsPath = path.join(privateDir, "secrets.json");

    writePrivateFile(
      migrationConfigPath,
      buildMigrationConfig({
        stagingDir: root,
        databaseId: resources.databaseId,
        databaseName: names.databaseName,
      }),
    );
    writePrivateFile(
      previewConfigPath,
      buildPreviewConfig({
        stagingDir: root,
        prNumber: names.prNumber,
        databaseId: resources.databaseId,
        databaseName: names.databaseName,
        bucketName: resources.bucketName,
        host: resources.host,
        mergeSha: expected.merge_sha,
      }),
    );
    writePrivateFile(secretsPath, `${JSON.stringify(secrets, null, 2)}\n`);

    await invokeRun([
      "d1",
      "migrations",
      "apply",
      "DB",
      "--remote",
      "--config",
      migrationConfigPath,
    ]);

    const db = createCloudflareD1Adapter({ api, databaseId: resources.databaseId });
    const seedResult = await seedPreviewWorkspace({
      db,
      bucket: createCloudflareR2Adapter({ api, bucketName: resources.bucketName }),
      prNumber: names.prNumber,
      expectedPrNumber: names.prNumber,
      databaseName: names.databaseName,
      bucketName: resources.bucketName,
      host: resources.host,
      clerkIssuer: devEnv.CLERK_ISSUER,
      clerkUserId: devEnv.CLERK_USER_ID,
      githubId: devEnv.OWNER_GITHUB_ID,
      registrationEnabled: false,
      ...(now !== undefined ? { now } : {}),
    });

    // An interrupted seed can leave R2 objects without a committed D1 workspace.
    const owner = await db
      .prepare(
        "SELECT u.id FROM users u JOIN hosted_identities h ON h.user_id = u.id WHERE u.id = ? AND h.clerk_user_id = ? AND h.github_id = ?",
      )
      .bind(OWNER_USER_ID, devEnv.CLERK_USER_ID, devEnv.OWNER_GITHUB_ID)
      .all();
    if (!owner.success || owner.results.length !== 1 || owner.results[0].id !== OWNER_USER_ID)
      fail("OWNER_MISSING", "Preview Owner identity is missing or mismatched");
    await beforePublish?.();
    await invokeRun([
      "preview",
      "--name",
      previewName,
      "--worker-name",
      PREVIEW_WORKER_NAME,
      "--ignore-base-config",
      "--config",
      previewConfigPath,
      "--secrets-file",
      secretsPath,
    ]);

    return {
      ok: true,
      prNumber: names.prNumber,
      previewName,
      workerName: PREVIEW_WORKER_NAME,
      host: resources.host,
      databaseName: names.databaseName,
      databaseId: resources.databaseId,
      bucketName: resources.bucketName,
      mergeSha: expected.merge_sha,
      seeded: seedResult.seeded,
      reason: seedResult.reason,
      ownerUserId: seedResult.ownerUserId,
      folders: seedResult.folders,
      files: seedResult.files,
      objects: seedResult.objects,
    };
  } finally {
    rmSync(privateDir, { recursive: true, force: true });
  }
}
