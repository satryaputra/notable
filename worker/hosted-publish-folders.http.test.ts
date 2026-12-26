import { execFileSync } from "node:child_process";
import { createSign, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Unstable_DevWorker, unstable_dev } from "wrangler";

// Worker HTTP acceptance for public folders and inherited access (T10–T14).
// Disposable D1/R2 and a local Clerk mock. Tokens are minted locally.

const ROOT = process.cwd();
const WRANGLER_BIN = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const WRANGLER_CONFIG = path.join(ROOT, "wrangler.toml");

const SESSION_SECRET = "hosted-folder-publish-session-secret-0123456789";
const CLERK_SECRET = "sk_test_hosted_folder_publish_fixture_not_a_real_secret";
const CLERK_PUBLISHABLE = "pk_test_hosted_folder_publish_fixture";
const ISSUER = "https://clerk.hosted-folder-publish.test";
const OWNER_GITHUB_ID = "9401";
const ADMIN_EMAIL = "admin@folder-publish-self-hosted.test";
const ADMIN_PASSWORD = "admin-password-123";
const UNAVAILABLE = "This page is unavailable";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

vi.setConfig({ testTimeout: 90_000 });

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const JWT_KEY = publicKey.export({ type: "spki", format: "pem" }).toString().replace(/\n/g, "\\n");

type ClerkAccount = {
  clerkUserId: string;
  githubId: string;
  githubLogin: string;
};

const accounts = new Map<string, ClerkAccount>();
const ids = {
  owner: "user-owner-folder-pub",
  alice: "user-alice-folder-pub",
  bob: "user-bob-folder-pub",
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
  cookie?: string;
  token?: string;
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

function seedUser(id: string, email: string, admin: boolean): void {
  const ts = Date.now();
  sql(
    `INSERT INTO users (id, email, password_hash, first_name, last_name, is_admin, disabled, created_at, updated_at, last_login_at) VALUES ('${id}', '${email}', 'unusable-hosted-hash', 'Hosted', 'User', ${admin ? 1 : 0}, 0, ${ts}, ${ts}, NULL)`,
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
    token: sessionToken(clerkUserId),
    headers: { origin, ...(options.headers ?? {}) },
  });
}

async function guest(pathname: string, options: RequestOptions = {}): Promise<HttpResult> {
  if (!worker) throw new Error("worker missing");
  return await request(worker, pathname, { ...options, host });
}

async function createFolder(name: string, parentId: string | null = null): Promise<string> {
  const created = await hosted("/api/folders", "user_alice", {
    method: "POST",
    body: { name, parentId },
  });
  expect(created.status).toBe(200);
  return (created.json as { id: string }).id;
}

async function createNote(
  name: string,
  folderId: string | null = null,
  source = `# ${name}\n\nHello readers.`,
): Promise<string> {
  const created = await hosted("/api/files", "user_alice", {
    method: "POST",
    body: { name, kind: "notes", folderId },
  });
  expect(created.status).toBe(200);
  const id = (created.json as { id: string }).id;
  const saved = await hosted(`/api/files/${id}`, "user_alice", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: notesBlob(source),
  });
  expect(saved.status).toBe(200);
  return id;
}

async function publishFolder(folderId: string, body: Record<string, unknown> = {}) {
  return await hosted(`/api/folders/${folderId}/publication`, "user_alice", {
    method: "PUT",
    body: { confirm: true, allowDownload: true, ...body },
  });
}

beforeAll(async () => {
  tempRoot = mkdtempSync(path.join(tmpdir(), "notable-hosted-folder-publish-"));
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

  await startClerkApi();
  accounts.set("user_owner", {
    clerkUserId: "user_owner",
    githubId: OWNER_GITHUB_ID,
    githubLogin: "satryaputra",
  });
  accounts.set("user_alice", {
    clerkUserId: "user_alice",
    githubId: "2401",
    githubLogin: "alice-notes",
  });
  accounts.set("user_bob", {
    clerkUserId: "user_bob",
    githubId: "2402",
    githubLogin: "bob-notes",
  });

  seedUser(ids.owner, "owner@hosted-folder-publish.test", true);
  seedUser(ids.alice, "alice@hosted-folder-publish.test", false);
  seedUser(ids.bob, "bob@hosted-folder-publish.test", false);
  seedIdentity(ids.owner, "user_owner", OWNER_GITHUB_ID, "satryaputra");
  seedIdentity(ids.alice, "user_alice", "2401", "alice-notes");
  seedIdentity(ids.bob, "user_bob", "2402", "bob-notes");
  const claimedAt = Date.now();
  sql(
    `INSERT INTO hosted_reserved_names (name, user_id, created_at) VALUES ('satryaputra', '${ids.owner}', ${claimedAt})`,
  );
  sql(
    `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('alice-notes', '${ids.alice}', NULL, ${claimedAt})`,
  );
  sql(
    `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('bob-notes', '${ids.bob}', NULL, ${claimedAt})`,
  );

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
    },
    logLevel: "none",
    experimental: {
      disableExperimentalWarning: true,
      showInteractiveDevSession: false,
    },
  });
}, 240_000);

