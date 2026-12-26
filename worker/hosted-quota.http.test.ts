import { execFileSync } from "node:child_process";
import { createSign, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Unstable_DevWorker, unstable_dev } from "wrangler";

const ROOT = process.cwd();
const WRANGLER_BIN = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const WRANGLER_CONFIG = path.join(ROOT, "wrangler.toml");

const SESSION_SECRET = "hosted-quota-session-secret-0123456789abcdef";
const CLERK_SECRET = "sk_test_hosted_quota_fixture_not_a_real_secret";
const CLERK_PUBLISHABLE = "pk_test_hosted_quota_fixture";
const ISSUER = "https://clerk.hosted-quota.test";
const OWNER_GITHUB_ID = "9001";
const ADMIN_EMAIL = "admin@quota-self-hosted.test";
const ADMIN_PASSWORD = "admin-password-123";
const MB = 1024 * 1024;

vi.setConfig({ testTimeout: 60_000 });

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const JWT_KEY = publicKey.export({ type: "spki", format: "pem" }).toString().replace(/\n/g, "\\n");

type ClerkAccount = {
  clerkUserId: string;
  githubId: string;
  githubLogin: string;
};

const accounts = new Map<string, ClerkAccount>();
const ids = {
  owner: "user-owner-quota",
  alice: "user-alice-quota",
  bob: "user-bob-quota",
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
let imageWorker: Unstable_DevWorker | null = null;
let host = "";
let origin = "";
let imageHost = "";
let imageOrigin = "";
let imagePersistDir = "";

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

function sql(command: string, persist = persistDir): void {
  runWrangler([
    "d1",
    "execute",
    "DB",
    "--config",
    WRANGLER_CONFIG,
    "--local",
    "--persist-to",
    persist,
    "--command",
    command,
  ]);
}

function sqlFile(contents: string, persist = persistDir): void {
  const file = path.join(tempRoot, `seed-${Date.now()}-${Math.random().toString(16).slice(2)}.sql`);
  writeFileSync(file, contents);
  runWrangler([
    "d1",
    "execute",
    "DB",
    "--config",
    WRANGLER_CONFIG,
    "--local",
    "--persist-to",
    persist,
    "--file",
    file,
  ]);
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
        verification: {
          status: "verified",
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

function sessionToken(clerkUserId: string, audience = origin): string {
  const now = Math.floor(Date.now() / 1000);
  return signJwt({
    sub: clerkUserId,
    iss: ISSUER,
    azp: audience,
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
  cookie?: string;
  token?: string;
}

interface HttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: unknown;
}

interface UsagePayload {
  storageBytes: number;
  fileCount: number;
  folderCount: number;
  limits: {
    maxStorageBytes: number;
    maxFiles: number;
    maxFolders: number;
    maxDocumentBytes: number;
    maxAttachmentBytes: number;
  } | null;
}

function usageOf(result: HttpResult): UsagePayload {
  const usage = (result.json as { usage?: UsagePayload }).usage;
  if (!usage) throw new Error(`missing usage: ${result.body}`);
  return usage;
}

function request(
  target: Unstable_DevWorker,
  pathname: string,
  options: RequestOptions = {},
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (options.host) headers.host = options.host;
    if (options.cookie) headers.cookie = options.cookie;
    if (options.token) headers.authorization = `Bearer ${options.token}`;

    let payload: Buffer | undefined;
    if (options.body !== undefined) {
      if (Buffer.isBuffer(options.body) || options.body instanceof Uint8Array) {
        payload = Buffer.from(options.body);
      } else if (typeof options.body === "string") {
        payload = Buffer.from(options.body);
        if (!headers["content-type"]) headers["content-type"] = "text/plain";
      } else {
        payload = Buffer.from(JSON.stringify(options.body));
        if (!headers["content-type"]) headers["content-type"] = "application/json";
      }
      headers["content-length"] = String(payload?.byteLength ?? 0);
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

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** A real PNG padded to an exact byte size with an ancillary chunk before IEND. */
function pngBytes(size: number): Buffer {
  if (size <= PNG_1X1.byteLength) return PNG_1X1.subarray(0, size);
  const padLength = size - PNG_1X1.byteLength - 12;
  if (padLength < 0) throw new Error(`cannot build a valid PNG of ${size} bytes`);
  const type = Buffer.from("padt", "ascii");
  const data = Buffer.alloc(padLength);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(padLength, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([type, data])), 0);
  const pad = Buffer.concat([length, type, data, crc]);
  const iend = PNG_1X1.subarray(PNG_1X1.byteLength - 12);
  return Buffer.concat([PNG_1X1.subarray(0, PNG_1X1.byteLength - 12), pad, iend]);
}

function seedUser(id: string, email: string, admin: boolean, persist = persistDir): void {
  const ts = Date.now();
  sql(
    `INSERT INTO users (id, email, password_hash, first_name, last_name, is_admin, disabled, created_at, updated_at, last_login_at) VALUES ('${id}', '${email}', 'unusable-hosted-hash', 'Hosted', 'User', ${admin ? 1 : 0}, 0, ${ts}, ${ts}, NULL)`,
    persist,
  );
}

function seedIdentity(
  userId: string,
  clerkUserId: string,
  githubId: string,
  login: string,
  persist = persistDir,
): void {
  const ts = Date.now();
  sql(
    `INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at) VALUES ('${userId}', '${clerkUserId}', '${githubId}', '${login}', ${ts}, ${ts})`,
    persist,
  );
}

function wipeMembers(): void {
  const owners = `'${ids.alice}', '${ids.bob}', '${ids.owner}'`;
  sql(
    `DELETE FROM file_storage_bytes WHERE file_id IN (SELECT id FROM files WHERE owner IN (${owners})); DELETE FROM files WHERE owner IN (${owners}); DELETE FROM folders WHERE owner IN (${owners}); DELETE FROM hosted_quota_holds WHERE user_id IN (${owners}); DELETE FROM hosted_quota_usage WHERE user_id IN (${owners}); DELETE FROM hosted_rate_limits WHERE key LIKE 'write:%';`,
  );
  if (imagePersistDir) {
    sql(
      `DELETE FROM file_storage_bytes WHERE file_id IN (SELECT id FROM files WHERE owner IN (${owners})); DELETE FROM files WHERE owner IN (${owners}); DELETE FROM folders WHERE owner IN (${owners}); DELETE FROM hosted_quota_holds WHERE user_id IN (${owners}); DELETE FROM hosted_quota_usage WHERE user_id IN (${owners}); DELETE FROM hosted_rate_limits WHERE key LIKE 'write:%';`,
      imagePersistDir,
    );
  }
}

function seedOwnedFiles(
  owner: string,
  prefix: string,
  count: number,
  options: { knownCounters?: boolean; persist?: string; padIds?: boolean } = {},
): void {
  const persist = options.persist ?? persistDir;
  const ts = Date.now();
  const statements: string[] = [];
  for (let start = 0; start < count; start += 50) {
    const end = Math.min(count, start + 50);
    const files: string[] = [];
    const counters: string[] = [];
    for (let i = start; i < end; i += 1) {
      const id = options.padIds ? `${prefix}-${String(i).padStart(3, "0")}` : `${prefix}-${i}`;
      files.push(
        `('${id}', '${owner}', NULL, 'Bulk ${i}', 'notes', 1, 48, NULL, 0, 0, ${ts}, ${ts}, NULL, NULL, NULL)`,
      );
      counters.push(`('${id}', 0, 0)`);
    }
    statements.push(
      `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES ${files.join(",")};`,
    );
    if (options.knownCounters) {
      statements.push(
        `INSERT INTO file_storage_bytes (file_id, thumb_bytes, attachment_bytes) VALUES ${counters.join(",")};`,
      );
    }
  }
  sqlFile(statements.join("\n"), persist);
}

async function ownedFileCount(clerkUserId: string): Promise<number> {
  const live = await hosted("/api/files", clerkUserId);
  const trash = await hosted("/api/trash", clerkUserId);
  const liveFiles = (live.json as { files?: unknown[] }).files ?? [];
  const trashItems = (trash.json as { items?: Array<{ type: string }> }).items ?? [];
  return liveFiles.length + trashItems.filter((item) => item.type === "file").length;
}

async function ownedFolderCount(clerkUserId: string): Promise<number> {
  const live = await hosted("/api/folders", clerkUserId);
  const trash = await hosted("/api/trash", clerkUserId);
  const liveFolders = (live.json as { folders?: unknown[] }).folders ?? [];
  const trashItems = (trash.json as { items?: Array<{ type: string }> }).items ?? [];
  return liveFolders.length + trashItems.filter((item) => item.type === "folder").length;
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
    token: sessionToken(clerkUserId),
    headers: { origin, ...(options.headers ?? {}) },
  });
}

async function runScheduledReconcile(): Promise<void> {
  if (!worker) throw new Error("worker missing");
  const result = await request(worker, "/cdn-cgi/local/scheduled?cron=0+4+*+*+*", { host });
  expect(result.status).toBe(200);
}

async function imageHosted(
  pathname: string,
  clerkUserId: string,
  options: RequestOptions = {},
): Promise<HttpResult> {
  if (!imageWorker) throw new Error("image worker missing");
  return await request(imageWorker, pathname, {
    ...options,
    host: imageHost,
    token: sessionToken(clerkUserId, imageOrigin),
    headers: { origin: imageOrigin, ...(options.headers ?? {}) },
  });
}

beforeAll(async () => {
  tempRoot = mkdtempSync(path.join(tmpdir(), "notable-hosted-quota-"));
  persistDir = path.join(tempRoot, "state");
  selfHostedPersistDir = path.join(tempRoot, "self-hosted");
  imagePersistDir = path.join(tempRoot, "image-bounds");
  assetsDir = path.join(tempRoot, "assets");
  emptyEnvFile = path.join(tempRoot, "empty.env");
  mkdirSync(assetsDir, { recursive: true });
  writeFileSync(path.join(assetsDir, "index.html"), "<!doctype html><title>Notable</title>");
  writeFileSync(emptyEnvFile, "");

  runWrangler([
    "d1",
    "migrations",
    "apply",
    "DB",
    "--config",
    WRANGLER_CONFIG,
    "--local",
    "--persist-to",
    persistDir,
  ]);
  runWrangler([
    "d1",
    "migrations",
    "apply",
    "DB",
    "--config",
    WRANGLER_CONFIG,
    "--local",
    "--persist-to",
    selfHostedPersistDir,
  ]);
  runWrangler([
    "d1",
    "migrations",
    "apply",
    "DB",
    "--config",
    WRANGLER_CONFIG,
    "--local",
    "--persist-to",
    imagePersistDir,
  ]);

  await startClerkApi();
  accounts.set("user_owner", {
    clerkUserId: "user_owner",
    githubId: OWNER_GITHUB_ID,
    githubLogin: "satryaputra",
  });
  accounts.set("user_alice", {
    clerkUserId: "user_alice",
    githubId: "2001",
    githubLogin: "alice-notes",
  });
  accounts.set("user_bob", {
    clerkUserId: "user_bob",
    githubId: "2002",
    githubLogin: "bob-notes",
  });

  const seedHostedAccounts = (persist: string) => {
    seedUser(ids.owner, "owner@hosted-quota.test", true, persist);
    seedUser(ids.alice, "alice@hosted-quota.test", false, persist);
    seedUser(ids.bob, "bob@hosted-quota.test", false, persist);
    seedIdentity(ids.owner, "user_owner", OWNER_GITHUB_ID, "satryaputra", persist);
    seedIdentity(ids.alice, "user_alice", "2001", "alice-notes", persist);
    seedIdentity(ids.bob, "user_bob", "2002", "bob-notes", persist);
    const claimedAt = Date.now();
    sql(
      `INSERT INTO hosted_reserved_names (name, user_id, created_at) VALUES ('satryaputra', '${ids.owner}', ${claimedAt})`,
      persist,
    );
    sql(
      `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('alice-notes', '${ids.alice}', NULL, ${claimedAt})`,
      persist,
    );
    sql(
      `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('bob-notes', '${ids.bob}', NULL, ${claimedAt})`,
      persist,
    );
  };
  seedHostedAccounts(persistDir);
  seedHostedAccounts(imagePersistDir);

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
      SESSION_SECRET,
      CLERK_SECRET_KEY: CLERK_SECRET,
      CLERK_PUBLISHABLE_KEY: CLERK_PUBLISHABLE,
      CLERK_JWT_KEY: JWT_KEY,
      CLERK_ISSUER: ISSUER,
      CLERK_API_URL: clerkApiUrl,
      MAX_STORAGE_MB: "1",
      MAX_DOCUMENT_MB: "1",
      MAX_ATTACHMENT_MB: "1",
      MAX_FILES: "2",
      MAX_FOLDERS: "1",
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
      SUPER_ADMIN_EMAIL: ADMIN_EMAIL,
      SUPER_ADMIN_PASSWORD: ADMIN_PASSWORD,
      SESSION_SECRET,
      MAX_STORAGE_MB: "1",
      MAX_DOCUMENT_MB: "1",
      MAX_ATTACHMENT_MB: "1",
      MAX_FILES: "2",
      MAX_FOLDERS: "1",
    },
    logLevel: "none",
    experimental: {
      disableExperimentalWarning: true,
      showInteractiveDevSession: false,
    },
  });

  const imagePort = await getFreePort();
  imageHost = `localhost:${imagePort}`;
  imageOrigin = `http://${imageHost}`;
  imageWorker = await unstable_dev(path.join(ROOT, "worker", "index.ts"), {
    config: WRANGLER_CONFIG,
    envFiles: [emptyEnvFile],
    persistTo: imagePersistDir,
    assets: assetsDir,
    port: imagePort,
    local: true,
    vars: {
      DEPLOYMENT_MODE: "hosted",
      HOSTED_DOMAIN: imageOrigin,
      REGISTRATION_ENABLED: "false",
      OWNER_GITHUB_ID,
      SESSION_SECRET,
      CLERK_SECRET_KEY: CLERK_SECRET,
      CLERK_PUBLISHABLE_KEY: CLERK_PUBLISHABLE,
      CLERK_JWT_KEY: JWT_KEY,
      CLERK_ISSUER: ISSUER,
      CLERK_API_URL: clerkApiUrl,
      MAX_STORAGE_MB: "4",
      MAX_DOCUMENT_MB: "2",
      MAX_ATTACHMENT_MB: "1",
      MAX_FILES: "8",
      MAX_FOLDERS: "4",
    },
    logLevel: "none",
    experimental: {
      disableExperimentalWarning: true,
      showInteractiveDevSession: false,
    },
  });
}, 420_000);

