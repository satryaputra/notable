import { execFileSync, spawnSync } from "node:child_process";
import { createSign, generateKeyPairSync } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type Unstable_DevWorker, unstable_dev } from "wrangler";
import { legacyNotesBlob, legacyPasswordHash, seedLegacyWorkspace } from "./test/legacy-seed";

// Local migration rehearsal for Owner identity linking (T05, T06, T18).
// Seeds a faithful pre-migration self-hosted workspace on the historical
// 0000-0005 schema, applies the remaining additive D1 migrations, then runs
// the current Worker before linking twice with registration closed and
// proving the same Owner ID opens the original content. Tokens are minted
// locally; Clerk is a local mock.

const ROOT = process.cwd();
const WRANGLER_BIN = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const DRIZZLE_DIR = path.join(ROOT, "drizzle");
const LINK_SCRIPT = path.join(ROOT, "scripts", "link-hosted-owner.mjs");

const ADMIN_EMAIL = "owner-link@http-test.local";
const ADMIN_PASSWORD = "owner-link-password-123";
const SESSION_SECRET = "owner-link-session-secret-0123456789abcdef";
const CLERK_SECRET = "sk_test_owner_link_fixture_not_a_real_secret";
const CLERK_PUBLISHABLE = "pk_test_owner_link_fixture";
const ISSUER = "https://clerk.owner-link.test";
const OWNER_GITHUB_ID = "9001";
const OWNER_CLERK_ID = "user_owner";

vi.setConfig({ testTimeout: 360_000, hookTimeout: 180_000 });

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const JWT_KEY = publicKey.export({ type: "spki", format: "pem" }).toString().replace(/\n/g, "\\n");

type ClerkAccount = {
  clerkUserId: string;
  githubId: string;
  githubLogin: string;
  verified: boolean;
};

const accounts = new Map<string, ClerkAccount>();

let tempRoot = "";
let persistDir = "";
let assetsDir = "";
let emptyEnvFile = "";
let tempConfig = "";
let tempHostedConfig = "";
let migrationsDir = "";
let clerkApi: http.Server | null = null;
let clerkApiUrl = "";
let worker: Unstable_DevWorker | null = null;
let cookie = "";
let host = "";
let origin = "";
let ownerId = "";
let folderId = "";
let fileId = "";
let trashedFileId = "";
let attachmentId = "";
let shareToken = "";
let content = "";
let passwordHash = "";

function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

function wranglerEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CI: "1",
    NODE_ENV: "production",
    WRANGLER_SEND_METRICS: "false",
    NO_UPDATE_NOTIFIER: "1",
  };
}