afterAll(async () => {
  await worker?.stop();
  await selfHostedWorker?.stop();
  await new Promise<void>((resolve) => clerkApi?.close(() => resolve()) ?? resolve());
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

describe("hosted folder publication (T10 T11 T12)", () => {
  beforeEach(() => {
    // Independent scenarios share a local account. Keep the full budget within each test.
    sql(`DELETE FROM hosted_rate_limits WHERE key IN ('write:${ids.alice}', 'write:${ids.bob}')`);
  }, 60_000);

  it("requires confirmation of scope and future inheritance, and keeps access if canceled", async () => {
    const folderId = await createFolder("Guides");
    const noteId = await createNote("Intro", folderId);

    const preview = await hosted(`/api/folders/${folderId}/publication`, "user_alice");
    expect(preview.status).toBe(200);
    expect(preview.json).toMatchObject({
      confirmRequired: true,
      futureInheritance: true,
      descendantFiles: 1,
      descendantFolders: 0,
    });

    const refused = await hosted(`/api/folders/${folderId}/publication`, "user_alice", {
      method: "PUT",
      body: { allowDownload: true },
    });
    expect(refused.status).toBe(409);
    expect((await hosted(`/api/folders/${folderId}/shares`, "user_alice")).json).toMatchObject({
      access: "private",
    });
    const profile = await guest("/api/public/alice-notes");
    const names = (profile.json as { items: Array<{ name: string }> }).items.map(
      (item) => item.name,
    );
    expect(names).not.toContain("Guides");
    expect(names).not.toContain("Intro");
    expect((await hosted(`/api/files/${noteId}/shares`, "user_alice")).json).toMatchObject({
      access: "private",
    });
  });

  it("publishes a folder once, lists it on the profile and inherits live descendants", async () => {
    const folderId = await createFolder("Field notes");
    const nestedId = await createFolder("Week 1", folderId);
    const noteId = await createNote("Monday", nestedId, "# Monday\n\nSubtree body.");

    const published = await publishFolder(folderId);
    expect(published.status).toBe(200);
    expect(published.json).toMatchObject({
      access: "public",
      publication: {
        slug: "field-notes",
        allowDownload: true,
        canonicalPath: "/alice-notes/field-notes",
        source: "direct",
      },
    });

    const profile = await guest("/api/public/alice-notes");
    expect(profile.status).toBe(200);
    const items = (profile.json as { items: Array<{ slug: string; name: string }> }).items;
    expect(items.some((item) => item.slug === "field-notes")).toBe(true);
    expect(items.some((item) => item.name === "Monday")).toBe(false);
    expect(items.some((item) => item.name === "Week 1")).toBe(false);

    const folderPage = await guest("/alice-notes/field-notes");
    expect(folderPage.status).toBe(200);
    expect(folderPage.body).toContain("Week 1");
    expect(folderPage.body).not.toContain("Monday");
    expect(folderPage.body).not.toContain("Try free");

    const nested = await guest("/api/public/alice-notes/items/week-1");
    expect(nested.status).toBe(200);
    expect(nested.json).toMatchObject({
      type: "folder",
      name: "Week 1",
      breadcrumbs: [{ name: "Field notes", slug: "field-notes" }],
    });
    expect(JSON.stringify(nested.json)).not.toMatch(/folderId|parentId|email/i);

    const child = await guest("/api/public/alice-notes/items/monday");
    expect(child.status).toBe(200);
    expect(child.json).toMatchObject({
      slug: "monday",
      name: "Monday",
      markdownSource: expect.stringContaining("Subtree body."),
    });
    expect(
      (child.json as { breadcrumbs: Array<{ name: string }> }).breadcrumbs.map((c) => c.name),
    ).toEqual(["Field notes", "Week 1"]);

    const access = await hosted(`/api/files/${noteId}/shares`, "user_alice");
    expect(access.json).toMatchObject({
      access: "public",
      canMakePrivate: false,
      publication: { slug: "monday", source: "inherited" },
    });
    const privatize = await hosted(`/api/files/${noteId}/shares`, "user_alice", {
      method: "DELETE",
    });
    expect(privatize.status).toBe(409);
    expect((await guest("/alice-notes/monday")).status).toBe(200);
  });

  it("gives newly created descendants inherited public access and unique slugs", async () => {
    const folderId = await createFolder("Live tree");
    await publishFolder(folderId);
    const added = await createNote("Fresh leaf", folderId);
    const access = await hosted(`/api/files/${added}/shares`, "user_alice");
    expect(access.json).toMatchObject({
      access: "public",
      publication: { source: "inherited" },
    });
    const slug = (access.json as { publication: { slug: string } }).publication.slug;
    expect((await guest(`/alice-notes/${slug}`)).status).toBe(200);
    expect((await guest("/alice-notes/fresh-leaf")).status).toBe(200);

    const nested = await createFolder("Later branch", folderId);
    const nestedAccess = await hosted(`/api/folders/${nested}/shares`, "user_alice");
    expect(nestedAccess.json).toMatchObject({ access: "public" });
  });

  it("shares the owner slug namespace with files and keeps a public child of a private parent opaque", async () => {
    const noteId = await createNote("Shared title");
    await hosted(`/api/files/${noteId}/publication`, "user_alice", { method: "PUT", body: {} });
    const folderId = await createFolder("Shared title");
    const published = await publishFolder(folderId);
    expect(published.json).toMatchObject({ publication: { slug: "shared-title-2" } });

    const privateParent = await createFolder("Hidden parent");
    const publicChild = await createFolder("Visible child", privateParent);
    const sibling = await createNote("Hidden sibling", privateParent);
    await publishFolder(publicChild);
    const profile = await guest("/api/public/alice-notes");
    const items = (
      profile.json as { items: Array<{ name: string; slug: string; itemCount: number | null }> }
    ).items;
    expect(items.some((item) => item.name === "Visible child")).toBe(true);
    expect(items.some((item) => item.name === "Hidden parent")).toBe(false);
    expect(items.some((item) => item.name === "Hidden sibling")).toBe(false);
    const child = await guest("/api/public/alice-notes/items/visible-child");
    expect(child.status).toBe(200);
    expect(child.json).toMatchObject({ breadcrumbs: [], name: "Visible child" });
    expect(JSON.stringify(child.json)).not.toContain("Hidden parent");
    expect(JSON.stringify(child.json)).not.toContain("Hidden sibling");
    expect((await guest("/alice-notes/visible-child")).body).not.toContain("Hidden parent");
    expect((await hosted(`/api/files/${sibling}/shares`, "user_alice")).json).toMatchObject({
      access: "private",
    });
    void noteId;
  });

  it("requires confirmation to resolve descendant share conflicts and keeps tokens if canceled", async () => {
    const folderId = await createFolder("Conflict folder");
    const noteId = await createNote("Shared child", folderId);
    const shared = await hosted(`/api/files/${noteId}/shares`, "user_alice", {
      method: "POST",
      body: { allowDownload: true },
    });
    expect(shared.status).toBe(200);
    const token = (shared.json as { token: string }).token;

    const preview = await hosted(`/api/folders/${folderId}/publication`, "user_alice");
    expect(preview.json).toMatchObject({
      conflicts: [expect.objectContaining({ targetId: noteId, access: "share" })],
    });

    const refused = await hosted(`/api/folders/${folderId}/publication`, "user_alice", {
      method: "PUT",
      body: { confirm: true },
    });
    expect(refused.status).toBe(409);
    expect((await guest(`/api/share/${token}`)).status).toBe(200);
    expect((await hosted(`/api/folders/${folderId}/shares`, "user_alice")).json).toMatchObject({
      access: "private",
    });

    const published = await publishFolder(folderId, { confirmConflicts: true });
    expect(published.status).toBe(200);
    expect((await guest(`/api/share/${token}`)).status).toBe(404);
    expect((await guest("/alice-notes/shared-child")).status).toBe(200);
  });

  it("denies an unconfirmed move into a public folder and inherits after a confirmed move", async () => {
    const folderId = await createFolder("Open collection");
    await publishFolder(folderId);
    const noteId = await createNote("Private draft");

    const preview = await hosted("/api/items/move/preview", "user_alice", {
      method: "POST",
      body: { items: [{ type: "file", id: noteId }], targetFolderId: folderId },
    });
    expect(preview.status).toBe(200);
    expect(preview.json).toMatchObject({
      accessWillIncrease: true,
      searchIndexingRisk: true,
      descendantFiles: 0,
      descendantFolders: 0,
      items: [{ id: noteId, name: "Private draft", type: "file" }],
      conflicts: [],
    });

    const refused = await hosted("/api/items/move", "user_alice", {
      method: "POST",
      body: { items: [{ type: "file", id: noteId }], targetFolderId: folderId },
    });
    expect(refused.status).toBe(409);
    expect((await hosted(`/api/files/${noteId}/shares`, "user_alice")).json).toMatchObject({
      access: "private",
    });
    expect((await guest("/alice-notes/private-draft")).status).toBe(404);
    const unsafeLegacyPatch = await hosted(`/api/files/${noteId}`, "user_alice", {
      method: "PATCH",
      body: { folderId, confirm: true },
    });
    expect(unsafeLegacyPatch.status).toBe(409);
    expect(
      (
        (await hosted(`/api/files/${noteId}/meta`, "user_alice")).json as {
          folderId: string | null;
        }
      ).folderId,
    ).toBeNull();

    const moved = await hosted("/api/items/move", "user_alice", {
      method: "POST",
      body: {
        items: [{ type: "file", id: noteId }],
        targetFolderId: folderId,
        confirm: true,
        confirmation: (preview.json as { confirmation: string }).confirmation,
      },
    });
    expect(moved.status).toBe(200);
    expect((await hosted(`/api/files/${noteId}/shares`, "user_alice")).json).toMatchObject({
      access: "public",
      publication: { source: "inherited" },
    });
    expect((await guest("/alice-notes/private-draft")).status).toBe(200);
    const uploaded = await hosted(
      `/api/files/${noteId}/attachments?name=move-asset.png`,
      "user_alice",
      {
        method: "POST",
        headers: { "content-type": "image/png" },
        body: PNG,
      },
    );
    expect(uploaded.status).toBe(200);
    const attachmentId = (uploaded.json as { id: string }).id;
    await hosted(`/api/files/${noteId}`, "user_alice", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: notesBlob(
        `# Private draft\n\n![dot](/api/files/${noteId}/attachments/${attachmentId})`,
      ),
    });
    expect(
      (await guest(`/api/public/alice-notes/notes/private-draft/attachments/${attachmentId}`))
        .status,
    ).toBe(200);

    const movedOut = await hosted("/api/items/move", "user_alice", {
      method: "POST",
      body: { items: [{ type: "file", id: noteId }], targetFolderId: null },
    });
    expect(movedOut.status).toBe(200);
    expect((await guest("/alice-notes/private-draft")).status).toBe(404);
    expect(
      (await guest(`/api/public/alice-notes/notes/private-draft/attachments/${attachmentId}`))
        .status,
    ).toBe(404);
    expect((await hosted(`/api/files/${noteId}/shares`, "user_alice")).json).toMatchObject({
      access: "private",
    });
    const profile = await guest("/api/public/alice-notes");
    expect(
      (profile.json as { items: Array<{ name: string }> }).items.map((item) => item.name),
    ).not.toContain("Private draft");
  });

  it("requires explicit confirmation of conflicting links before a bulk move and preserves state on cancel", async () => {
    const folderId = await createFolder("Shared destination");
    await publishFolder(folderId);
    const noteId = await createNote("Linked draft");
    const secondNoteId = await createNote("Other linked draft");
    const shared = await hosted(`/api/files/${noteId}/shares`, "user_alice", {
      method: "POST",
      body: { allowDownload: true },
    });
    const secondShared = await hosted(`/api/files/${secondNoteId}/shares`, "user_alice", {
      method: "POST",
      body: { allowDownload: true },
    });
    expect(shared.status).toBe(200);
    expect(secondShared.status).toBe(200);
    const token = (shared.json as { token: string }).token;
    const secondToken = (secondShared.json as { token: string }).token;
    const items = [
      { type: "file" as const, id: noteId },
      { type: "file" as const, id: secondNoteId },
    ];

    const preview = await hosted("/api/items/move/preview", "user_alice", {
      method: "POST",
      body: { items, targetFolderId: folderId },
    });
    expect(preview.status).toBe(200);
    expect(preview.json).toMatchObject({ accessWillIncrease: true });
    expect((preview.json as { conflicts: Array<Record<string, unknown>> }).conflicts).toEqual(
      expect.arrayContaining([
        {
          targetId: noteId,
          targetType: "file",
          access: "share",
          name: "Linked draft",
          linkCount: 1,
        },
        {
          targetId: secondNoteId,
          targetType: "file",
          access: "share",
          name: "Other linked draft",
          linkCount: 1,
        },
      ]),
    );

    const exposureOnly = await hosted("/api/items/move", "user_alice", {
      method: "POST",
      body: { items, targetFolderId: folderId, confirm: true },
    });
    expect(exposureOnly.status).toBe(409);
    expect((await guest(`/api/share/${token}`)).status).toBe(200);
    expect((await guest(`/api/share/${secondToken}`)).status).toBe(200);
    expect(
      (
        (await hosted(`/api/files/${noteId}/meta`, "user_alice")).json as {
          folderId: string | null;
        }
      ).folderId,
    ).toBeNull();

    const moved = await hosted("/api/items/move", "user_alice", {
      method: "POST",
      body: {
        items,
        targetFolderId: folderId,
        confirm: true,
        confirmConflicts: true,
        confirmedConflictIds: [`file:${noteId}`, `file:${secondNoteId}`],
        confirmation: (preview.json as { confirmation: string }).confirmation,
      },
    });
    expect(moved.status).toBe(200);
    expect((await guest(`/api/share/${token}`)).status).toBe(404);
    expect((await guest(`/api/share/${secondToken}`)).status).toBe(404);
    expect((await guest("/alice-notes/linked-draft")).status).toBe(200);
    expect((await guest("/alice-notes/other-linked-draft")).status).toBe(200);
  });

  it("previews nested folder descendants and revokes descendant links only after confirmation", async () => {
    const destination = await createFolder("Public move target");
    await publishFolder(destination);
    const source = await createFolder("Nested move source");
    const childFolder = await createFolder("Nested child", source);
    const childNote = await createNote("Nested linked note", childFolder);
    const shared = await hosted(`/api/files/${childNote}/shares`, "user_alice", {
      method: "POST",
      body: {},
    });
    const token = (shared.json as { token: string }).token;
    const items = [{ type: "folder" as const, id: source }];

    const preview = await hosted("/api/items/move/preview", "user_alice", {
      method: "POST",
      body: { items, targetFolderId: destination },
    });
    expect(preview.status).toBe(200);
    expect(preview.json).toMatchObject({
      descendantFolders: 1,
      descendantFiles: 1,
      descendants: [
        { id: childFolder, name: "Nested child", type: "folder" },
        { id: childNote, name: "Nested linked note", type: "file" },
      ],
      conflicts: [
        {
          targetId: childNote,
          targetType: "file",
          name: "Nested linked note",
          linkCount: 1,
        },
      ],
    });

    const refused = await hosted("/api/items/move", "user_alice", {
      method: "POST",
      body: { items, targetFolderId: destination, confirm: true },
    });
    expect(refused.status).toBe(409);
    expect((await guest(`/api/share/${token}`)).status).toBe(200);

    const moved = await hosted("/api/items/move", "user_alice", {
      method: "POST",
      body: {
        items,
        targetFolderId: destination,
        confirm: true,
        confirmConflicts: true,
        confirmedConflictIds: [`file:${childNote}`],
        confirmation: (preview.json as { confirmation: string }).confirmation,
      },
    });
    expect(moved.status).toBe(200);
    expect((await guest(`/api/share/${token}`)).status).toBe(404);
    expect((await guest("/alice-notes/nested-linked-note")).status).toBe(200);
  });

  it("rechecks a destination that becomes public after the initial move preview", async () => {
    const folderId = await createFolder("Destination changed later");
    const noteId = await createNote("Still private");
    const preview = await hosted("/api/items/move/preview", "user_alice", {
      method: "POST",
      body: { items: [{ type: "file", id: noteId }], targetFolderId: folderId },
    });
    expect(preview.status).toBe(200);
    expect(preview.json).toMatchObject({ accessWillIncrease: false });

    await publishFolder(folderId);
    const staleCommit = await hosted("/api/items/move", "user_alice", {
      method: "POST",
      body: { items: [{ type: "file", id: noteId }], targetFolderId: folderId },
    });
    expect(staleCommit.status).toBe(409);
    expect(
      (
        (await hosted(`/api/files/${noteId}/meta`, "user_alice")).json as {
          folderId: string | null;
        }
      ).folderId,
    ).toBeNull();
    expect((await guest("/alice-notes/still-private")).status).toBe(404);
  });

  it("rejects confirmations after the destination grant or affected descendants change", async () => {
    const destination = await createFolder("Public confirmation target");
    await publishFolder(destination);
    const source = await createFolder("Reviewed source");
    const child = await createNote("Reviewed child", source);
    const items = [{ type: "folder" as const, id: source }];

    const destinationPreview = await hosted("/api/items/move/preview", "user_alice", {
      method: "POST",
      body: { items, targetFolderId: destination },
    });
    expect(destinationPreview.status).toBe(200);
    sql(
      `UPDATE hosted_publications SET allow_download = 0, updated_at = updated_at + 1 WHERE owner = '${ids.alice}' AND target_type = 'folder' AND target_id = '${destination}' AND source = 'direct'`,
    );
    const staleGrant = await hosted("/api/items/move", "user_alice", {
      method: "POST",
      body: {
        items,
        targetFolderId: destination,
        confirm: true,
        confirmation: (destinationPreview.json as { confirmation: string }).confirmation,
      },
    });
    expect(staleGrant.status).toBe(409);
    expect(
      (
        (await hosted("/api/folders", "user_alice")).json as {
          folders: Array<{ id: string; parentId: string | null }>;
        }
      ).folders.find((folder) => folder.id === source)?.parentId,
    ).toBeNull();

    const descendantsPreview = await hosted("/api/items/move/preview", "user_alice", {
      method: "POST",
      body: { items, targetFolderId: destination },
    });
    expect(descendantsPreview.status).toBe(200);
    const addedChild = await createNote("Added after review", source);
    const staleScope = await hosted("/api/items/move", "user_alice", {
      method: "POST",
      body: {
        items,
        targetFolderId: destination,
        confirm: true,
        confirmation: (descendantsPreview.json as { confirmation: string }).confirmation,
      },
    });
    expect(staleScope.status).toBe(409);
    expect(
      (
        (await hosted("/api/folders", "user_alice")).json as {
          folders: Array<{ id: string; parentId: string | null }>;
        }
      ).folders.find((folder) => folder.id === source)?.parentId,
    ).toBeNull();
    expect((await hosted(`/api/files/${addedChild}/shares`, "user_alice")).json).toMatchObject({
      access: "private",
    });
    expect((await guest("/alice-notes/reviewed-child")).status).toBe(404);
    expect((await hosted(`/api/files/${child}/meta`, "user_alice")).status).toBe(200);
  });

  it("rejects a stale confirmation when a Share link is replaced for the same target", async () => {
    const destination = await createFolder("Public replacement target");
    await publishFolder(destination);
    const noteId = await createNote("Replaced link target");
    const original = await hosted(`/api/files/${noteId}/shares`, "user_alice", {
      method: "POST",
      body: {},
    });
    const originalToken = (original.json as { token: string }).token;
    const items = [{ type: "file" as const, id: noteId }];
    const preview = await hosted("/api/items/move/preview", "user_alice", {
      method: "POST",
      body: { items, targetFolderId: destination },
    });
    expect(preview.status).toBe(200);
    expect(JSON.stringify(preview.json)).not.toContain(originalToken);

    await hosted(`/api/files/${noteId}/shares/${originalToken}`, "user_alice", {
      method: "DELETE",
    });
    const replacement = await hosted(`/api/files/${noteId}/shares`, "user_alice", {
      method: "POST",
      body: {},
    });
    const replacementToken = (replacement.json as { token: string }).token;
    const staleCommit = await hosted("/api/items/move", "user_alice", {
      method: "POST",
      body: {
        items,
        targetFolderId: destination,
        confirm: true,
        confirmConflicts: true,
        confirmedConflictIds: [`file:${noteId}`],
        confirmation: (preview.json as { confirmation: string }).confirmation,
      },
    });
    expect(staleCommit.status).toBe(409);
    expect((await guest(`/api/share/${originalToken}`)).status).toBe(404);
    expect((await guest(`/api/share/${replacementToken}`)).status).toBe(200);
    expect(
      (
        (await hosted(`/api/files/${noteId}/meta`, "user_alice")).json as {
          folderId: string | null;
        }
      ).folderId,
    ).toBeNull();
  });

  it("removes inherited access when moving out but retains a direct publication", async () => {
    const oldPublicParent = await createFolder("Old public parent");
    const directNote = await createNote("Direct stays public", oldPublicParent);
    await hosted(`/api/files/${directNote}/publication`, "user_alice", {
      method: "PUT",
      body: {},
    });
    await publishFolder(oldPublicParent, { confirmConflicts: true });

    const movedOut = await hosted("/api/items/move", "user_alice", {
      method: "POST",
      body: { items: [{ type: "file", id: directNote }], targetFolderId: null },
    });
    expect(movedOut.status).toBe(200);
    expect((await hosted(`/api/files/${directNote}/shares`, "user_alice")).json).toMatchObject({
      access: "public",
      publication: { source: "direct" },
    });
    expect((await guest("/alice-notes/direct-stays-public")).status).toBe(200);

    const inheritedNote = await createNote("Inherited becomes private", oldPublicParent);
    const movedInheritedOut = await hosted("/api/items/move", "user_alice", {
      method: "POST",
      body: { items: [{ type: "file", id: inheritedNote }], targetFolderId: null },
    });
    expect(movedInheritedOut.status).toBe(200);
    expect((await guest("/alice-notes/inherited-becomes-private")).status).toBe(404);
    expect((await hosted(`/api/files/${inheritedNote}/shares`, "user_alice")).json).toMatchObject({
      access: "private",
    });
  });

  it("returns effective visibility and the granting folder in owner item listings", async () => {
    const publicFolder = await createFolder("Visible parent");
    const inheritedFolder = await createFolder("Inherited branch", publicFolder);
    const inherited = await createNote("Inherited leaf", publicFolder);
    const direct = await createNote("Direct publication", publicFolder);
    const linked = await createNote("Share only");
    const sharedFolder = await createFolder("Shared collection");
    const inheritedShare = await createNote("Inherited share leaf", sharedFolder);
    const privateNote = await createNote("Private note");

    await publishFolder(publicFolder);
    await hosted(`/api/files/${direct}/publication`, "user_alice", {
      method: "PUT",
      body: {},
    });
    await hosted(`/api/files/${linked}/shares`, "user_alice", {
      method: "POST",
      body: {},
    });
    await hosted(`/api/folders/${sharedFolder}/shares`, "user_alice", {
      method: "POST",
      body: {},
    });

    const listing = await hosted("/api/files", "user_alice");
    expect(listing.status).toBe(200);
    const files = (listing.json as { files: Array<Record<string, unknown>> }).files;
    expect(files.find((file) => file.id === inherited)).toMatchObject({
      visibility: "public",
      visibilityGrant: { folderName: "Visible parent" },
    });
    expect(files.find((file) => file.id === direct)).toMatchObject({
      visibility: "public",
      visibilityGrant: null,
    });
    expect(files.find((file) => file.id === linked)).toMatchObject({
      visibility: "share",
      visibilityGrant: null,
    });
    expect(files.find((file) => file.id === inheritedShare)).toMatchObject({
      visibility: "share",
      visibilityGrant: { folderId: sharedFolder, folderName: "Shared collection" },
    });
    expect(files.find((file) => file.id === privateNote)).toMatchObject({
      visibility: "private",
      visibilityGrant: null,
    });
    const folderListing = await hosted("/api/folders", "user_alice");
    const folders = (folderListing.json as { folders: Array<Record<string, unknown>> }).folders;
    expect(folders.find((folder) => folder.id === publicFolder)).toMatchObject({
      visibility: "public",
      visibilityGrant: null,
    });
    expect(folders.find((folder) => folder.id === inheritedFolder)).toMatchObject({
      visibility: "public",
      visibilityGrant: { folderName: "Visible parent" },
    });
  });

  it("does not allow the legacy folder patch to bypass the safe move flow", async () => {
    const destination = await createFolder("Public folder destination");
    const source = await createFolder("Private folder source");
    await publishFolder(destination);
    const patch = await hosted(`/api/folders/${source}`, "user_alice", {
      method: "PATCH",
      body: { parentId: destination, confirm: true },
    });
    expect(patch.status).toBe(409);
    expect(
      (
        (await hosted("/api/folders", "user_alice")).json as {
          folders: Array<{ id: string; parentId: string | null }>;
        }
      ).folders.find((folder) => folder.id === source)?.parentId,
    ).toBeNull();
  });

  it("requires confirmation and rechecks Share grants on the destination ancestry", async () => {
    const sharedRoot = await createFolder("Shared root");
    const nested = await createFolder("Nested shared target", sharedRoot);
    const privateNote = await createNote("Share destination note");
    const linkedNote = await createNote("Already linked note");
    const created = await hosted(`/api/folders/${sharedRoot}/shares`, "user_alice", {
      method: "POST",
      body: {},
    });
    expect(created.status).toBe(200);
    const rootToken = (created.json as { token: string }).token;
    await hosted(`/api/files/${linkedNote}/shares`, "user_alice", {
      method: "POST",
      body: {},
    });
    const listing = await hosted("/api/files", "user_alice");
    expect(
      (listing.json as { files: Array<Record<string, unknown>> }).files.find(
        (entry) => entry.id === linkedNote,
      ),
    ).toMatchObject({ visibility: "share", visibilityGrant: null });

    const preview = await hosted("/api/items/move/preview", "user_alice", {
      method: "POST",
      body: { items: [{ type: "file", id: privateNote }], targetFolderId: nested },
    });
    expect(preview.status).toBe(200);
    expect(preview.json).toMatchObject({
      destinationAccess: "share",
      destinationGrant: { folderId: sharedRoot, folderName: "Shared root" },
      requiresConfirmation: true,
      accessWillIncrease: true,
      searchIndexingRisk: false,
      conflicts: [],
    });

    const refused = await hosted("/api/items/move", "user_alice", {
      method: "POST",
      body: { items: [{ type: "file", id: privateNote }], targetFolderId: nested },
    });
    expect(refused.status).toBe(409);
    expect(
      (
        (await hosted(`/api/files/${privateNote}/meta`, "user_alice")).json as {
          folderId: string | null;
        }
      ).folderId,
    ).toBeNull();

    const stale = await hosted("/api/items/move", "user_alice", {
      method: "POST",
      body: {
        items: [{ type: "file", id: privateNote }],
        targetFolderId: nested,
        confirm: true,
        confirmation: "b".repeat(64),
      },
    });
    expect(stale.status).toBe(409);

    const moved = await hosted("/api/items/move", "user_alice", {
      method: "POST",
      body: {
        items: [{ type: "file", id: privateNote }],
        targetFolderId: nested,
        confirm: true,
        confirmation: (preview.json as { confirmation: string }).confirmation,
      },
    });
    expect(moved.status).toBe(200);
    expect((await hosted(`/api/files/${privateNote}/shares`, "user_alice")).json).toMatchObject({
      access: "share",
      inherited: [{ folderId: sharedRoot, folderName: "Shared root" }],
    });
    const shareListing = await guest(`/api/share/${rootToken}`);
    expect(shareListing.status).toBe(200);
    expect(JSON.stringify(shareListing.json)).toContain("Share destination note");
    const movedListing = await hosted("/api/files", "user_alice");
    expect(
      (movedListing.json as { files: Array<Record<string, unknown>> }).files.find(
        (entry) => entry.id === privateNote,
      ),
    ).toMatchObject({
      visibility: "share",
      visibilityGrant: { folderName: "Shared root" },
    });

    const revoked = await hosted(`/api/folders/${sharedRoot}/shares/${rootToken}`, "user_alice", {
      method: "DELETE",
    });
    expect(revoked.status).toBe(200);
    expect((await guest(`/api/share/${rootToken}`)).status).toBe(404);
    expect((await hosted(`/api/files/${privateNote}/shares`, "user_alice")).json).toMatchObject({
      access: "private",
    });
  });

  it("applies the destination's download policy to nested descendants on move", async () => {
    const destination = await createFolder("No-download destination");
    expect((await publishFolder(destination, { allowDownload: false })).status).toBe(200);
    const source = await createFolder("Nested source");
    const child = await createFolder("Nested child", source);
    const nestedNote = await createNote("Nested policy note", child);
    const items = [{ type: "folder" as const, id: source }];
    const preview = await hosted("/api/items/move/preview", "user_alice", {
      method: "POST",
      body: { items, targetFolderId: destination },
    });
    expect(preview.status).toBe(200);
    expect(preview.json).toMatchObject({
      destinationAccess: "public",
      descendantFolders: 1,
      descendantFiles: 1,
    });
    const moved = await hosted("/api/items/move", "user_alice", {
      method: "POST",
      body: {
        items,
        targetFolderId: destination,
        confirm: true,
        confirmation: (preview.json as { confirmation: string }).confirmation,
      },
    });
    expect(moved.status).toBe(200);
    expect((await guest("/alice-notes/nested-policy-note")).status).toBe(200);
    expect((await guest("/api/public/alice-notes/notes/nested-policy-note/download")).status).toBe(
      403,
    );
    expect((await hosted(`/api/files/${nestedNote}/shares`, "user_alice")).json).toMatchObject({
      access: "public",
      publication: { source: "inherited", allowDownload: false },
    });
  });

  it("does not restore a stale parent on rename-only PATCH during a concurrent move", async () => {
    const destination = await createFolder("Concurrent move destination");
    const noteId = await createNote("Race note");
    sql(
      `CREATE TRIGGER move_note_before_rename BEFORE UPDATE OF name ON files WHEN NEW.name = 'Renamed race note' BEGIN UPDATE files SET folder_id = '${destination}' WHERE id = '${noteId}'; END`,
    );
    try {
      const patched = await hosted(`/api/files/${noteId}`, "user_alice", {
        method: "PATCH",
        body: { name: "Renamed race note" },
      });
      expect(patched.status).toBe(200);
      expect(patched.json).toMatchObject({
        name: "Renamed race note",
        folderId: destination,
      });
    } finally {
      sql("DROP TRIGGER move_note_before_rename");
    }

    const folderId = await createFolder("Race folder");
    sql(
      `CREATE TRIGGER move_folder_before_rename BEFORE UPDATE OF name ON folders WHEN NEW.name = 'Renamed race folder' BEGIN UPDATE folders SET parent_id = '${destination}' WHERE id = '${folderId}'; END`,
    );
    try {
      const patched = await hosted(`/api/folders/${folderId}`, "user_alice", {
        method: "PATCH",
        body: { name: "Renamed race folder" },
      });
      expect(patched.status).toBe(200);
      expect(patched.json).toMatchObject({
        name: "Renamed race folder",
        parentId: destination,
      });
    } finally {
      sql("DROP TRIGGER move_folder_before_rename");
    }
  });

  it("never partially moves a selection when a root disappears during commit", async () => {
    const destination = await createFolder("Atomic destination");
    const first = await createNote("Atomic first");
    const second = await createNote("Atomic second");
    const items = [
      { type: "file" as const, id: first },
      { type: "file" as const, id: second },
    ];
    const preview = await hosted("/api/items/move/preview", "user_alice", {
      method: "POST",
      body: { items, targetFolderId: destination },
    });
    expect(preview.status).toBe(200);
    sql(
      `CREATE TRIGGER vanish_second_root BEFORE UPDATE OF folder_id ON files WHEN NEW.id = '${first}' BEGIN DELETE FROM files WHERE id = '${second}'; END`,
    );
    try {
      const moved = await hosted("/api/items/move", "user_alice", {
        method: "POST",
        body: {
          items,
          targetFolderId: destination,
          confirmation: (preview.json as { confirmation: string }).confirmation,
        },
      });
      expect(moved.status).toBeGreaterThanOrEqual(400);
      expect(
        (
          (await hosted(`/api/files/${first}/meta`, "user_alice")).json as {
            folderId: string | null;
          }
        ).folderId,
      ).toBeNull();
      // The trigger runs in the same transaction, so its deletion rolls back too.
      const other = await hosted(`/api/files/${second}/meta`, "user_alice");
      expect(other.status).toBe(200);
      expect(other.json).toMatchObject({ folderId: null });
    } finally {
      sql("DROP TRIGGER vanish_second_root");
    }
  });

  it("requires confirmation before restoring private content into a newly public folder", async () => {
    const folderId = await createFolder("Published after trash");
    const noteId = await createNote("Restored draft", folderId);
    const trashed = await hosted(`/api/files/${noteId}`, "user_alice", { method: "DELETE" });
    expect(trashed.status).toBe(200);
    const ts = Date.now();
    sql(
      `INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, allow_download, source, public_pin, public_position, created_at, updated_at) VALUES ('pub-stale-restore', '${ids.alice}', 'file', '${noteId}', 'restored-draft', 1, 'inherited', NULL, NULL, ${ts}, ${ts})`,
    );
    await publishFolder(folderId);

    const refused = await hosted("/api/items/restore", "user_alice", {
      method: "POST",
      body: { items: [{ type: "file", id: noteId }] },
    });
    expect(refused.status).toBe(409);
    expect(refused.json).toMatchObject({
      code: "PUBLICATION_EXPOSURE_CONFIRMATION_REQUIRED",
    });
    expect((await hosted("/api/trash", "user_alice")).body).toContain(noteId);
    expect((await guest("/alice-notes/restored-draft")).status).toBe(404);

    const confirmed = await hosted("/api/items/restore", "user_alice", {
      method: "POST",
      body: { items: [{ type: "file", id: noteId }], confirm: true },
    });
    expect(confirmed.status).toBe(200);
    expect((await guest("/alice-notes/restored-draft")).status).toBe(200);
  });

  it("confirms conflicting Share grants before restoring a child under a no-download parent", async () => {
    const folderId = await createFolder("No-download guides");
    const noteId = await createNote("Restored shared child", folderId);
    const created = await hosted(`/api/files/${noteId}/shares`, "user_alice", {
      method: "POST",
      body: { allowDownload: true },
    });
    expect(created.status).toBe(200);
    const token = (created.json as { token: string }).token;
    expect((await guest(`/api/share/${token}?permission=download`)).status).toBe(204);

    const trashed = await hosted(`/api/files/${noteId}`, "user_alice", { method: "DELETE" });
    expect(trashed.status).toBe(200);
    expect((await guest(`/api/share/${token}`)).status).toBe(404);
    expect((await publishFolder(folderId, { allowDownload: false })).status).toBe(200);

    const refused = await hosted("/api/items/restore", "user_alice", {
      method: "POST",
      body: { items: [{ type: "file", id: noteId }] },
    });
    expect(refused.status).toBe(409);
    expect(refused.json).toMatchObject({
      code: "PUBLICATION_EXPOSURE_CONFIRMATION_REQUIRED",
      conflicts: [expect.objectContaining({ targetId: noteId, access: "share" })],
    });
    expect((await hosted("/api/trash", "user_alice")).body).toContain(noteId);
    expect((await guest("/alice-notes/restored-shared-child")).status).toBe(404);

    const confirmed = await hosted("/api/items/restore", "user_alice", {
      method: "POST",
      body: { items: [{ type: "file", id: noteId }], confirm: true },
    });
    expect(confirmed.status).toBe(200);
    expect((await guest(`/api/share/${token}`)).status).toBe(404);
    expect((await guest(`/api/share/${token}?permission=download`)).status).toBe(404);
    expect((await guest("/alice-notes/restored-shared-child")).status).toBe(200);
    expect(
      (await guest("/api/public/alice-notes/notes/restored-shared-child/download")).status,
    ).toBe(403);
    expect((await hosted(`/api/files/${noteId}/shares`, "user_alice")).json).toMatchObject({
      access: "public",
      tokens: [],
    });

    // Undo of the restore returns the item to Trash without reviving the
    // withdrawn link.
    const undone = await hosted("/api/items/trash", "user_alice", {
      method: "POST",
      body: { items: [{ type: "file", id: noteId }] },
    });
    expect(undone.status).toBe(200);
    expect((await guest(`/api/share/${token}`)).status).toBe(404);
    expect((await guest("/alice-notes/restored-shared-child")).status).toBe(404);
  });

  it("resolves conflicting Share grants across a bulk restore and trash Undo atomically", async () => {
    const folderId = await createFolder("Bulk restore guides");
    const firstId = await createNote("Bulk shared one", folderId);
    const secondId = await createNote("Bulk shared two", folderId);
    const tokens: string[] = [];
    for (const id of [firstId, secondId]) {
      const created = await hosted(`/api/files/${id}/shares`, "user_alice", {
        method: "POST",
        body: { allowDownload: true },
      });
      expect(created.status).toBe(200);
      tokens.push((created.json as { token: string }).token);
    }
    const trashed = await hosted("/api/items/trash", "user_alice", {
      method: "POST",
      body: {
        items: [
          { type: "file", id: firstId },
          { type: "file", id: secondId },
        ],
      },
    });
    expect(trashed.status).toBe(200);
    expect((await publishFolder(folderId, { allowDownload: false })).status).toBe(200);

    // Trash Undo (restore) must prompt once for the whole selection.
    const items = [
      { type: "file" as const, id: firstId },
      { type: "file" as const, id: secondId },
    ];
    const refused = await hosted("/api/items/restore", "user_alice", {
      method: "POST",
      body: { items },
    });
    expect(refused.status).toBe(409);
    expect((refused.json as { conflicts: unknown[] }).conflicts).toHaveLength(2);
    expect((await hosted("/api/trash", "user_alice")).body).toContain(firstId);
    expect((await hosted("/api/trash", "user_alice")).body).toContain(secondId);

    const confirmed = await hosted("/api/items/restore", "user_alice", {
      method: "POST",
      body: { items, confirm: true },
    });
    expect(confirmed.status).toBe(200);
    for (const token of tokens) expect((await guest(`/api/share/${token}`)).status).toBe(404);
    expect((await guest("/alice-notes/bulk-shared-one")).status).toBe(200);
    expect((await guest("/alice-notes/bulk-shared-two")).status).toBe(200);
    expect((await guest("/api/public/alice-notes/notes/bulk-shared-one/download")).status).toBe(
      403,
    );
    expect((await guest("/api/public/alice-notes/notes/bulk-shared-two/download")).status).toBe(
      403,
    );
  });

  it("rejects restoring ineligible content into a public folder without untrashing it", async () => {
    const folderId = await createFolder("Eligibility after trash");
    const ts = Date.now();
    sql(
      `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES ('file-ineligible-restore', '${ids.alice}', '${folderId}', 'Private site', 'static-site', 1, 12, NULL, 0, 0, ${ts}, ${ts}, NULL, NULL, NULL)`,
    );
    const trashed = await hosted("/api/items/trash", "user_alice", {
      method: "POST",
      body: { items: [{ type: "file", id: "file-ineligible-restore" }] },
    });
    expect(trashed.status).toBe(200);
    await publishFolder(folderId);

    const refused = await hosted("/api/items/restore", "user_alice", {
      method: "POST",
      body: { items: [{ type: "file", id: "file-ineligible-restore" }], confirm: true },
    });
    expect(refused.status).toBe(403);
    expect((await hosted("/api/trash", "user_alice")).body).toContain("file-ineligible-restore");
    expect((await guest("/alice-notes/private-site")).status).toBe(404);
  });

  it("keeps the move, inherited publication, and Share link unchanged when a batched write fails", async () => {
    const folderId = await createFolder("Move failure destination");
    await publishFolder(folderId);
    const noteId = await createNote("Move failure draft");
    const shared = await hosted(`/api/files/${noteId}/shares`, "user_alice", {
      method: "POST",
      body: {},
    });
    const token = (shared.json as { token: string }).token;
    const items = [{ type: "file" as const, id: noteId }];
    const preview = await hosted("/api/items/move/preview", "user_alice", {
      method: "POST",
      body: { items, targetFolderId: folderId },
    });
    expect(preview.status).toBe(200);
    sql(
      `CREATE TRIGGER fail_move_link_revoke BEFORE UPDATE OF revoked_at ON shares WHEN OLD.target_id = '${noteId}' BEGIN SELECT RAISE(ABORT, 'injected move link failure'); END`,
    );
    try {
      const moved = await hosted("/api/items/move", "user_alice", {
        method: "POST",
        body: {
          items,
          targetFolderId: folderId,
          confirm: true,
          confirmConflicts: true,
          confirmedConflictIds: [`file:${noteId}`],
          confirmation: (preview.json as { confirmation: string }).confirmation,
        },
      });
      expect(moved.status).toBeGreaterThanOrEqual(400);
      expect(
        (
          (await hosted(`/api/files/${noteId}/meta`, "user_alice")).json as {
            folderId: string | null;
          }
        ).folderId,
      ).toBeNull();
      expect((await hosted(`/api/files/${noteId}/shares`, "user_alice")).json).toMatchObject({
        access: "share",
      });
      expect((await guest(`/api/share/${token}`)).status).toBe(200);
      expect((await guest("/alice-notes/move-failure-draft")).status).toBe(404);
    } finally {
      sql("DROP TRIGGER fail_move_link_revoke");
    }
  });

  it("removes a new file when its inherited publication cannot be created", async () => {
    const folderId = await createFolder("Create failure destination");
    await publishFolder(folderId);
    sql(
      "CREATE TRIGGER fail_inherited_create BEFORE INSERT ON hosted_publications WHEN NEW.source = 'inherited' BEGIN SELECT RAISE(ABORT, 'injected inherited publication failure'); END",
    );
    try {
      const created = await hosted("/api/files", "user_alice", {
        method: "POST",
        body: { name: "Failed inherited create", kind: "notes", folderId },
      });
      expect(created.status).toBeGreaterThanOrEqual(400);
      expect((await hosted(`/api/files?folderId=${folderId}`, "user_alice")).body).not.toContain(
        "Failed inherited create",
      );
      expect((await guest("/alice-notes/failed-inherited-create")).status).toBe(404);
    } finally {
      sql("DROP TRIGGER fail_inherited_create");
    }
  });

  it("removes duplicate copies when inherited publication creation fails", async () => {
    const folderId = await createFolder("Duplicate failure destination");
    await publishFolder(folderId);
    const noteId = await createNote("Duplicate source");
    sql(
      "CREATE TRIGGER fail_inherited_duplicate BEFORE INSERT ON hosted_publications WHEN NEW.source = 'inherited' BEGIN SELECT RAISE(ABORT, 'injected inherited publication failure'); END",
    );
    try {
      const duplicated = await hosted("/api/items/duplicate", "user_alice", {
        method: "POST",
        body: {
          items: [{ type: "file", id: noteId }],
          targetFolderId: folderId,
        },
      });
      expect(duplicated.status).toBeGreaterThanOrEqual(400);
      expect((await hosted(`/api/files?folderId=${folderId}`, "user_alice")).body).not.toContain(
        "Duplicate source (copy)",
      );
    } finally {
      sql("DROP TRIGGER fail_inherited_duplicate");
    }
  });

  it("withdraws inherited access on folder withdrawal, Trash, suspension and cached reads", async () => {
    const folderId = await createFolder("Cache tree");
    const noteId = await createNote(
      "Cached leaf",
      folderId,
      "# Cached leaf\n\n![dot](/api/files/PLACEHOLDER/attachments/x)\n",
    );
    const uploaded = await hosted(`/api/files/${noteId}/attachments?name=dot.png`, "user_alice", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: PNG,
    });
    expect(uploaded.status).toBe(200);
    const attachmentId = (uploaded.json as { id: string }).id;
    await hosted(`/api/files/${noteId}`, "user_alice", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: notesBlob(
        `# Cached leaf\n\n![dot](/api/files/${noteId}/attachments/${attachmentId})\n`,
      ),
    });
    await publishFolder(folderId);

    const livePage = await guest("/alice-notes/cached-leaf");
    expect(livePage.status).toBe(200);
    const liveAsset = await guest(
      `/api/public/alice-notes/notes/cached-leaf/attachments/${attachmentId}`,
    );
    expect(liveAsset.status).toBe(200);
    expect(livePage.headers["cache-control"]).toMatch(/must-revalidate/);

    await hosted(`/api/folders/${folderId}/publication`, "user_alice", { method: "DELETE" });
    expect((await guest("/alice-notes/cache-tree")).status).toBe(404);
    expect((await guest("/alice-notes/cached-leaf")).status).toBe(404);
    expect(
      (await guest(`/api/public/alice-notes/notes/cached-leaf/attachments/${attachmentId}`)).status,
    ).toBe(404);
    expect((await guest("/alice-notes/cached-leaf")).body).toContain(UNAVAILABLE);

    await publishFolder(folderId);
    expect((await guest("/alice-notes/cached-leaf")).status).toBe(200);
    await hosted(`/api/folders/${folderId}`, "user_alice", { method: "DELETE" });
    expect((await guest("/alice-notes/cached-leaf")).status).toBe(404);
    expect((await guest("/alice-notes/cache-tree")).status).toBe(404);

    await hosted("/api/items/restore", "user_alice", {
      method: "POST",
      body: { items: [{ type: "folder", id: folderId }] },
    });
    expect((await guest("/alice-notes/cached-leaf")).status).toBe(200);

    sql(`UPDATE users SET disabled = 1 WHERE id = '${ids.alice}'`);
    expect((await guest("/alice-notes/cached-leaf")).status).toBe(404);
    expect((await guest("/alice-notes")).status).toBe(404);
    sql(`UPDATE users SET disabled = 0 WHERE id = '${ids.alice}'`);
    expect((await guest("/alice-notes/cached-leaf")).status).toBe(200);
  });

  it("rejects cross-account publication and member ineligible descendants, and hides hosted routes in self-hosted mode", async () => {
    const folderId = await createFolder("Alice only");
    const bob = await hosted(`/api/folders/${folderId}/publication`, "user_bob", {
      method: "PUT",
      body: { confirm: true },
    });
    expect(bob.status).toBe(404);

    const ts = Date.now();
    sql(
      `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES ('file-ineligible-html', '${ids.alice}', '${folderId}', 'Secret site', 'static-site', 1, 12, NULL, 0, 0, ${ts}, ${ts}, NULL, NULL, NULL)`,
    );
    const blocked = await publishFolder(folderId);
    expect(blocked.status).toBe(403);
    expect((await hosted(`/api/folders/${folderId}/shares`, "user_alice")).json).toMatchObject({
      access: "private",
    });
    expect((await guest("/alice-notes/alice-only")).status).toBe(404);

    if (!selfHostedWorker) throw new Error("self-hosted worker missing");
    const self = await request(selfHostedWorker, "/api/folders/anything/publication", {
      method: "PUT",
      body: { confirm: true },
    });
    expect([401, 404]).toContain(self.status);
  });

  it("keeps a directly published Note public after its granting folder is withdrawn", async () => {
    const folderId = await createFolder("Keep direct");
    const noteId = await createNote("Keep me", folderId);
    await hosted(`/api/files/${noteId}/publication`, "user_alice", { method: "PUT", body: {} });
    await publishFolder(folderId, { confirmConflicts: true });
    expect((await guest("/alice-notes/keep-me")).status).toBe(200);

    await hosted(`/api/folders/${folderId}/publication`, "user_alice", { method: "DELETE" });
    expect((await guest("/alice-notes/keep-direct")).status).toBe(404);
    expect((await guest("/alice-notes/keep-me")).status).toBe(200);
    const profile = await guest("/api/public/alice-notes");
    const names = (profile.json as { items: Array<{ name: string }> }).items.map(
      (item) => item.name,
    );
    expect(names).toContain("Keep me");
    expect(names).not.toContain("Keep direct");
  });

  it("preserves previous access when an atomic folder publication fails", async () => {
    const folderId = await createFolder("Atomic folder");
    const noteId = await createNote("Atomic child", folderId);
    const shared = await hosted(`/api/files/${noteId}/shares`, "user_alice", {
      method: "POST",
      body: { allowDownload: true },
    });
    expect(shared.status).toBe(200);
    const token = (shared.json as { token: string }).token;
    sql(
      `CREATE TRIGGER fail_folder_publish BEFORE UPDATE OF revoked_at ON shares WHEN OLD.target_id = '${noteId}' BEGIN SELECT RAISE(ABORT, 'injected failure'); END`,
    );
    try {
      const failed = await publishFolder(folderId, { confirmConflicts: true });
      expect(failed.status).toBeGreaterThanOrEqual(400);
      expect((await guest(`/api/share/${token}`)).status).toBe(200);
      expect((await guest("/alice-notes/atomic-folder")).status).toBe(404);
      expect((await guest("/alice-notes/atomic-child")).status).toBe(404);
    } finally {
      sql("DROP TRIGGER fail_folder_publish");
    }
    expect((await publishFolder(folderId, { confirmConflicts: true })).status).toBe(200);
    expect((await guest(`/api/share/${token}`)).status).toBe(404);
    expect((await guest("/alice-notes/atomic-child")).status).toBe(200);
  });

  it("rejects ineligible moves before changing location and hides ineligible inherited content", async () => {
    const destination = await createFolder("Eligibility destination");
    await publishFolder(destination);
    const noteId = await createNote("Eligibility note", destination);
    const ts = Date.now();
    sql(
      `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES ('file-ineligible-move', '${ids.alice}', NULL, 'Ineligible move', 'file', 1, 12, NULL, 0, 0, ${ts}, ${ts}, NULL, NULL, NULL)`,
    );
    const moved = await hosted("/api/items/move", "user_alice", {
      method: "POST",
      body: {
        items: [{ type: "file", id: "file-ineligible-move" }],
        targetFolderId: destination,
        confirm: true,
      },
    });
    expect(moved.status).toBe(403);
    expect(
      (
        (await hosted("/api/files/file-ineligible-move/meta", "user_alice")).json as {
          folderId: string | null;
        }
      ).folderId,
    ).toBeNull();

    sql(`UPDATE files SET kind = 'file' WHERE id = '${noteId}'`);
    expect((await guest("/api/public/alice-notes/items/eligibility-note")).status).toBe(404);
    const folder = await guest("/api/public/alice-notes/items/eligibility-destination");
    expect(JSON.stringify(folder.json)).not.toContain("Eligibility note");
    const profile = await guest("/api/public/alice-notes");
    expect(
      (profile.json as { items: Array<{ slug: string; itemCount: number | null }> }).items.find(
        (item) => item.slug === "eligibility-destination",
      )?.itemCount,
    ).toBe(0);
  });

  it("applies folder download changes to inherited descendants", async () => {
    const folderId = await createFolder("Download folder");
    await createNote("Download child", folderId);
    expect((await publishFolder(folderId)).status).toBe(200);
    expect((await guest("/api/public/alice-notes/notes/download-child/download")).status).toBe(200);
    const updated = await hosted(`/api/folders/${folderId}/publication`, "user_alice", {
      method: "PATCH",
      body: { allowDownload: false },
    });
    expect(updated.status).toBe(200);
    expect((await guest("/api/public/alice-notes/notes/download-child/download")).status).toBe(403);
    await hosted(`/api/folders/${folderId}/publication`, "user_alice", {
      method: "PATCH",
      body: { allowDownload: true },
    });
    expect((await guest("/api/public/alice-notes/notes/download-child/download")).status).toBe(200);
  });

  it("requires confirmation when a stale inherited grant would expose a moved item", async () => {
    const source = await createFolder("Stale source");
    const noteId = await createNote("Stale moved note", source);
    await publishFolder(source);
    const destination = await createFolder("Stale destination");
    await publishFolder(destination);
    sql(`DELETE FROM hosted_publications WHERE target_type = 'folder' AND target_id = '${source}'`);
    expect((await guest("/alice-notes/stale-moved-note")).status).toBe(404);
    const moved = await hosted("/api/items/move", "user_alice", {
      method: "POST",
      body: { items: [{ type: "file", id: noteId }], targetFolderId: destination },
    });
    expect(moved.status).toBe(409);
    expect((await guest("/alice-notes/stale-moved-note")).status).toBe(404);
  });

  it("switches a public folder to Share atomically and retains nested inherited access", async () => {
    const parent = await createFolder("Nested parent");
    const nested = await createFolder("Nested direct", parent);
    await createNote("Nested direct child", nested);
    expect((await publishFolder(nested, { allowDownload: false })).status).toBe(200);
    expect((await publishFolder(parent)).status).toBe(200);

    const blocked = await hosted(`/api/folders/${nested}/shares`, "user_alice", {
      method: "POST",
      body: {},
    });
    expect(blocked.status).toBe(409);
    expect((await guest("/alice-notes/nested-direct")).status).toBe(200);

    const withdrawn = await hosted(`/api/folders/${nested}/publication`, "user_alice", {
      method: "DELETE",
    });
    expect(withdrawn.status).toBe(200);
    expect((await guest("/api/public/alice-notes/items/nested-direct")).status).toBe(200);
    expect((await guest("/alice-notes/nested-direct-child")).status).toBe(200);

    sql(
      `CREATE TRIGGER fail_folder_share BEFORE INSERT ON shares WHEN NEW.target_id = '${parent}' BEGIN SELECT RAISE(ABORT, 'injected failure'); END`,
    );
    try {
      const failed = await hosted(`/api/folders/${parent}/shares`, "user_alice", {
        method: "POST",
        body: {},
      });
      expect(failed.status).toBeGreaterThanOrEqual(400);
      expect((await guest("/alice-notes/nested-parent")).status).toBe(200);
      expect((await guest("/alice-notes/nested-direct-child")).status).toBe(200);
    } finally {
      sql("DROP TRIGGER fail_folder_share");
    }

    const shared = await hosted(`/api/folders/${parent}/shares`, "user_alice", {
      method: "POST",
      body: {},
    });
    expect(shared.status).toBe(200);
    const token = (shared.json as { token: string }).token;
    expect((await guest(`/api/share/${token}`)).status).toBe(200);
    expect((await guest("/alice-notes/nested-parent")).status).toBe(404);
    expect((await guest("/alice-notes/nested-direct")).status).toBe(404);
    expect((await guest("/alice-notes/nested-direct-child")).status).toBe(404);
  });
});