afterAll(async () => {
  await worker?.stop();
  await selfHostedWorker?.stop();
  await imageWorker?.stop();
  await new Promise<void>((resolve) => clerkApi?.close(() => resolve()) ?? resolve());
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

beforeEach(() => {
  wipeMembers();
}, 60_000);

describe("hosted member quota enforcement", () => {
  it("enforces file and folder counts and still counts Trash until purge", async () => {
    const first = await hosted("/api/files", "user_alice", {
      method: "POST",
      body: { name: "One", kind: "notes" },
    });
    const second = await hosted("/api/files", "user_alice", {
      method: "POST",
      body: { name: "Two", kind: "notes" },
    });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);

    const blocked = await hosted("/api/files", "user_alice", {
      method: "POST",
      body: { name: "Three", kind: "notes" },
    });
    expect(blocked.status).toBe(413);
    expect(await ownedFileCount("user_alice")).toBe(2);

    const firstId = (first.json as { id: string }).id;
    const trashed = await hosted(`/api/files/${firstId}`, "user_alice", { method: "DELETE" });
    expect(trashed.status).toBe(200);
    const stillBlocked = await hosted("/api/files", "user_alice", {
      method: "POST",
      body: { name: "After trash", kind: "notes" },
    });
    expect(stillBlocked.status).toBe(413);
    expect(await ownedFileCount("user_alice")).toBe(2);

    const purged = await hosted("/api/items/purge", "user_alice", {
      method: "POST",
      body: { items: [{ type: "file", id: firstId }] },
    });
    expect(purged.status).toBe(200);
    const afterPurge = await hosted("/api/files", "user_alice", {
      method: "POST",
      body: { name: "After purge", kind: "notes" },
    });
    expect(afterPurge.status).toBe(200);

    const folder = await hosted("/api/folders", "user_alice", {
      method: "POST",
      body: { name: "Only folder" },
    });
    expect(folder.status).toBe(200);
    const extraFolder = await hosted("/api/folders", "user_alice", {
      method: "POST",
      body: { name: "Too many" },
    });
    expect(extraFolder.status).toBe(413);
    expect(await ownedFolderCount("user_alice")).toBe(1);
  });

  it("refuses oversized documents and attachments without creating or overwriting data", async () => {
    const created = await hosted("/api/files", "user_bob", {
      method: "POST",
      body: { name: "Doc", kind: "notes" },
    });
    expect(created.status).toBe(200);
    const fileId = (created.json as { id: string }).id;
    const original = await hosted(`/api/files/${fileId}`, "user_bob");
    expect(original.status).toBe(200);

    const oversized = await hosted(`/api/files/${fileId}`, "user_bob", {
      method: "PUT",
      body: notesBlob("x".repeat(MB + 64)),
    });
    expect(oversized.status).toBe(413);
    const afterRefuse = await hosted(`/api/files/${fileId}`, "user_bob");
    expect(afterRefuse.status).toBe(200);
    expect(afterRefuse.body).toBe(original.body);

    const upload = await hosted("/api/files/upload?name=too-big.txt", "user_bob", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "y".repeat(MB + 8),
    });
    expect(upload.status).toBe(403);
    expect(await ownedFileCount("user_bob")).toBe(1);

    const attachment = await hosted(`/api/files/${fileId}/attachments?name=big.png`, "user_bob", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: pngBytes(MB + 8),
    });
    expect(attachment.status).toBe(413);
    const listed = await hosted(`/api/files/${fileId}/attachments`, "user_bob");
    expect(listed.status).toBe(200);
    expect(listed.json).toEqual({ attachments: [] });
  });

  it("counts attachment bytes toward storage and refuses copies that would exceed a limit", async () => {
    const created = await hosted("/api/files", "user_bob", {
      method: "POST",
      body: { name: "Note", kind: "notes" },
    });
    expect(created.status).toBe(200);
    const fileId = (created.json as { id: string }).id;

    const attachment = await hosted(`/api/files/${fileId}/attachments?name=pic.png`, "user_bob", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: pngBytes(Math.floor(MB * 0.7)),
    });
    expect(attachment.status).toBe(200);

    const upload = await hosted(`/api/files/${fileId}/attachments?name=chunk.png`, "user_bob", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: pngBytes(Math.floor(MB * 0.4)),
    });
    expect(upload.status).toBe(413);
    expect(await ownedFileCount("user_bob")).toBe(1);

    const copy = await hosted("/api/items/duplicate", "user_bob", {
      method: "POST",
      body: { items: [{ type: "file", id: fileId }] },
    });
    expect(copy.status).toBe(413);
    expect(await ownedFileCount("user_bob")).toBe(1);
  });

  it("reserves storage before accepting simultaneous uploads", async () => {
    const created = await hosted("/api/files", "user_bob", {
      method: "POST",
      body: { name: "Concurrent", kind: "notes" },
    });
    expect(created.status).toBe(200);
    const fileId = (created.json as { id: string }).id;
    const responses = await Promise.all(
      ["first", "second"].map((name) =>
        hosted(`/api/files/${fileId}/attachments?name=${name}.png`, "user_bob", {
          method: "POST",
          headers: { "content-type": "image/png" },
          body: pngBytes(Math.floor(MB * 0.6)),
        }),
      ),
    );
    expect(responses.map((r) => r.status).sort()).toEqual([200, 413]);
    expect(await ownedFileCount("user_bob")).toBe(1);
  });

  it("counts thumbnail bytes toward storage and reserves only replacement growth", async () => {
    const created = await hosted("/api/files", "user_bob", {
      method: "POST",
      body: { name: "Thumb note", kind: "notes" },
    });
    expect(created.status).toBe(200);
    const fileId = (created.json as { id: string }).id;

    const thumb = await hosted(`/api/files/${fileId}/thumb`, "user_bob", {
      method: "PUT",
      headers: { "content-type": "image/svg+xml" },
      body: "t".repeat(Math.floor(MB * 0.7)),
    });
    expect(thumb.status).toBe(200);

    const upload = await hosted(`/api/files/${fileId}/attachments?name=chunk.png`, "user_bob", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: pngBytes(Math.floor(MB * 0.4)),
    });
    expect(upload.status).toBe(413);
    expect(await ownedFileCount("user_bob")).toBe(1);

    const shrunk = await hosted(`/api/files/${fileId}/thumb`, "user_bob", {
      method: "PUT",
      headers: { "content-type": "image/svg+xml" },
      body: "s".repeat(Math.floor(MB * 0.2)),
    });
    expect(shrunk.status).toBe(200);

    const filled = await hosted(`/api/files/${fileId}/attachments?name=chunk.png`, "user_bob", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: pngBytes(Math.floor(MB * 0.75)),
    });
    expect(filled.status).toBe(200);

    const tooBig = await hosted(`/api/files/${fileId}/thumb`, "user_bob", {
      method: "PUT",
      headers: { "content-type": "image/svg+xml" },
      body: "x".repeat(Math.floor(MB * 0.5)),
    });
    expect(tooBig.status).toBe(413);
    const kept = await hosted(`/api/files/${fileId}/thumb`, "user_bob");
    expect(kept.status).toBe(200);
    expect(kept.body.length).toBe(Math.floor(MB * 0.2));

    const smaller = await hosted(`/api/files/${fileId}/thumb`, "user_bob", {
      method: "PUT",
      headers: { "content-type": "image/svg+xml" },
      body: "n".repeat(Math.floor(MB * 0.1)),
    });
    expect(smaller.status).toBe(200);
  });

  it("backfills preexisting attachment and thumbnail bytes from R2", async () => {
    const created = await hosted("/api/files", "user_bob", {
      method: "POST",
      body: { name: "Legacy", kind: "notes" },
    });
    expect(created.status).toBe(200);
    const fileId = (created.json as { id: string }).id;

    const attachment = await hosted(`/api/files/${fileId}/attachments?name=pic.png`, "user_bob", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: pngBytes(Math.floor(MB * 0.45)),
    });
    expect(attachment.status).toBe(200);
    const thumb = await hosted(`/api/files/${fileId}/thumb`, "user_bob", {
      method: "PUT",
      headers: { "content-type": "image/svg+xml" },
      body: "t".repeat(Math.floor(MB * 0.3)),
    });
    expect(thumb.status).toBe(200);

    sql(`DELETE FROM file_storage_bytes WHERE file_id = '${fileId}'`);

    const extra = await hosted(`/api/files/${fileId}/attachments?name=extra.png`, "user_bob", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: pngBytes(Math.floor(MB * 0.3)),
    });
    expect(extra.status).toBe(413);
  });

  it("reclaims thumbnail and attachment bytes after purge", async () => {
    const created = await hosted("/api/files", "user_bob", {
      method: "POST",
      body: { name: "Purge me", kind: "notes" },
    });
    expect(created.status).toBe(200);
    const fileId = (created.json as { id: string }).id;
    const attachment = await hosted(`/api/files/${fileId}/attachments?name=pic.png`, "user_bob", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: pngBytes(Math.floor(MB * 0.5)),
    });
    expect(attachment.status).toBe(200);
    const thumb = await hosted(`/api/files/${fileId}/thumb`, "user_bob", {
      method: "PUT",
      headers: { "content-type": "image/svg+xml" },
      body: "t".repeat(Math.floor(MB * 0.3)),
    });
    expect(thumb.status).toBe(200);

    const blocked = await hosted(`/api/files/${fileId}/attachments?name=chunk.png`, "user_bob", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: pngBytes(Math.floor(MB * 0.3)),
    });
    expect(blocked.status).toBe(413);

    const trashed = await hosted(`/api/files/${fileId}`, "user_bob", { method: "DELETE" });
    expect(trashed.status).toBe(200);
    const replacement = await hosted("/api/files", "user_bob", {
      method: "POST",
      body: { name: "After trash", kind: "notes" },
    });
    expect(replacement.status).toBe(200);
    const replacementId = (replacement.json as { id: string }).id;
    const stillBlocked = await hosted(
      `/api/files/${replacementId}/attachments?name=chunk.png`,
      "user_bob",
      {
        method: "POST",
        headers: { "content-type": "image/png" },
        body: pngBytes(Math.floor(MB * 0.3)),
      },
    );
    expect(stillBlocked.status).toBe(413);

    const purged = await hosted("/api/items/purge", "user_bob", {
      method: "POST",
      body: { items: [{ type: "file", id: fileId }] },
    });
    expect(purged.status).toBe(200);
    const afterPurge = await hosted("/api/files", "user_bob", {
      method: "POST",
      body: { name: "After purge", kind: "notes" },
    });
    expect(afterPurge.status).toBe(200);
  });

  it("does not leave a copy when storage metadata cannot be committed", async () => {
    const created = await hosted("/api/files", "user_bob", {
      method: "POST",
      body: { name: "Original", kind: "notes" },
    });
    expect(created.status).toBe(200);
    const fileId = (created.json as { id: string }).id;
    sql(`CREATE TRIGGER reject_copy_bytes BEFORE INSERT ON file_storage_bytes
         WHEN NEW.file_id != '${fileId}' BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END;`);
    try {
      const copy = await hosted("/api/items/duplicate", "user_bob", {
        method: "POST",
        body: { items: [{ type: "file", id: fileId }] },
      });
      expect(copy.status).toBeGreaterThanOrEqual(500);
      expect(await ownedFileCount("user_bob")).toBe(1);
    } finally {
      sql("DROP TRIGGER IF EXISTS reject_copy_bytes");
    }
  });

  it("counts duplicate copies by rewritten blobs, images and thumbnails", async () => {
    const created = await hosted("/api/files", "user_bob", {
      method: "POST",
      body: { name: "Copy me", kind: "notes" },
    });
    expect(created.status).toBe(200);
    const fileId = (created.json as { id: string }).id;
    const attachment = await hosted(`/api/files/${fileId}/attachments?name=pic.png`, "user_bob", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: pngBytes(Math.floor(MB * 0.35)),
    });
    expect(attachment.status).toBe(200);
    const thumb = await hosted(`/api/files/${fileId}/thumb`, "user_bob", {
      method: "PUT",
      headers: { "content-type": "image/svg+xml" },
      body: "t".repeat(Math.floor(MB * 0.25)),
    });
    expect(thumb.status).toBe(200);

    const copy = await hosted("/api/items/duplicate", "user_bob", {
      method: "POST",
      body: { items: [{ type: "file", id: fileId }] },
    });
    expect(copy.status).toBe(413);
    expect(await ownedFileCount("user_bob")).toBe(1);
  });

  it("counts attachments on different notes together", async () => {
    const ids: string[] = [];
    for (const name of ["First", "Second"]) {
      const note = await hosted("/api/files", "user_bob", {
        method: "POST",
        body: { name, kind: "notes" },
      });
      expect(note.status).toBe(200);
      const id = (note.json as { id: string }).id;
      ids.push(id);
      const upload = await hosted(`/api/files/${id}/attachments?name=pic.png`, "user_bob", {
        method: "POST",
        headers: { "content-type": "image/png" },
        body: pngBytes(Math.floor(MB * 0.4)),
      });
      expect(upload.status).toBe(200);
    }
    const extra = await hosted(`/api/files/${ids[0]}/attachments?name=extra.png`, "user_bob", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: pngBytes(Math.floor(MB * 0.3)),
    });
    expect(extra.status).toBe(413);
  });

  it("allows a non-growing edit at capacity and admits only one of two concurrent creates", async () => {
    const first = await hosted("/api/files", "user_alice", {
      method: "POST",
      body: { name: "Keep", kind: "notes" },
    });
    expect(first.status).toBe(200);
    const fileId = (first.json as { id: string }).id;
    const initial = await hosted(`/api/files/${fileId}`, "user_alice", {
      method: "PUT",
      body: notesBlob("x".repeat(4000)),
    });
    expect(initial.status).toBe(200);

    const [left, right] = await Promise.all([
      hosted("/api/files", "user_alice", {
        method: "POST",
        body: { name: "Race A", kind: "notes" },
      }),
      hosted("/api/files", "user_alice", {
        method: "POST",
        body: { name: "Race B", kind: "notes" },
      }),
    ]);
    const statuses = [left.status, right.status].sort();
    expect(statuses).toEqual([200, 413]);
    expect(await ownedFileCount("user_alice")).toBe(2);

    // Now at the 2-file limit: a shrinking edit must still succeed.
    const shrunk = await hosted(`/api/files/${fileId}`, "user_alice", {
      method: "PUT",
      body: notesBlob("small"),
    });
    expect(shrunk.status).toBe(200);
  });

  it("exempts the hosted Owner from member quotas", async () => {
    for (const name of ["Owner 1", "Owner 2", "Owner 3"]) {
      const created = await hosted("/api/files", "user_owner", {
        method: "POST",
        body: { name, kind: "notes" },
      });
      expect(created.status).toBe(200);
    }
    expect(await ownedFileCount("user_owner")).toBe(3);

    const folderA = await hosted("/api/folders", "user_owner", {
      method: "POST",
      body: { name: "Owner A" },
    });
    const folderB = await hosted("/api/folders", "user_owner", {
      method: "POST",
      body: { name: "Owner B" },
    });
    expect(folderA.status).toBe(200);
    expect(folderB.status).toBe(200);

    const created = await hosted("/api/files", "user_owner", {
      method: "POST",
      body: { name: "Owner copy source", kind: "notes" },
    });
    expect(created.status).toBe(200);
    const fileId = (created.json as { id: string }).id;
    const attachment = await hosted(`/api/files/${fileId}/attachments?name=pic.png`, "user_owner", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: pngBytes(Math.floor(MB * 0.7)),
    });
    expect(attachment.status).toBe(200);
    const copy = await hosted("/api/items/duplicate", "user_owner", {
      method: "POST",
      body: { items: [{ type: "file", id: fileId }] },
    });
    expect(copy.status).toBe(200);
  });

  it("reports usage that matches later reads, including Trash until purge", async () => {
    const empty = await hosted("/api/me", "user_alice");
    expect(empty.status).toBe(200);
    expect(usageOf(empty)).toMatchObject({
      storageBytes: 0,
      fileCount: 0,
      folderCount: 0,
      limits: {
        maxStorageBytes: MB,
        maxFiles: 2,
        maxFolders: 1,
        maxDocumentBytes: MB,
        maxAttachmentBytes: MB,
      },
    });

    const created = await hosted("/api/files", "user_alice", {
      method: "POST",
      body: { name: "Counted", kind: "notes" },
    });
    expect(created.status).toBe(200);
    const fileId = (created.json as { id: string; sizeBytes: number }).id;
    const sizeBytes = (created.json as { sizeBytes: number }).sizeBytes;
    const folder = await hosted("/api/folders", "user_alice", {
      method: "POST",
      body: { name: "Counted folder" },
    });
    expect(folder.status).toBe(200);

    const afterCreate = usageOf(await hosted("/api/me", "user_alice"));
    expect(afterCreate.fileCount).toBe(1);
    expect(afterCreate.folderCount).toBe(1);
    expect(afterCreate.storageBytes).toBe(sizeBytes);

    const trashed = await hosted(`/api/files/${fileId}`, "user_alice", { method: "DELETE" });
    expect(trashed.status).toBe(200);
    const afterTrash = usageOf(await hosted("/api/me", "user_alice"));
    expect(afterTrash.fileCount).toBe(1);
    expect(afterTrash.storageBytes).toBe(sizeBytes);

    const restored = await hosted("/api/items/restore", "user_alice", {
      method: "POST",
      body: { items: [{ type: "file", id: fileId }] },
    });
    expect(restored.status).toBe(200);
    const readable = await hosted(`/api/files/${fileId}`, "user_alice");
    expect(readable.status).toBe(200);
    const afterRestore = usageOf(await hosted("/api/me", "user_alice"));
    expect(afterRestore.fileCount).toBe(1);
    expect(afterRestore.storageBytes).toBe(sizeBytes);

    const trashedAgain = await hosted(`/api/files/${fileId}`, "user_alice", { method: "DELETE" });
    expect(trashedAgain.status).toBe(200);
    const purged = await hosted("/api/items/purge", "user_alice", {
      method: "POST",
      body: { items: [{ type: "file", id: fileId }] },
    });
    expect(purged.status).toBe(200);
    const afterPurge = usageOf(await hosted("/api/me", "user_alice"));
    expect(afterPurge.fileCount).toBe(0);
    expect(afterPurge.storageBytes).toBe(0);
    expect(afterPurge.folderCount).toBe(1);
  });

  it("allows reading and a non-growing save at storage capacity, and refuses growth", async () => {
    const created = await hosted("/api/files", "user_bob", {
      method: "POST",
      body: { name: "Fill", kind: "notes" },
    });
    expect(created.status).toBe(200);
    const fileId = (created.json as { id: string }).id;
    const before = usageOf(await hosted("/api/me", "user_bob"));
    const filled = await hosted(`/api/files/${fileId}/attachments?name=fill.png`, "user_bob", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: pngBytes(MB - before.storageBytes - 1500),
    });
    expect(filled.status).toBe(200);

    const readable = await hosted(`/api/files/${fileId}`, "user_bob");
    expect(readable.status).toBe(200);
    const shrunk = await hosted(`/api/files/${fileId}`, "user_bob", {
      method: "PUT",
      body: notesBlob("small"),
    });
    expect(shrunk.status).toBe(200);
    const grown = await hosted(`/api/files/${fileId}`, "user_bob", {
      method: "PUT",
      body: notesBlob("x".repeat(8000)),
    });
    expect(grown.status).toBe(413);
    const kept = await hosted(`/api/files/${fileId}`, "user_bob");
    expect(kept.body).toBe(notesBlob("small"));
  });

  it("accepts a document at the size limit and refuses one byte over", async () => {
    const created = await hosted("/api/files", "user_bob", {
      method: "POST",
      body: { name: "Sized", kind: "notes" },
    });
    expect(created.status).toBe(200);
    const fileId = (created.json as { id: string }).id;
    const wrapper = notesBlob("");
    const atLimit = notesBlob("a".repeat(MB - Buffer.byteLength(wrapper)));
    expect(Buffer.byteLength(atLimit)).toBe(MB);
    const saved = await hosted(`/api/files/${fileId}`, "user_bob", {
      method: "PUT",
      body: atLimit,
    });
    expect(saved.status).toBe(200);
    const over = await hosted(`/api/files/${fileId}`, "user_bob", {
      method: "PUT",
      body: notesBlob("a".repeat(MB - Buffer.byteLength(wrapper) + 1)),
    });
    expect(over.status).toBe(413);
    const kept = await hosted(`/api/files/${fileId}`, "user_bob");
    expect(kept.body).toBe(atLimit);
  });

  it("reconciles stale attachment counters from R2 before reporting usage", async () => {
    const created = await hosted("/api/files", "user_bob", {
      method: "POST",
      body: { name: "Stale", kind: "notes" },
    });
    expect(created.status).toBe(200);
    const fileId = (created.json as { id: string; sizeBytes: number }).id;
    const sizeBytes = (created.json as { sizeBytes: number }).sizeBytes;
    const attachmentBytes = Math.floor(MB * 0.4);
    const attachment = await hosted(`/api/files/${fileId}/attachments?name=pic.png`, "user_bob", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: pngBytes(attachmentBytes),
    });
    expect(attachment.status).toBe(200);

    sql(`UPDATE file_storage_bytes SET attachment_bytes = 0 WHERE file_id = '${fileId}'`);
    const stale = usageOf(await hosted("/api/me", "user_bob"));
    expect(stale.storageBytes).toBe(sizeBytes);

    const extra = await hosted(`/api/files/${fileId}/attachments?name=extra.png`, "user_bob", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: pngBytes(Math.floor(MB * 0.7)),
    });
    expect(extra.status).toBe(413);
    const listed = await hosted(`/api/files/${fileId}/attachments`, "user_bob");
    expect((listed.json as { attachments: unknown[] }).attachments).toHaveLength(1);
    const usage = usageOf(await hosted("/api/me", "user_bob"));
    expect(usage.storageBytes).toBe(sizeBytes + attachmentBytes);
  });

  it("does not remeasure unrelated files when a member saves", async () => {
    const staleNote = await hosted("/api/files", "user_bob", {
      method: "POST",
      body: { name: "Stale other", kind: "notes" },
    });
    const liveNote = await hosted("/api/files", "user_bob", {
      method: "POST",
      body: { name: "Live save", kind: "notes" },
    });
    expect(staleNote.status).toBe(200);
    expect(liveNote.status).toBe(200);
    const staleId = (staleNote.json as { id: string; sizeBytes: number }).id;
    const liveId = (liveNote.json as { id: string }).id;
    const staleSize = (staleNote.json as { sizeBytes: number }).sizeBytes;
    const attachmentBytes = Math.floor(MB * 0.4);
    const attachment = await hosted(
      `/api/files/${staleId}/attachments?name=other.png`,
      "user_bob",
      {
        method: "POST",
        headers: { "content-type": "image/png" },
        body: pngBytes(attachmentBytes),
      },
    );
    expect(attachment.status).toBe(200);
    sql(`UPDATE file_storage_bytes SET attachment_bytes = 0 WHERE file_id = '${staleId}'`);

    const saved = await hosted(`/api/files/${liveId}`, "user_bob", {
      method: "PUT",
      body: notesBlob("saved"),
    });
    expect(saved.status).toBe(200);
    const afterSave = usageOf(await hosted("/api/me", "user_bob"));
    const savedSize = Buffer.byteLength(notesBlob("saved"));
    expect(afterSave.storageBytes).toBe(staleSize + savedSize);

    const extra = await hosted(`/api/files/${staleId}/attachments?name=again.png`, "user_bob", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: pngBytes(Math.floor(MB * 0.7)),
    });
    expect(extra.status).toBe(413);
    const listed = await hosted(`/api/files/${staleId}/attachments`, "user_bob");
    expect((listed.json as { attachments: unknown[] }).attachments).toHaveLength(1);
    const usage = usageOf(await hosted("/api/me", "user_bob"));
    expect(usage.storageBytes).toBe(staleSize + savedSize + attachmentBytes);
  });

  it("reconciles stale known counters beyond the first scheduled batch", async () => {
    seedOwnedFiles(ids.bob, "recon-bob", 250, { knownCounters: true, padIds: true });
    const fileId = "recon-bob-249";
    const attachmentBytes = Math.floor(MB * 0.2);
    const attachment = await hosted(`/api/files/${fileId}/attachments?name=late.png`, "user_bob", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: pngBytes(attachmentBytes),
    });
    expect(attachment.status).toBe(200);
    sql(`UPDATE file_storage_bytes SET attachment_bytes = 0 WHERE file_id = '${fileId}'`);

    const stale = usageOf(await hosted("/api/me", "user_bob"));
    expect(stale.fileCount).toBe(250);
    expect(stale.storageBytes).toBe(250 * 48);

    await runScheduledReconcile();
    const afterFirst = usageOf(await hosted("/api/me", "user_bob"));
    expect(afterFirst.storageBytes).toBe(250 * 48);

    let repaired = afterFirst.storageBytes;
    for (let i = 0; i < 4; i += 1) {
      await runScheduledReconcile();
      repaired = usageOf(await hosted("/api/me", "user_bob")).storageBytes;
      if (repaired === 250 * 48 + attachmentBytes) break;
    }
    expect(repaired).toBe(250 * 48 + attachmentBytes);
  });

  it("skips scheduled rewrites while a hold is live and repairs them on a later run", async () => {
    seedOwnedFiles(ids.bob, "hold-bob", 250, { knownCounters: true, padIds: true });
    const fileId = "hold-bob-249";
    const attachmentBytes = Math.floor(MB * 0.2);
    const attachment = await hosted(`/api/files/${fileId}/attachments?name=held.png`, "user_bob", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: pngBytes(attachmentBytes),
    });
    expect(attachment.status).toBe(200);
    sql(`UPDATE file_storage_bytes SET attachment_bytes = 0 WHERE file_id = '${fileId}'`);

    const ts = Date.now();
    sql(`INSERT OR IGNORE INTO hosted_quota_usage (user_id, revision) VALUES ('${ids.bob}', 0)`);
    sql(
      `INSERT INTO hosted_quota_holds (id, user_id, bytes, files, folders, created_at, expires_at) VALUES ('hold-recon', '${ids.bob}', 0, 0, 0, ${ts}, ${ts + 120_000})`,
    );

    for (let i = 0; i < 5; i += 1) await runScheduledReconcile();
    const blocked = usageOf(await hosted("/api/me", "user_bob"));
    expect(blocked.storageBytes).toBe(250 * 48);

    sql(`UPDATE hosted_quota_holds SET expires_at = ${ts - 1} WHERE id = 'hold-recon'`);
    let repaired = blocked.storageBytes;
    for (let i = 0; i < 5; i += 1) {
      await runScheduledReconcile();
      repaired = usageOf(await hosted("/api/me", "user_bob")).storageBytes;
      if (repaired === 250 * 48 + attachmentBytes) break;
    }
    expect(repaired).toBe(250 * 48 + attachmentBytes);
  });

  it("keeps member usage reads on cached counters until scheduled reconciliation", async () => {
    seedOwnedFiles(ids.bob, "legacy-recon", 1, { knownCounters: true });
    const fileId = "legacy-recon-0";
    const attachmentBytes = Math.floor(MB * 0.2);
    const attachment = await hosted(
      `/api/files/${fileId}/attachments?name=legacy.png`,
      "user_bob",
      {
        method: "POST",
        headers: { "content-type": "image/png" },
        body: pngBytes(attachmentBytes),
      },
    );
    expect(attachment.status).toBe(200);
    sql(`DELETE FROM file_storage_bytes WHERE file_id = '${fileId}'`);

    const before = usageOf(await hosted("/api/me", "user_bob"));
    expect(before.storageBytes).toBe(48);

    let after = before;
    for (let i = 0; i < 5; i += 1) {
      await runScheduledReconcile();
      after = usageOf(await hosted("/api/me", "user_bob"));
      if (after.storageBytes === 48 + attachmentBytes) break;
    }
    expect(after.storageBytes).toBe(48 + attachmentBytes);
  });

  it("lets a member read usage and save with 500 known files without rewriting counters", async () => {
    const created = await hosted("/api/files", "user_alice", {
      method: "POST",
      body: { name: "Live note", kind: "notes" },
    });
    expect(created.status).toBe(200);
    const fileId = (created.json as { id: string }).id;
    seedOwnedFiles(ids.alice, "bulk-alice", 499, { knownCounters: true });

    sql(`CREATE TRIGGER reject_known_storage_rewrite BEFORE UPDATE ON file_storage_bytes
         WHEN OLD.thumb_bytes IS NOT NULL AND OLD.attachment_bytes IS NOT NULL
         BEGIN SELECT RAISE(ABORT, 'known storage counters must not be rewritten'); END;`);
    try {
      const me = await hosted("/api/me", "user_alice");
      expect(me.status).toBe(200);
      expect(usageOf(me).fileCount).toBe(500);

      const readable = await hosted(`/api/files/${fileId}`, "user_alice");
      expect(readable.status).toBe(200);

      const saved = await hosted(`/api/files/${fileId}`, "user_alice", {
        method: "PUT",
        body: notesBlob("saved"),
      });
      expect(saved.status).toBe(200);
    } finally {
      sql("DROP TRIGGER IF EXISTS reject_known_storage_rewrite");
    }
  });

  it("does not block Owner sign-in when legacy files have no storage counters", async () => {
    seedOwnedFiles(ids.owner, "legacy-owner", 500);
    sql(`CREATE TRIGGER reject_owner_storage_backfill BEFORE INSERT ON file_storage_bytes
         BEGIN SELECT RAISE(ABORT, 'owner sign-in must not backfill storage'); END;`);
    try {
      const me = await hosted("/api/me", "user_owner");
      expect(me.status).toBe(200);
      expect(usageOf(me).fileCount).toBe(500);
      expect(usageOf(me).limits).toBeNull();
    } finally {
      sql("DROP TRIGGER IF EXISTS reject_owner_storage_backfill");
    }
  });

  it("does not leave an attachment or stranded usage after a failed metadata commit", async () => {
    const created = await hosted("/api/files", "user_bob", {
      method: "POST",
      body: { name: "Fail attach", kind: "notes" },
    });
    expect(created.status).toBe(200);
    const fileId = (created.json as { id: string; sizeBytes: number }).id;
    const sizeBytes = (created.json as { sizeBytes: number }).sizeBytes;
    sql(`CREATE TRIGGER reject_attachment_bytes BEFORE UPDATE ON file_storage_bytes
         WHEN NEW.file_id = '${fileId}' AND OLD.attachment_bytes IS NOT NULL
           AND NEW.attachment_bytes > OLD.attachment_bytes
         BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END;`);
    try {
      const upload = await hosted(`/api/files/${fileId}/attachments?name=pic.png`, "user_bob", {
        method: "POST",
        headers: { "content-type": "image/png" },
        body: pngBytes(Math.floor(MB * 0.3)),
      });
      expect(upload.status).toBeGreaterThanOrEqual(500);
      const listed = await hosted(`/api/files/${fileId}/attachments`, "user_bob");
      expect(listed.json).toEqual({ attachments: [] });
      const usage = usageOf(await hosted("/api/me", "user_bob"));
      expect(usage.storageBytes).toBe(sizeBytes);
      expect(usage.fileCount).toBe(1);
    } finally {
      sql("DROP TRIGGER IF EXISTS reject_attachment_bytes");
    }
  });

  it("keeps capacity reserved for a live write and reclaims it after the hold expires", async () => {
    const created = await hosted("/api/files", "user_bob", {
      method: "POST",
      body: { name: "Hold", kind: "notes" },
    });
    expect(created.status).toBe(200);
    const fileId = (created.json as { id: string }).id;
    const before = usageOf(await hosted("/api/me", "user_bob"));
    const remaining = MB - before.storageBytes;
    expect(remaining).toBeGreaterThan(4096);

    const ts = Date.now();
    sql(`INSERT OR IGNORE INTO hosted_quota_usage (user_id, revision) VALUES ('${ids.bob}', 0)`);
    sql(
      `INSERT INTO hosted_quota_holds (id, user_id, bytes, files, folders, created_at, expires_at) VALUES ('hold-interrupt', '${ids.bob}', ${remaining}, 0, 0, ${ts}, ${ts + 120_000})`,
    );

    const blocked = await hosted(`/api/files/${fileId}/attachments?name=blocked.png`, "user_bob", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: pngBytes(Math.min(remaining, Math.floor(MB * 0.2))),
    });
    expect(blocked.status).toBe(413);
    const listedBlocked = await hosted(`/api/files/${fileId}/attachments`, "user_bob");
    expect(listedBlocked.json).toEqual({ attachments: [] });

    sql(`UPDATE hosted_quota_holds SET expires_at = ${ts - 1} WHERE id = 'hold-interrupt'`);
    const recovered = await hosted(
      `/api/files/${fileId}/attachments?name=recovered.png`,
      "user_bob",
      {
        method: "POST",
        headers: { "content-type": "image/png" },
        body: pngBytes(Math.min(remaining, Math.floor(MB * 0.2))),
      },
    );
    expect(recovered.status).toBe(200);
    const after = usageOf(await hosted("/api/me", "user_bob"));
    expect(after.storageBytes).toBe(
      before.storageBytes + Math.min(remaining, Math.floor(MB * 0.2)),
    );
  });

  it("accepts storage just below and at the limit, then refuses one more byte", async () => {
    const created = await hosted("/api/files", "user_bob", {
      method: "POST",
      body: { name: "Exact", kind: "notes" },
    });
    expect(created.status).toBe(200);
    const fileId = (created.json as { id: string }).id;
    const before = usageOf(await hosted("/api/me", "user_bob"));
    const remaining = MB - before.storageBytes;
    expect(remaining).toBeGreaterThan(2);

    const atLimit = await hosted(`/api/files/${fileId}/attachments?name=full.png`, "user_bob", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: pngBytes(remaining),
    });
    expect(atLimit.status).toBe(200);
    const filled = usageOf(await hosted("/api/me", "user_bob"));
    expect(filled.storageBytes).toBe(MB);

    const over = await hosted(`/api/files/${fileId}/attachments?name=over.png`, "user_bob", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: pngBytes(PNG_1X1.byteLength),
    });
    expect(over.status).toBe(413);
    const listed = await hosted(`/api/files/${fileId}/attachments`, "user_bob");
    expect((listed.json as { attachments: unknown[] }).attachments).toHaveLength(1);
    const kept = usageOf(await hosted("/api/me", "user_bob"));
    expect(kept.storageBytes).toBe(MB);
  });

  it("throttles expensive member writes", async () => {
    const created = await hosted("/api/files", "user_alice", {
      method: "POST",
      body: { name: "Throttle", kind: "notes" },
    });
    expect(created.status).toBe(200);
    const fileId = (created.json as { id: string }).id;
    let last = 0;
    for (let i = 0; i < 81; i += 1) {
      const saved = await hosted(`/api/files/${fileId}`, "user_alice", {
        method: "PUT",
        body: notesBlob(`save-${i}`),
      });
      last = saved.status;
      if (saved.status === 429) break;
    }
    expect(last).toBe(429);
    const readable = await hosted(`/api/files/${fileId}`, "user_alice");
    expect(readable.status).toBe(200);
  });

  it("omits member quota limits for the hosted Owner", async () => {
    const me = await hosted("/api/me", "user_owner");
    expect(me.status).toBe(200);
    expect(usageOf(me).limits).toBeNull();
  });

  it("refuses a stale replacement whose growth was freed and claimed during a concurrent shrink", async () => {
    const a = await hosted("/api/files", "user_bob", {
      method: "POST",
      body: { name: "Stale save", kind: "notes" },
    });
    const b = await hosted("/api/files", "user_bob", {
      method: "POST",
      body: { name: "Claim space", kind: "notes" },
    });
    const aId = (a.json as { id: string }).id;
    const bId = (b.json as { id: string }).id;
    const largeBody = notesBlob("a".repeat(2048));
    const initial = await hosted(`/api/files/${aId}`, "user_bob", {
      method: "PUT",
      headers: { "content-type": "application/json", "if-match": "1" },
      body: largeBody,
    });
    expect(initial.status).toBe(200);

    const before = usageOf(await hosted("/api/me", "user_bob"));
    const headroom = MB - before.storageBytes;
    expect(headroom).toBeGreaterThan(2048);
    const fill = await hosted(`/api/files/${bId}/attachments?name=fill.png`, "user_bob", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: pngBytes(headroom - 1024),
    });
    expect(fill.status).toBe(200);

    // A shrink of ~2 KB frees enough room for the 1900-byte claim, but not
    // for both the claim and a stale replacement that reserved zero bytes
    // against the pre-shrink row.
    const responses = await Promise.all([
      hosted(`/api/files/${aId}`, "user_bob", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: notesBlob("s"),
      }),
      hosted(`/api/files/${bId}/attachments?name=claim.png`, "user_bob", {
        method: "POST",
        headers: { "content-type": "image/png" },
        body: pngBytes(1900),
      }),
      hosted(`/api/files/${aId}`, "user_bob", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: largeBody,
      }),
    ]);
    expect(responses.some((res) => res.status >= 400)).toBe(true);
    expect(responses.some((res) => res.status >= 500)).toBe(false);
    const usage = usageOf(await hosted("/api/me", "user_bob"));
    expect(usage.storageBytes).toBeLessThanOrEqual(MB);
    expect(usage.fileCount).toBe(2);
    // The surviving blob is readable and carries its committed version.
    const current = await hosted(`/api/files/${aId}`, "user_bob");
    expect(current.status).toBe(200);
    expect((current.json as { source: string }).source).toBeTruthy();
    expect(current.headers["x-file-version"]).toBeTruthy();
  });

  it("restores the previous thumbnail and usage on a failed metadata commit before reconciliation", async () => {
    const first = await hosted("/api/files", "user_bob", {
      method: "POST",
      body: { name: "Thumb rollback", kind: "notes" },
    });
    const other = await hosted("/api/files", "user_bob", {
      method: "POST",
      body: { name: "Other thumb", kind: "notes" },
    });
    const fileId = (first.json as { id: string }).id;
    const otherId = (other.json as { id: string }).id;
    const small = "s".repeat(2048);
    const saved = await hosted(`/api/files/${fileId}/thumb`, "user_bob", {
      method: "PUT",
      headers: { "content-type": "image/svg+xml" },
      body: small,
    });
    expect(saved.status).toBe(200);
    const baseline = usageOf(await hosted("/api/me", "user_bob"));

    sql(`CREATE TRIGGER reject_thumb_bytes BEFORE UPDATE ON file_storage_bytes
         WHEN NEW.file_id = '${fileId}' AND OLD.thumb_bytes IS NOT NULL
           AND NEW.thumb_bytes <> OLD.thumb_bytes
         BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END;`);
    try {
      const failed = await hosted(`/api/files/${fileId}/thumb`, "user_bob", {
        method: "PUT",
        headers: { "content-type": "image/svg+xml" },
        body: "b".repeat(Math.floor(MB * 0.5)),
      });
      expect(failed.status).toBeGreaterThanOrEqual(500);

      const restored = await hosted(`/api/files/${fileId}/thumb`, "user_bob");
      expect(restored.status).toBe(200);
      expect(restored.body.length).toBe(small.length);
      expect(usageOf(await hosted("/api/me", "user_bob")).storageBytes).toBe(baseline.storageBytes);

      // Without reconciliation, a write to another file must still see the
      // restored thumbnail in usage and be refused when it would exceed 1 MB.
      const tooBig = await hosted(`/api/files/${otherId}/thumb`, "user_bob", {
        method: "PUT",
        headers: { "content-type": "image/svg+xml" },
        body: "x".repeat(MB - baseline.storageBytes + 1),
      });
      expect(tooBig.status).toBe(413);
      const fits = await hosted(`/api/files/${otherId}/thumb`, "user_bob", {
        method: "PUT",
        headers: { "content-type": "image/svg+xml" },
        body: "x".repeat(MB - baseline.storageBytes - 2),
      });
      expect(fits.status).toBe(200);
    } finally {
      sql("DROP TRIGGER IF EXISTS reject_thumb_bytes");
    }
  });

  it("serves only the last committed version to anonymous readers during a failed autosave", async () => {
    const activeWorker = worker;
    if (!activeWorker) throw new Error("worker missing");
    const created = await hosted("/api/files", "user_bob", {
      method: "POST",
      body: { name: "Committed note", kind: "notes" },
    });
    expect(created.status).toBe(200);
    const fileId = (created.json as { id: string }).id;
    const committedBody = notesBlob("committed version");
    const saved = await hosted(`/api/files/${fileId}`, "user_bob", {
      method: "PUT",
      headers: { "content-type": "application/json", "if-match": "1" },
      body: committedBody,
    });
    expect(saved.status).toBe(200);
    const ts = Date.now();
    sql(
      `INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, allow_download, source, created_at, updated_at)
       VALUES ('pub-committed-note', '${ids.bob}', 'file', '${fileId}', 'committed-note', 1, 'direct', ${ts}, ${ts})`,
    );
    try {
      const guestRead = async (): Promise<HttpResult> =>
        await request(activeWorker, "/api/public/bob-notes/items/committed-note", { host });
      const before = await guestRead();
      expect(before.status).toBe(200);
      expect((before.json as { markdownSource?: string }).markdownSource).toContain(
        "committed version",
      );

      sql(`CREATE TRIGGER reject_failed_save BEFORE UPDATE ON files
           WHEN NEW.id = '${fileId}' AND NEW.size_bytes > OLD.size_bytes
           BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END;`);
      try {
        const failed = await hosted(`/api/files/${fileId}`, "user_bob", {
          method: "PUT",
          headers: { "content-type": "application/json", "if-match": "2" },
          body: notesBlob("uncommitted autosave"),
        });
        expect(failed.status).toBeGreaterThanOrEqual(500);
        const after = await guestRead();
        expect(after.status).toBe(200);
        expect((after.json as { markdownSource?: string }).markdownSource).toContain(
          "committed version",
        );
        expect(after.body).not.toContain("uncommitted autosave");
        const ownerBlob = await hosted(`/api/files/${fileId}`, "user_bob");
        expect(ownerBlob.body).not.toContain("uncommitted autosave");
      } finally {
        sql("DROP TRIGGER IF EXISTS reject_failed_save");
      }
    } finally {
      sql("DELETE FROM hosted_publications WHERE id = 'pub-committed-note'");
    }
  });
});