function runWrangler(args: string[]): string {
  return execFileSync(process.execPath, [WRANGLER_BIN, ...args], {
    cwd: ROOT,
    env: wranglerEnv(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function sqlRows<T>(command: string): T[] {
  const output = runWrangler([
    "d1",
    "execute",
    "DB",
    "--config",
    tempConfig,
    "--local",
    "--persist-to",
    persistDir,
    "--command",
    command,
    "--json",
  ]);
  const start = output.indexOf("[");
  const parsed = JSON.parse(output.slice(start)) as Array<{ results: T[] }>;
  return parsed[0]?.results ?? [];
}

function copyMigrations(upTo: number) {
  for (const file of readdirSync(DRIZZLE_DIR).sort()) {
    const match = /^(\d{4})_.*\.sql$/.exec(file);
    if (!match) continue;
    if (Number(match[1]) <= upTo) {
      cpSync(path.join(DRIZZLE_DIR, file), path.join(migrationsDir, file));
    }
  }
}

function applyMigrations() {
  runWrangler([
    "d1",
    "migrations",
    "apply",
    "DB",
    "--config",
    tempConfig,
    "--local",
    "--persist-to",
    persistDir,
  ]);
}

function inventory() {
  return {
    users: sqlRows("SELECT id, email, password_hash, is_admin FROM users ORDER BY id"),
    folders: sqlRows("SELECT id, owner, parent_id, name, deleted_at FROM folders ORDER BY id"),
    files: sqlRows(
      "SELECT id, owner, folder_id, name, kind, version, deleted_at FROM files ORDER BY id",
    ),
    tags: sqlRows("SELECT id, owner, name FROM tags ORDER BY id"),
    taggings: sqlRows(
      "SELECT tag_id, target_type, target_id, owner FROM taggings ORDER BY tag_id, target_id",
    ),
    shares: sqlRows(
      "SELECT token, owner, target_type, target_id, permission, allow_download FROM shares ORDER BY token",
    ),
  };
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function startSelfHostedWorker(): Promise<Unstable_DevWorker> {
  const port = await getFreePort();
  return await unstable_dev(path.join(ROOT, "worker", "index.ts"), {
    config: tempConfig,
    envFiles: [emptyEnvFile],
    persistTo: persistDir,
    assets: assetsDir,
    port,
    local: true,
    vars: {
      SUPER_ADMIN_EMAIL: ADMIN_EMAIL,
      SUPER_ADMIN_PASSWORD: ADMIN_PASSWORD,
      SESSION_SECRET,
    },
    logLevel: "none",
    experimental: {
      disableExperimentalWarning: true,
      showInteractiveDevSession: false,
    },
  });
}

async function startHostedWorker(): Promise<Unstable_DevWorker> {
  const port = await getFreePort();
  host = `localhost:${port}`;
  origin = `http://${host}`;
  return await unstable_dev(path.join(ROOT, "worker", "index.ts"), {
    config: tempConfig,
    envFiles: [emptyEnvFile],
    persistTo: persistDir,
    assets: assetsDir,
    port,
    local: true,
    vars: {
      DEPLOYMENT_MODE: "hosted",
      HOSTED_DOMAIN: origin,
      REGISTRATION_ENABLED: "false",
      OWNER_GITHUB_ID,
      SESSION_SECRET,
      CLERK_SECRET_KEY: CLERK_SECRET,
      CLERK_PUBLISHABLE_KEY: CLERK_PUBLISHABLE,
      CLERK_JWT_KEY: JWT_KEY,
      CLERK_ISSUER: ISSUER,
      CLERK_API_URL: clerkApiUrl,
    },
    logLevel: "none",
    experimental: {
      disableExperimentalWarning: true,
      showInteractiveDevSession: false,
    },
  });
}

interface HttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: unknown;
}

function request(
  target: Unstable_DevWorker,
  pathname: string,
  options: {
    method?: string;
    body?: unknown;
    rawBody?: Buffer;
    cookie?: string;
    token?: string;
    host?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (options.host) headers.host = options.host;
    if (options.cookie) headers.cookie = options.cookie;
    if (options.token) headers.authorization = `Bearer ${options.token}`;
    let payload: Buffer | undefined;
    if (options.rawBody) {
      payload = options.rawBody;
      headers["content-length"] = String(payload.length);
    } else if (options.body !== undefined) {
      const encoded = Buffer.from(
        typeof options.body === "string" ? options.body : JSON.stringify(options.body),
      );
      payload = encoded;
      if (!headers["content-type"]) headers["content-type"] = "application/json";
      headers["content-length"] = String(encoded.length);
    }
    const req = http.request(
      {
        host: "127.0.0.1",
        port: target.port,
        path: pathname,
        method: options.method ?? "GET",
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          let json: unknown = null;
          try {
            json = JSON.parse(body);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body, json });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function clerkUserJson(account: ClerkAccount) {
  return {
    id: account.clerkUserId,
    object: "user",
    password_enabled: false,
    totp_enabled: false,
    backup_code_enabled: false,
    two_factor_enabled: false,
    banned: false,
    locked: false,
    created_at: 1,
    updated_at: 1,
    image_url: "",
    has_image: false,
    primary_email_address_id: null,
    primary_phone_number_id: null,
    primary_web3_wallet_id: null,
    last_sign_in_at: 1,
    external_id: null,
    username: account.githubLogin,
    first_name: account.githubLogin,
    last_name: "",
    public_metadata: {},
    private_metadata: {},
    unsafe_metadata: {},
    email_addresses: [],
    phone_numbers: [],
    web3_wallets: [],
    external_accounts: [
      {
        id: `idn_${account.clerkUserId}`,
        object: "external_account",
        provider: "oauth_github",
        identification_id: `idn_${account.clerkUserId}`,
        provider_user_id: account.githubId,
        approved_scopes: "read:user",
        email_address: `${account.githubLogin}@users.noreply.github.test`,
        first_name: account.githubLogin,
        last_name: "",
        image_url: "",
        username: account.githubLogin,
        phone_number: null,
        public_metadata: {},
        label: null,
        verification: {
          status: account.verified ? "verified" : "unverified",
          strategy: "oauth_github",
        },
      },
    ],
    enterprise_accounts: [],
    last_active_at: 1,
    create_organization_enabled: false,
    create_organizations_limit: 0,
    delete_self_enabled: true,
    legal_accepted_at: null,
    locale: null,
  };
}

async function startClerkApi(): Promise<void> {
  const port = await getFreePort();
  clerkApiUrl = `http://127.0.0.1:${port}`;
  clerkApi = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", clerkApiUrl);
    const match = /^\/v1\/users\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && match) {
      const account = accounts.get(decodeURIComponent(match[1]));
      if (!account) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ errors: [{ message: "not found" }] }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(clerkUserJson(account)));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ errors: [{ message: "not found" }] }));
  });
  await new Promise<void>((resolve, reject) => {
    clerkApi?.once("error", reject);
    clerkApi?.listen(port, "127.0.0.1", () => resolve());
  });
}

function signJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(
    JSON.stringify({ alg: "RS256", typ: "JWT", cat: "cl_B7d4PD111AAA" }),
  ).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${body}`);
  // @ts-expect-error Node Sign.sign accepts a KeyObject; Worker types hide that overload.
  const signature = signer.sign(privateKey).toString("base64url");
  return `${header}.${body}.${signature}`;
}

function sessionToken(clerkUserId: string): string {
  const now = Math.floor(Date.now() / 1000);
  return signJwt({
    sub: clerkUserId,
    iss: ISSUER,
    azp: origin,
    iat: now,
    nbf: now - 5,
    exp: now + 60,
    sid: `sess_${clerkUserId}`,
  });
}

function runLink(args: string[]) {
  return spawnSync(process.execPath, [LINK_SCRIPT, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: wranglerEnv(),
  });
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

beforeAll(async () => {
  tempRoot = mkdtempSync(path.join(tmpdir(), "notable-owner-link-http-"));
  persistDir = path.join(tempRoot, "state");
  assetsDir = path.join(tempRoot, "assets");
  emptyEnvFile = path.join(tempRoot, "empty.env");
  migrationsDir = path.join(tempRoot, "migrations");
  tempConfig = path.join(tempRoot, "wrangler.toml");
  tempHostedConfig = path.join(tempRoot, "wrangler.hosted.toml");
  mkdirSync(assetsDir, { recursive: true });
  mkdirSync(migrationsDir, { recursive: true });
  writeFileSync(path.join(assetsDir, "index.html"), "<!doctype html><title>Notable</title>");
  writeFileSync(emptyEnvFile, "");
  copyMigrations(5);

  writeFileSync(
    tempConfig,
    [
      'name = "notable-owner-link-http"',
      'main = "worker/index.ts"',
      'compatibility_date = "2024-09-23"',
      'compatibility_flags = ["nodejs_compat"]',
      "workers_dev = true",
      "preview_urls = false",
      "",
      "[assets]",
      `directory = "${toPosix(assetsDir)}"`,
      'binding = "ASSETS"',
      'not_found_handling = "single-page-application"',
      "run_worker_first = true",
      "",
      "[[r2_buckets]]",
      'binding = "R2"',
      'bucket_name = "notable-owner-link-http"',
      'preview_bucket_name = "notable-owner-link-http"',
      "",
      "[[d1_databases]]",
      'binding = "DB"',
      'database_name = "notable-owner-link-http"',
      'database_id = "00000000-0000-0000-0000-000000000019"',
      `migrations_dir = "${toPosix(migrationsDir)}"`,
      "",
      "[vars]",
      'ALLOWED_ORIGINS = ""',
      "",
    ].join("\n"),
  );
  writeFileSync(
    tempHostedConfig,
    [
      'name = "notable-owner-link-http-hosted"',
      'main = "worker/index.ts"',
      'compatibility_date = "2024-09-23"',
      'compatibility_flags = ["nodejs_compat"]',
      "workers_dev = true",
      "preview_urls = false",
      "",
      "[assets]",
      `directory = "${toPosix(assetsDir)}"`,
      'binding = "ASSETS"',
      'not_found_handling = "single-page-application"',
      "run_worker_first = true",
      "",
      "[[r2_buckets]]",
      'binding = "R2"',
      'bucket_name = "notable-owner-link-http"',
      'preview_bucket_name = "notable-owner-link-http"',
      "",
      "[[d1_databases]]",
      'binding = "DB"',
      'database_name = "notable-owner-link-http"',
      'database_id = "00000000-0000-0000-0000-000000000019"',
      `migrations_dir = "${toPosix(migrationsDir)}"`,
      "",
      "[vars]",
      'ALLOWED_ORIGINS = ""',
      'DEPLOYMENT_MODE = "hosted"',
      'HOSTED_DOMAIN = "http://localhost:5113"',
      'REGISTRATION_ENABLED = "false"',
      "",
    ].join("\n"),
  );

  // Seed faithful historical self-hosted data on migrations 0000-0005.
  // The current Worker cannot write to that schema (0020 adds
  // `files.committed_key`), so D1 rows use only historical columns and the
  // current Worker boots only after all migrations have been applied.
  applyMigrations();
  const ts = Date.now();
  ownerId = "owner-link-legacy-owner";
  folderId = "owner-link-project";
  fileId = "owner-link-note";
  trashedFileId = "owner-link-trashed-note";
  shareToken = "owner-link-keep-share";
  passwordHash = legacyPasswordHash(ADMIN_PASSWORD);
  content = "# Original owner note\n\nKeep this content after linking.";
  const trashedContent = "# Trashed note\n";
  const tagId = "owner-link-keep-tag";

  seedLegacyWorkspace(
    sqlRows,
    {
      users: [
        {
          id: ownerId,
          email: ADMIN_EMAIL,
          passwordHash,
          isAdmin: true,
        },
      ],
      folders: [{ id: folderId, owner: ownerId, parentId: null, name: "Owner Project" }],
      files: [
        {
          id: fileId,
          owner: ownerId,
          folderId,
          name: "Owner Note",
          kind: "notes",
          sizeBytes: Buffer.byteLength(legacyNotesBlob(content)),
        },
        {
          id: trashedFileId,
          owner: ownerId,
          folderId: null,
          name: "Trashed Note",
          kind: "notes",
          sizeBytes: Buffer.byteLength(legacyNotesBlob(trashedContent)),
          deletedAt: ts - 60_000,
        },
      ],
      tags: [{ id: tagId, owner: ownerId, name: "keep-tag" }],
      taggings: [{ tagId, targetType: "file", targetId: fileId, owner: ownerId }],
      shares: [
        {
          token: shareToken,
          owner: ownerId,
          targetType: "file",
          targetId: fileId,
          permission: "read",
          allowDownload: true,
          label: "owner-keep",
          expiresAt: null,
          revokedAt: null,
        },
      ],
    },
    ts,
  );

  copyMigrations(Number.MAX_SAFE_INTEGER);
  applyMigrations();
  worker = await startSelfHostedWorker();

  const login = await request(worker, "/api/auth/login", {
    method: "POST",
    body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  expect(login.status).toBe(200);
  expect((login.json as { id: string }).id).toBe(ownerId);
  const setCookie = login.headers["set-cookie"];
  const first = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  cookie = (first ?? "").split(";")[0];
  expect(
    sqlRows<{ password_hash: string }>("SELECT password_hash FROM users LIMIT 1")[0]?.password_hash,
  ).toBe(passwordHash);

  // Restore the historical canonical note blob through the upgraded Worker.
  const saved = await request(worker, `/api/files/${fileId}`, {
    method: "PUT",
    cookie,
    body: { kind: "notes", format: "markdown-v1", source: content },
  });
  expect(saved.status).toBe(200);

  const image = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
    "hex",
  );
  const uploaded = await request(worker, `/api/files/${fileId}/attachments?name=cover.png`, {
    method: "POST",
    cookie,
    rawBody: image,
    headers: { "content-type": "image/png" },
  });
  expect(uploaded.status).toBe(200);
  attachmentId = (uploaded.json as { id: string }).id;

  const shared = await request(worker, `/api/share/${shareToken}`);
  expect(shared.status).toBe(200);

  await worker.stop();
  worker = null;

  applyMigrations();
  await startClerkApi();
  accounts.set(OWNER_CLERK_ID, {
    clerkUserId: OWNER_CLERK_ID,
    githubId: OWNER_GITHUB_ID,
    githubLogin: "satryaputra",
    verified: true,
  });
  accounts.set("user_impostor", {
    clerkUserId: "user_impostor",
    githubId: "4242",
    githubLogin: "satryaputra",
    verified: true,
  });
}, 180_000);

afterAll(async () => {
  await worker?.stop();
  await new Promise<void>((resolve) => clerkApi?.close(() => resolve()) ?? resolve());
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

describe("Owner identity linking migration rehearsal", () => {
  it("preserves the original user ID, password hash and content inventory after additive migrations", () => {
    const users = sqlRows<{ id: string; email: string; password_hash: string; is_admin: number }>(
      "SELECT id, email, password_hash, is_admin FROM users",
    );
    expect(users).toEqual([
      { id: ownerId, email: ADMIN_EMAIL, password_hash: passwordHash, is_admin: 1 },
    ]);
    const files = sqlRows<{ id: string; owner: string; version: number }>(
      "SELECT id, owner, version FROM files ORDER BY name",
    );
    expect(files.map((row) => row.id).sort()).toEqual([fileId, trashedFileId].sort());
    expect(files.every((row) => row.owner === ownerId)).toBe(true);
    expect(sqlRows("SELECT user_id FROM hosted_identities")).toEqual([]);
  });

  it("rejects a mismatched Owner link and first-login claims without changing inventory", async () => {
    const before = inventory();
    const mismatch = runLink([
      "--local",
      "--config",
      tempHostedConfig,
      "--persist-to",
      persistDir,
      "--clerk-user-id",
      OWNER_CLERK_ID,
      "--github-id",
      "9002",
      "--owner-github-id",
      OWNER_GITHUB_ID,
    ]);
    expect(mismatch.status).toBe(1);
    expect(mismatch.stderr).toContain("owner_mismatch");
    expect(inventory()).toEqual(before);

    worker = await startHostedWorker();
    const firstLogin = await request(worker, "/api/me", {
      host,
      token: sessionToken("user_impostor"),
      headers: { origin },
    });
    expect(firstLogin.status).toBe(403);
    const unlinkedOwner = await request(worker, "/api/me", {
      host,
      token: sessionToken(OWNER_CLERK_ID),
      headers: { origin },
    });
    expect(unlinkedOwner.status).toBe(403);
    expect(sqlRows<{ count: number }>("SELECT COUNT(*) AS count FROM users")[0]?.count).toBe(1);
    expect(inventory()).toEqual(before);
    await worker.stop();
    worker = null;
  });

  it("links twice with registration closed and lets the same Owner open existing content", async () => {
    const before = inventory();
    const first = runLink([
      "--local",
      "--config",
      tempHostedConfig,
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
    expect(parseCliJson(first.stdout)).toEqual({ ok: true, userId: ownerId, created: true });

    const second = runLink([
      "--local",
      "--config",
      tempHostedConfig,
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
    expect(parseCliJson(second.stdout)).toEqual({ ok: true, userId: ownerId, created: false });
    expect(inventory()).toEqual(before);
    expect(sqlRows("SELECT user_id, clerk_user_id, github_id FROM hosted_identities")).toEqual([
      { user_id: ownerId, clerk_user_id: OWNER_CLERK_ID, github_id: OWNER_GITHUB_ID },
    ]);
    expect(sqlRows("SELECT name, user_id FROM hosted_reserved_names")).toEqual([
      { name: "satryaputra", user_id: ownerId },
    ]);

    worker = await startHostedWorker();
    const token = sessionToken(OWNER_CLERK_ID);
    const me = await request(worker, "/api/me", { host, token, headers: { origin } });
    expect(me.status).toBe(200);
    expect(me.json).toMatchObject({ id: ownerId, email: ADMIN_EMAIL, isAdmin: true });

    const note = await request(worker, `/api/files/${fileId}`, { host, token });
    expect(note.status).toBe(200);
    expect(note.json).toMatchObject({ source: content });

    const attachments = await request(worker, `/api/files/${fileId}/attachments`, { host, token });
    expect(attachments.status).toBe(200);
    expect(
      ((attachments.json as { attachments: Array<{ id: string }> }).attachments ?? []).map(
        (row) => row.id,
      ),
    ).toContain(attachmentId);

    const trash = await request(worker, "/api/trash", { host, token });
    expect(trash.status).toBe(200);
    expect(
      ((trash.json as { items: Array<{ id: string }> }).items ?? []).map((item) => item.id),
    ).toContain(trashedFileId);

    const admin = await request(worker, "/api/admin/users", { host, token });
    expect(admin.status).toBe(200);
    expect(
      ((admin.json as { users: Array<{ id: string }> }).users ?? []).map((user) => user.id),
    ).toEqual([ownerId]);

    const created = await request(worker, "/api/files", {
      method: "POST",
      host,
      token,
      headers: { origin },
      body: { name: "After linking", kind: "notes" },
    });
    expect(created.status).toBe(200);

    const shared = await request(worker, `/api/share/${shareToken}`, { host });
    expect(shared.status).toBe(200);

    await worker.stop();
    worker = await startSelfHostedWorker();
    const localLogin = await request(worker, "/api/auth/login", {
      method: "POST",
      body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    expect(localLogin.status).toBe(200);
    expect((localLogin.json as { id: string }).id).toBe(ownerId);
  });
});
