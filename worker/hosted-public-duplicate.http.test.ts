import { execFileSync } from "node:child_process";
import { createSign, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Unstable_DevWorker, unstable_dev } from "wrangler";

// Worker HTTP acceptance for public-file duplication (T06–T08, T14–T16, #33).
// Disposable D1/R2, synthetic Clerk identities and local JWTs. No remote
// credentials or production bindings.

const ROOT = process.cwd();
const WRANGLER_BIN = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const WRANGLER_CONFIG = path.join(ROOT, "wrangler.toml");

const SESSION_SECRET = "hosted-public-duplicate-session-secret-0123456789";
const CLERK_SECRET = "sk_test_hosted_public_duplicate_not_a_real_secret";
const CLERK_PUBLISHABLE = "pk_test_hosted_public_duplicate";
const ISSUER = "https://clerk.hosted-public-duplicate.test";
const OWNER_GITHUB_ID = "9301";
const UNAVAILABLE = "This page is unavailable";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

vi.setConfig({ testTimeout: 90_000, hookTimeout: 240_000 });

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const JWT_KEY = publicKey.export({ type: "spki", format: "pem" }).toString().replace(/\n/g, "\\n");

type ClerkAccount = { clerkUserId: string; githubId: string; githubLogin: string };

const accounts = new Map<string, ClerkAccount>();
const ids = {
  owner: "user-owner-dup",
  alice: "user-alice-dup",
  bob: "user-bob-dup",
  carol: "user-carol-dup",
  incomplete: "user-incomplete-dup",
  suspended: "user-suspended-dup",
};

let tempRoot = "";
let persistDir = "";
let selfHostedPersistDir = "";
let assetsDir = "";
let emptyEnvFile = "";
let clerkApi: http.Server | null = null;
let clerkApiUrl = "";
let worker: Unstable_DevWorker | null = null;
let selfHostedWorker: Unstable_DevWorker | null = null;
let host = "";
let origin = "";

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

let fixture: DatabaseSync | undefined;
function sql(command: string) {
  if (!fixture) throw new Error("Missing disposable D1 fixture");
  fixture.exec(command);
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
        verification: { status: "verified", strategy: "oauth_github" },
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
    exp: now + 120,
    sid: `sess_${clerkUserId}`,
  });
}