describe("hosted image size boundaries", () => {
  it("accepts an image below the cap while total storage stays higher", async () => {
    const created = await imageHosted("/api/files", "user_bob", {
      method: "POST",
      body: { name: "Below cap", kind: "notes" },
    });
    expect(created.status).toBe(200);
    const fileId = (created.json as { id: string }).id;
    const uploaded = await imageHosted(
      `/api/files/${fileId}/attachments?name=below.png`,
      "user_bob",
      {
        method: "POST",
        headers: { "content-type": "image/png" },
        body: pngBytes(MB - 1),
      },
    );
    expect(uploaded.status).toBe(200);
    const usage = usageOf(await imageHosted("/api/me", "user_bob"));
    expect(usage.limits?.maxAttachmentBytes).toBe(MB);
    expect(usage.limits?.maxStorageBytes).toBe(4 * MB);
    expect(usage.storageBytes).toBeLessThan(4 * MB);
    expect(usage.storageBytes).toBeGreaterThan(MB - 1);
  });

  it("accepts an image at the cap while total storage stays higher", async () => {
    const created = await imageHosted("/api/files", "user_bob", {
      method: "POST",
      body: { name: "At cap", kind: "notes" },
    });
    expect(created.status).toBe(200);
    const fileId = (created.json as { id: string }).id;
    const uploaded = await imageHosted(`/api/files/${fileId}/attachments?name=at.png`, "user_bob", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: pngBytes(MB),
    });
    expect(uploaded.status).toBe(200);
    const usage = usageOf(await imageHosted("/api/me", "user_bob"));
    expect(usage.limits?.maxStorageBytes).toBe(4 * MB);
    expect(usage.storageBytes).toBeLessThan(4 * MB);
    expect(usage.storageBytes).toBeGreaterThanOrEqual(MB);
  });

  it("refuses an image above the cap while total storage stays higher", async () => {
    const created = await imageHosted("/api/files", "user_bob", {
      method: "POST",
      body: { name: "Above cap", kind: "notes" },
    });
    expect(created.status).toBe(200);
    const fileId = (created.json as { id: string }).id;
    const uploaded = await imageHosted(
      `/api/files/${fileId}/attachments?name=above.png`,
      "user_bob",
      {
        method: "POST",
        headers: { "content-type": "image/png" },
        body: pngBytes(MB + 1),
      },
    );
    expect(uploaded.status).toBe(413);
    const listed = await imageHosted(`/api/files/${fileId}/attachments`, "user_bob");
    expect(listed.json).toEqual({ attachments: [] });
    const usage = usageOf(await imageHosted("/api/me", "user_bob"));
    expect(usage.limits?.maxStorageBytes).toBe(4 * MB);
    expect(usage.storageBytes).toBeLessThan(MB);
  });
});

describe("self-hosted quota exemption", () => {
  it("ignores hosted MAX_* member quotas and keeps the existing safety caps", async () => {
    if (!selfHostedWorker) throw new Error("self-hosted worker missing");
    const login = await request(selfHostedWorker, "/api/auth/login", {
      method: "POST",
      body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    expect(login.status).toBe(200);
    const cookie = String(login.headers["set-cookie"] ?? "").split(";")[0] ?? "";

    for (const name of ["Self 1", "Self 2", "Self 3"]) {
      const created = await request(selfHostedWorker, "/api/files", {
        method: "POST",
        cookie,
        body: { name, kind: "notes" },
      });
      expect(created.status).toBe(200);
    }

    const oversizedMemberCap = await request(
      selfHostedWorker,
      "/api/files/upload?name=still-ok.txt",
      {
        method: "POST",
        cookie,
        headers: { "content-type": "text/plain" },
        body: "s".repeat(MB + 32),
      },
    );
    expect(oversizedMemberCap.status).toBe(200);

    const listed = await request(selfHostedWorker, "/api/files", { cookie });
    const fileId = ((listed.json as { files?: Array<{ id: string }> }).files ?? [])[0]?.id;
    expect(fileId).toBeTruthy();
    const thumb = await request(selfHostedWorker, `/api/files/${fileId}/thumb`, {
      method: "PUT",
      cookie,
      headers: { "content-type": "image/svg+xml" },
      body: "t".repeat(Math.floor(MB * 0.2)),
    });
    expect(thumb.status).toBe(200);

    const me = await request(selfHostedWorker, "/api/me", { cookie });
    expect(me.status).toBe(200);
    expect((me.json as { usage?: unknown }).usage).toBeUndefined();
  });
});