interface RequestOptions {
  method?: string;
  host?: string;
  headers?: Record<string, string>;
  body?: unknown;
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
  options: RequestOptions = {},
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (options.host) headers.host = options.host;
    let payload: Buffer | undefined;
    if (options.body !== undefined) {
      const raw =
        Buffer.isBuffer(options.body) || options.body instanceof Uint8Array
          ? Buffer.from(options.body)
          : typeof options.body === "string"
            ? Buffer.from(options.body)
            : Buffer.from(JSON.stringify(options.body));
      if (typeof options.body === "string" && !headers["content-type"]) {
        headers["content-type"] = "text/plain";
      }
      if (
        typeof options.body === "object" &&
        !Buffer.isBuffer(options.body) &&
        !(options.body instanceof Uint8Array) &&
        !headers["content-type"]
      ) {
        headers["content-type"] = "application/json";
      }
      headers["content-length"] = String(raw.byteLength);
      payload = raw;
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

function seedUser(id: string, email: string, admin = false, disabled = false): void {
  const ts = Date.now();
  sql(
    `INSERT INTO users (id, email, password_hash, first_name, last_name, is_admin, disabled, created_at, updated_at, last_login_at) VALUES ('${id}', '${email}', 'unusable-hosted-hash', 'Hosted', 'User', ${admin ? 1 : 0}, ${disabled ? 1 : 0}, ${ts}, ${ts}, NULL)`,
  );
}

function seedIdentity(userId: string, clerkUserId: string, githubId: string, login: string): void {
  const ts = Date.now();
  sql(
    `INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at) VALUES ('${userId}', '${clerkUserId}', '${githubId}', '${login}', ${ts}, ${ts})`,
  );
}

function notesBlob(source: string): string {
  return JSON.stringify({ kind: "notes", format: "markdown-v1", source });
}

async function hosted(
  pathname: string,
  clerkUserId: string,
  options: RequestOptions = {},
): Promise<HttpResult> {
  if (!worker) throw new Error("worker missing");
  return await request(worker, pathname, {
    ...options,
    host,
    headers: {
      origin,
      authorization: `Bearer ${sessionToken(clerkUserId)}`,
      ...(options.headers ?? {}),
    },
  });
}

async function guest(pathname: string, options: RequestOptions = {}): Promise<HttpResult> {
  if (!worker) throw new Error("worker missing");
  return await request(worker, pathname, { ...options, host });
}

async function createNote(
  clerkUserId: string,
  name: string,
  source = `# ${name}\n\nHello readers.`,
): Promise<string> {
  const created = await hosted("/api/files", clerkUserId, {
    method: "POST",
    body: { name, kind: "notes" },
  });
  expect(created.status).toBe(200);
  const id = (created.json as { id: string }).id;
  const saved = await hosted(`/api/files/${id}`, clerkUserId, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: notesBlob(source),
  });
  expect(saved.status).toBe(200);
  return id;
}

async function publish(
  clerkUserId: string,
  fileId: string,
  allowDownload = true,
  confirm = false,
): Promise<HttpResult> {
  return await hosted(`/api/files/${fileId}/publication`, clerkUserId, {
    method: "PUT",
    body: { allowDownload, ...(confirm ? { confirm: true } : {}) },
  });
}

function duplicateAttempt(
  username: string,
  slug: string,
  clerkUserId?: string,
): Promise<HttpResult> {
  const path = `/api/public/${encodeURIComponent(username)}/items/${encodeURIComponent(slug)}/duplicate`;
  return clerkUserId
    ? hosted(path, clerkUserId, { method: "POST" })
    : guest(path, { method: "POST" });
}

// Compare the local Miniflare bucket inventory across rejected D1 commits.
function objectKeys() {
  const keys: string[] = [];
  for (const file of readdirSync(persistDir, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".sqlite") || !file.split(path.sep).includes("r2")) continue;
    const db = new DatabaseSync(path.join(persistDir, file), { readOnly: true });
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = '_mf_objects'").get()) continue;
      for (const row of db.prepare("SELECT key FROM _mf_objects").all()) keys.push(String(row.key));
    } finally {
      db.close();
    }
  }
  return keys.sort();
}

function countWhere(table: string, where: string): number {
  if (!fixture) throw new Error("Missing disposable D1 fixture");
  return Number(
    fixture.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE ${where}`).get()?.count,
  );
}

beforeAll(async () => {
  tempRoot = mkdtempSync(path.join(tmpdir(), "notable-hosted-dup-"));
  persistDir = path.join(tempRoot, "state");
  selfHostedPersistDir = path.join(tempRoot, "self-hosted");
  assetsDir = path.join(tempRoot, "assets");
  emptyEnvFile = path.join(tempRoot, "empty.env");
  mkdirSync(assetsDir, { recursive: true });
  writeFileSync(
    path.join(assetsDir, "index.html"),
    "<!doctype html><html><head><title>Notable</title></head><body><div id='root'></div></body></html>",
  );
  writeFileSync(emptyEnvFile, "");

  for (const persist of [persistDir, selfHostedPersistDir]) {
    runWrangler([
      "d1",
      "migrations",
      "apply",
      "DB",
      "--config",
      WRANGLER_CONFIG,
      "--local",
      "--persist-to",
      persist,
    ]);
  }

  const dbFiles = readdirSync(persistDir, { recursive: true, encoding: "utf8" }).filter((file) =>
    file.endsWith(".sqlite"),
  );
  for (const file of dbFiles) {
    const candidate = new DatabaseSync(path.join(persistDir, file));
    if (candidate.prepare("SELECT 1 FROM sqlite_master WHERE name = 'hosted_identities'").get()) {
      fixture = candidate;
      break;
    }
    candidate.close();
  }
  sql("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
  await startClerkApi();
  const identities: Array<[string, string, string]> = [
    ["user_owner", OWNER_GITHUB_ID, "satryaputra"],
    ["user_alice", "2301", "alice-dup"],
    ["user_bob", "2302", "bob-dup"],
    ["user_carol", "2303", "carol-dup"],
    ["user_incomplete", "2304", "incomplete-dup"],
    ["user_suspended", "2305", "suspended-dup"],
  ];
  for (const [clerkUserId, githubId, login] of identities) {
    accounts.set(clerkUserId, { clerkUserId, githubId, githubLogin: login });
  }

  seedUser(ids.owner, "owner@hosted-dup.test", true);
  seedUser(ids.alice, "alice@hosted-dup.test");
  seedUser(ids.bob, "bob@hosted-dup.test");
  seedUser(ids.carol, "carol@hosted-dup.test");
  seedUser(ids.incomplete, "incomplete@hosted-dup.test");
  seedUser(ids.suspended, "suspended@hosted-dup.test", false, true);
  for (const [clerkUserId, githubId, login] of identities) {
    const userId = ids[clerkUserId.slice(5) as keyof typeof ids];
    seedIdentity(userId, clerkUserId, githubId, login);
  }
  const claimedAt = Date.now();
  sql(
    `INSERT INTO hosted_reserved_names (name, user_id, created_at) VALUES ('satryaputra', '${ids.owner}', ${claimedAt})`,
  );
  for (const [name, id] of [
    ["alice-dup", ids.alice],
    ["bob-dup", ids.bob],
    ["carol-dup", ids.carol],
    ["suspended-dup", ids.suspended],
  ] as const) {
    sql(
      `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('${name}', '${id}', NULL, ${claimedAt})`,
    );
  }

  const port = await getFreePort();
  host = `localhost:${port}`;
  origin = `http://${host}`;
  worker = await unstable_dev(path.join(ROOT, "worker", "index.ts"), {
    config: WRANGLER_CONFIG,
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
      MAX_STORAGE_MB: "1",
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

  const selfPort = await getFreePort();
  selfHostedWorker = await unstable_dev(path.join(ROOT, "worker", "index.ts"), {
    config: WRANGLER_CONFIG,
    envFiles: [emptyEnvFile],
    persistTo: selfHostedPersistDir,
    assets: assetsDir,
    port: selfPort,
    local: true,
    vars: {
      SUPER_ADMIN_EMAIL: "admin@dup-self-hosted.test",
      SUPER_ADMIN_PASSWORD: "admin-password-123",
      SESSION_SECRET,
    },
    logLevel: "none",
    experimental: {
      disableExperimentalWarning: true,
      showInteractiveDevSession: false,
    },
  });
});

afterAll(async () => {
  fixture?.close();
  await worker?.stop();
  await selfHostedWorker?.stop();
  await new Promise<void>((resolve) => clerkApi?.close(() => resolve()) ?? resolve());
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

describe("authenticated duplication of Public files (#33 / T16)", () => {
  beforeEach(() => {
    sql(
      `DELETE FROM hosted_rate_limits WHERE key LIKE 'write:%';
       DELETE FROM hosted_quota_holds;
       DELETE FROM file_storage_bytes WHERE file_id IN (SELECT id FROM files WHERE owner IN ('${ids.bob}', '${ids.carol}'));
       DELETE FROM files WHERE owner IN ('${ids.bob}', '${ids.carol}');
       DELETE FROM hosted_publications WHERE owner IN ('${ids.bob}', '${ids.carol}');
       DELETE FROM shares WHERE owner IN ('${ids.bob}', '${ids.carol}');`,
    );
  });

  it("copies a downloadable Public Note with attachments into private ownership and rewrites references", async () => {
    const sourceId = await createNote("user_alice", "Template Note", "# Template Note");
    const attachment = await hosted(
      `/api/files/${sourceId}/attachments?name=pic.png`,
      "user_alice",
      {
        method: "POST",
        headers: { "content-type": "image/png" },
        body: PNG,
      },
    );
    expect(attachment.status).toBe(200);
    const attachmentId = (attachment.json as { id: string }).id;
    await hosted(`/api/files/${sourceId}`, "user_alice", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: notesBlob(
        `# Template Note\n\n![pic](/api/files/${sourceId}/attachments/${attachmentId})`,
      ),
    });
    const published = await publish("user_alice", sourceId, true);
    expect(published.status).toBe(200);
    const slug = (published.json as { publication: { slug: string } }).publication.slug;

    const beforeUsage = (await hosted("/api/me", "user_bob")).json as {
      usage: { storageBytes: number; fileCount: number };
    };
    const duplicated = await duplicateAttempt("alice-dup", slug, "user_bob");
    expect(duplicated.status).toBe(200);
    const copyId = (duplicated.json as { files: Array<{ id: string; name: string }> }).files[0]?.id;
    expect(copyId).toBeTruthy();
    expect(copyId).not.toBe(sourceId);
    expect((duplicated.json as { files: Array<{ name: string }> }).files[0]?.name).toBe(
      "Template Note (copy)",
    );

    const copy = (await hosted(`/api/files/${copyId}`, "user_bob")).json as {
      source: string;
      name: string;
      kind: string;
    };
    expect(copy.source).toContain(`/api/files/${copyId}/attachments/${attachmentId}`);
    expect(copy.source).not.toContain(`/api/files/${sourceId}/attachments/`);
    const copies = (await hosted(`/api/files/${copyId}/attachments`, "user_bob")).json as {
      attachments: Array<{ id: string; sizeBytes: number }>;
    };
    expect(copies.attachments).toEqual([expect.objectContaining({ id: attachmentId })]);
    const bytes = await hosted(`/api/files/${copyId}/attachments/${attachmentId}`, "user_bob");
    expect(bytes.status).toBe(200);
    expect(bytes.headers["content-type"]).toBe("image/png");

    // Private destination: no publication, share grant, tag or slug on the copy.
    expect(countWhere("hosted_publications", `target_id = '${copyId}'`)).toBe(0);
    expect(countWhere("shares", `target_id = '${copyId}'`)).toBe(0);
    expect(countWhere("taggings", `target_id = '${copyId}'`)).toBe(0);
    const bobProfile = await guest("/api/public/bob-dup");
    expect(bobProfile.status).toBe(200);
    expect((bobProfile.json as { items: unknown[] }).items).toEqual([]);
    expect(
      countWhere(
        "files",
        `id = '${copyId}' AND owner = '${ids.bob}' AND folder_id IS NULL
           AND starred_at IS NULL AND deleted_at IS NULL AND committed_key IS NULL`,
      ),
    ).toBe(1);

    // Capacity is charged once, including the attached image.
    const afterUsage = (await hosted("/api/me", "user_bob")).json as {
      usage: { storageBytes: number; fileCount: number };
    };
    expect(afterUsage.usage.fileCount).toBe(beforeUsage.usage.fileCount + 1);
    expect(afterUsage.usage.storageBytes - beforeUsage.usage.storageBytes).toBe(
      Buffer.byteLength(
        JSON.stringify({ kind: "notes", format: "markdown-v1", source: copy.source }),
      ) + PNG.byteLength,
    );
    expect(countWhere("hosted_quota_holds", `user_id = '${ids.bob}'`)).toBe(0);

    // Changes to the copy leave the original untouched, and the copy survives
    // withdrawal of the original's publication.
    const edited = await hosted(`/api/files/${copyId}`, "user_bob", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: notesBlob("# Edited copy"),
    });
    expect(edited.status).toBe(200);
    const sourceRead = (await hosted(`/api/files/${sourceId}`, "user_alice")).json as {
      source: string;
    };
    expect(sourceRead.source).toContain(`/api/files/${sourceId}/attachments/${attachmentId}`);
    expect(
      (await hosted(`/api/files/${sourceId}/publication`, "user_alice", { method: "DELETE" }))
        .status,
    ).toBe(200);
    expect((await guest(`/api/public/alice-dup/items/${slug}`)).status).toBe(404);
    expect(
      (await hosted(`/api/files/${copyId}/attachments/${attachmentId}`, "user_bob")).status,
    ).toBe(200);
  });

  it("rejects guests, incomplete accounts, token-only shares, suspended authors, disabled downloads and unsupported kinds", async () => {
    const noteId = await createNote("user_alice", "Protected Note");
    expect(await duplicateAttempt("alice-dup", "protected-note", "user_bob")).toMatchObject({
      status: 404,
      body: expect.stringContaining(UNAVAILABLE),
    });

    // Token-only Share is never a Public source and has no duplication route.
    const shared = await hosted(`/api/files/${noteId}/shares`, "user_alice", {
      method: "POST",
      body: { allowDownload: true },
    });
    expect(shared.status).toBe(200);
    const token = (shared.json as { token: string }).token;
    const tokenDuplicate = await hosted(`/api/share/${token}/duplicate`, "user_bob", {
      method: "POST",
    });
    expect(tokenDuplicate.status).toBe(403);

    expect((await duplicateAttempt("alice-dup", "protected-note")).status).toBe(401);
    expect((await duplicateAttempt("alice-dup", "protected-note", "user_incomplete")).status).toBe(
      403,
    );

    const disabled = await publish("user_alice", noteId, false, true);
    expect(disabled.status).toBe(200);
    expect(await duplicateAttempt("alice-dup", "protected-note", "user_bob")).toMatchObject({
      status: 403,
      body: expect.stringContaining("downloads disabled"),
    });

    const enabled = await hosted(`/api/files/${noteId}/publication`, "user_alice", {
      method: "PATCH",
      body: { allowDownload: true },
    });
    expect(enabled.status).toBe(200);

    // Owner-only HTML site / generic upload is never duplicatable by a member.
    const site = await hosted("/api/files", "user_owner", {
      method: "POST",
      body: { name: "Owner site", kind: "static-site" },
    });
    expect(site.status).toBe(200);
    const siteId = (site.json as { id: string }).id;
    expect((await publish("user_owner", siteId, true)).status).toBe(200);
    expect(await duplicateAttempt("satryaputra", "owner-site", "user_bob")).toMatchObject({
      status: 403,
      body: expect.stringContaining("cannot be duplicated"),
    });

    // Suspended author's Public URL is unavailable.
    const ts = Date.now();
    sql(
      `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at)
       VALUES ('suspended-note', '${ids.suspended}', NULL, 'Suspended Note', 'notes', 1, 60, NULL, 0, 0, ${ts}, ${ts}, NULL, NULL, NULL);
       INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, allow_download, source, created_at, updated_at)
       VALUES ('pub-suspended', '${ids.suspended}', 'file', 'suspended-note', 'suspended-note', 1, 'direct', ${ts}, ${ts});`,
    );
    expect(await duplicateAttempt("suspended-dup", "suspended-note", "user_bob")).toMatchObject({
      status: 404,
      body: expect.stringContaining(UNAVAILABLE),
    });
  });

  it("rechecks download permission at action time from an already open page", async () => {
    const noteId = await createNote("user_alice", "Open Page Note");
    expect((await publish("user_alice", noteId, true)).status).toBe(200);
    const page = await guest("/api/public/alice-dup/items/open-page-note");
    expect(page.status).toBe(200);
    expect((page.json as { allowDownload: boolean }).allowDownload).toBe(true);

    expect(
      (
        await hosted(`/api/files/${noteId}/publication`, "user_alice", {
          method: "PATCH",
          body: { allowDownload: false },
        })
      ).status,
    ).toBe(200);
    expect(await duplicateAttempt("alice-dup", "open-page-note", "user_bob")).toMatchObject({
      status: 403,
      body: expect.stringContaining("downloads disabled"),
    });
    expect(countWhere("files", `owner = '${ids.bob}'`)).toBe(0);
  });

  it("charges capacity once and leaves no partial copy or stranded reservation on insufficient space", async () => {
    const noteId = await createNote("user_alice", "Quota Note");
    expect((await publish("user_alice", noteId, true)).status).toBe(200);
    const ts = Date.now();
    // 1 MB cap; seed a nearly full file so the copy cannot fit.
    sql(
      `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at)
       VALUES ('carol-fill', '${ids.carol}', NULL, 'Fill', 'notes', 1, 1048575, NULL, 0, 0, ${ts}, ${ts}, NULL, NULL, NULL);
       INSERT INTO file_storage_bytes (file_id, thumb_bytes, attachment_bytes) VALUES ('carol-fill', 0, 0);`,
    );
    const result = await duplicateAttempt("alice-dup", "quota-note", "user_carol");
    expect(result.status).toBe(413);
    expect(countWhere("files", `owner = '${ids.carol}' AND id <> 'carol-fill'`)).toBe(0);
    expect(countWhere("hosted_quota_holds", `user_id = '${ids.carol}'`)).toBe(0);
  });

  it("releases quota after an interrupted insert and permits a clean retry", async () => {
    const noteId = await createNote("user_alice", "Conflict Note");
    expect((await publish("user_alice", noteId, true)).status).toBe(200);
    const initialKeys = objectKeys();
    expect(initialKeys.some((key) => key.includes(noteId))).toBe(true);
    // Simulate another write winning after object upload and before the guarded insert.
    sql(`CREATE TRIGGER block_duplicate BEFORE INSERT ON files WHEN NEW.owner = '${ids.bob}'
        BEGIN SELECT RAISE(IGNORE); END;`);
    try {
      const conflict = await duplicateAttempt("alice-dup", "conflict-note", "user_bob");
      expect(conflict.status).toBe(409);
      expect(objectKeys()).toEqual(initialKeys);
      expect(countWhere("hosted_quota_holds", `user_id = '${ids.bob}'`)).toBe(0);
      expect(countWhere("files", `owner = '${ids.bob}'`)).toBe(0);
    } finally {
      sql("DROP TRIGGER block_duplicate");
    }
    const results = await Promise.all([
      duplicateAttempt("alice-dup", "conflict-note", "user_bob"),
      duplicateAttempt("alice-dup", "conflict-note", "user_bob"),
    ]);
    // A later snapshot can choose a fresh suffix. Matching snapshots must conflict.
    const successes = results.filter((result) => result.status === 200).length;
    expect(successes).toBeGreaterThan(0);
    expect(results.every((result) => result.status === 200 || result.status === 409)).toBe(true);
    expect(countWhere("files", `owner = '${ids.bob}'`)).toBe(successes);
    expect(
      fixture?.prepare("SELECT COUNT(DISTINCT name) AS n FROM files WHERE owner = ?").get(ids.bob)
        ?.n,
    ).toBe(successes);
    expect(objectKeys()).toHaveLength(initialKeys.length + successes);
    expect(countWhere("hosted_quota_holds", `user_id = '${ids.bob}'`)).toBe(0);
  });

  it("preserves self-hosted behavior and existing workspace duplication", async () => {
    const noteId = await createNote("user_alice", "Self Hosted Check");
    expect((await publish("user_alice", noteId, true)).status).toBe(200);
    const self = selfHostedWorker;
    if (!self) throw new Error("self-hosted worker missing");
    const selfDuplicate = await request(
      self,
      "/api/public/alice-dup/items/self-hosted-check/duplicate",
      { method: "POST", host: `localhost:${self.port}` },
    );
    expect(selfDuplicate.status).toBe(404);
    const publicRoute = await request(self, "/api/public/alice-dup/items/self-hosted-check", {
      host: `localhost:${self.port}`,
    });
    expect(publicRoute.status).toBe(404);

    const ownCopy = await hosted("/api/items/duplicate", "user_alice", {
      method: "POST",
      body: { items: [{ type: "file", id: noteId }] },
    });
    expect(ownCopy.status).toBe(200);
    expect((ownCopy.json as { files: Array<{ id: string }> }).files).toHaveLength(1);
  });
});
