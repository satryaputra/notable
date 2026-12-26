import { execFileSync } from "node:child_process";
import { createSign, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Unstable_DevWorker, unstable_dev } from "wrangler";

// Worker HTTP acceptance for publishing Notes and profile curation (T10, T12–T15, #32).
// Disposable D1/R2 and a local Clerk mock. Tokens are minted locally.

const ROOT = process.cwd();
const WRANGLER_BIN = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const WRANGLER_CONFIG = path.join(ROOT, "wrangler.toml");

const SESSION_SECRET = "hosted-publish-session-secret-0123456789abcdef";
const CLERK_SECRET = "sk_test_hosted_publish_fixture_not_a_real_secret";
const CLERK_PUBLISHABLE = "pk_test_hosted_publish_fixture";
const ISSUER = "https://clerk.hosted-publish.test";
const OWNER_GITHUB_ID = "9201";
const ADMIN_EMAIL = "admin@publish-self-hosted.test";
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
  owner: "user-owner-publish",
  alice: "user-alice-publish",
  bob: "user-bob-publish",
  hidden: "user-hidden-publish",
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

function seedUser(id: string, email: string, admin: boolean, disabled = false): void {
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
    token: sessionToken(clerkUserId),
    headers: { origin, ...(options.headers ?? {}) },
  });
}

async function guest(pathname: string, options: RequestOptions = {}): Promise<HttpResult> {
  if (!worker) throw new Error("worker missing");
  return await request(worker, pathname, { ...options, host });
}

async function moveNote(id: string, targetFolderId: string) {
  const moved = await hosted("/api/items/move", "user_alice", {
    method: "POST",
    body: { items: [{ type: "file", id }], targetFolderId },
  });
  expect(moved.status).toBe(200);
}

async function createNote(name: string, source = `# ${name}\n\nHello readers.`): Promise<string> {
  const created = await hosted("/api/files", "user_alice", {
    method: "POST",
    body: { name, kind: "notes" },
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

beforeAll(async () => {
  tempRoot = mkdtempSync(path.join(tmpdir(), "notable-hosted-publish-"));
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
    githubId: "2201",
    githubLogin: "alice-notes",
  });
  accounts.set("user_bob", {
    clerkUserId: "user_bob",
    githubId: "2202",
    githubLogin: "bob-notes",
  });
  accounts.set("user_hidden", {
    clerkUserId: "user_hidden",
    githubId: "2203",
    githubLogin: "hidden-notes",
  });

  seedUser(ids.owner, "owner@hosted-publish.test", true);
  seedUser(ids.alice, "alice@hosted-publish.test", false);
  seedUser(ids.bob, "bob@hosted-publish.test", false);
  seedUser(ids.hidden, "hidden@hosted-publish.test", false, true);
  seedIdentity(ids.owner, "user_owner", OWNER_GITHUB_ID, "satryaputra");
  seedIdentity(ids.alice, "user_alice", "2201", "alice-notes");
  seedIdentity(ids.bob, "user_bob", "2202", "bob-notes");
  seedIdentity(ids.hidden, "user_hidden", "2203", "hidden-notes");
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
  sql(
    `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('hidden-notes', '${ids.hidden}', NULL, ${claimedAt})`,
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

describe("hosted Note publication (T10 T12 T13)", () => {
  beforeEach(() => {
    // Keep each scenario independent of writes made by earlier tests.
    // The quota suite exercises throttling within a single scenario.
    sql(`DELETE FROM hosted_rate_limits WHERE key IN ('write:${ids.alice}', 'write:${ids.bob}')`);
  }, 60_000);

  it("publishes a Private Note to a readable slug and lists it on the profile", async () => {
    const noteId = await createNote("Meeting Notes");
    const published = await hosted(`/api/files/${noteId}/publication`, "user_alice", {
      method: "PUT",
      body: { allowDownload: true },
    });
    expect(published.status).toBe(200);
    expect(published.json).toMatchObject({
      access: "public",
      publication: {
        slug: "meeting-notes",
        allowDownload: true,
        canonicalPath: "/alice-notes/meeting-notes",
      },
    });

    const access = await hosted(`/api/files/${noteId}/shares`, "user_alice");
    expect(access.status).toBe(200);
    expect(access.json).toMatchObject({ access: "public" });

    const profile = await guest("/api/public/alice-notes");
    expect(profile.status).toBe(200);
    expect(profile.json).toMatchObject({
      items: [expect.objectContaining({ name: "Meeting Notes", slug: "meeting-notes" })],
    });

    const page = await guest("/alice-notes/meeting-notes");
    expect(page.status).toBe(200);
    expect(page.headers["content-type"]).toMatch(/text\/html/);
    expect(page.headers["cache-control"]).toMatch(/must-revalidate/);
    expect(page.body).toContain("Hello readers.");
    expect(page.body).toContain(
      `<link rel="canonical" href="${origin}/alice-notes/meeting-notes"/>`,
    );
    expect(page.body).toContain(
      `<meta property="og:title" content="Meeting Notes · alice-notes · Notable"/>`,
    );
    expect(page.body).toContain(
      `<meta property="og:url" content="${origin}/alice-notes/meeting-notes"/>`,
    );
    expect(page.body).toContain("alice-notes");
    expect(page.body).not.toContain("Try free");
    expect(page.body).not.toContain(UNAVAILABLE);

    const listed = await hosted("/api/publications", "user_alice");
    expect(listed.status).toBe(200);
    expect(listed.json).toMatchObject({
      publications: [expect.objectContaining({ id: noteId, slug: "meeting-notes" })],
    });
  });

  it("suffixes duplicate titles, falls back for blank titles, and preserves slugs after rename or move", async () => {
    const first = await createNote("Duplicate slug");
    const second = await createNote("Duplicate slug");
    const blank = await createNote("!!!");
    const original = await hosted(`/api/files/${first}/publication`, "user_alice", {
      method: "PUT",
      body: {},
    });
    const dup = await hosted(`/api/files/${second}/publication`, "user_alice", {
      method: "PUT",
      body: {},
    });
    const fallback = await hosted(`/api/files/${blank}/publication`, "user_alice", {
      method: "PUT",
      body: {},
    });
    expect(original.json).toMatchObject({ publication: { slug: "duplicate-slug" } });
    expect(dup.json).toMatchObject({ publication: { slug: "duplicate-slug-2" } });
    expect(fallback.json).toMatchObject({ publication: { slug: "note" } });

    const folder = await hosted("/api/folders", "user_alice", {
      method: "POST",
      body: { name: "Archive" },
    });
    const folderId = (folder.json as { id: string }).id;
    const renamed = await hosted(`/api/files/${first}`, "user_alice", {
      method: "PATCH",
      body: { name: "Renamed meeting" },
    });
    expect(renamed.status).toBe(200);
    await moveNote(first, folderId);
    const access = await hosted(`/api/files/${first}/shares`, "user_alice");
    expect(access.json).toMatchObject({ publication: { slug: "duplicate-slug" } });
    const page = await guest("/alice-notes/duplicate-slug");
    expect(page.status).toBe(200);
    expect(page.body).toContain("Renamed meeting");
  });

  it("retires the previous URL after a confirmed slug edit and 404s the old address", async () => {
    const noteId = await createNote("Slug edit note");
    await hosted(`/api/files/${noteId}/publication`, "user_alice", { method: "PUT", body: {} });
    const cancelled = await hosted(`/api/files/${noteId}/publication`, "user_alice", {
      method: "PATCH",
      body: { slug: "fresh-slug" },
    });
    expect(cancelled.status).toBe(409);
    expect((await guest("/alice-notes/slug-edit-note")).status).toBe(200);

    const edited = await hosted(`/api/files/${noteId}/publication`, "user_alice", {
      method: "PATCH",
      body: { slug: "fresh-slug", confirm: true },
    });
    expect(edited.status).toBe(200);
    expect((await guest("/alice-notes/fresh-slug")).status).toBe(200);
    const old = await guest("/alice-notes/slug-edit-note");
    expect(old.status).toBe(404);
    expect(old.body).toContain(UNAVAILABLE);
    expect(old.headers.location).toBeUndefined();
  });

  it("requires confirmation to publish a shared Note and keeps the token if confirmation is missing", async () => {
    const noteId = await createNote("Shared then public");
    const shared = await hosted(`/api/files/${noteId}/shares`, "user_alice", {
      method: "POST",
      body: { allowDownload: true },
    });
    expect(shared.status).toBe(200);
    const token = (shared.json as { token: string }).token;

    const refused = await hosted(`/api/files/${noteId}/publication`, "user_alice", {
      method: "PUT",
      body: { allowDownload: true },
    });
    expect(refused.status).toBe(409);
    expect((await guest(`/api/share/${token}`)).status).toBe(200);
    expect((await hosted(`/api/files/${noteId}/shares`, "user_alice")).json).toMatchObject({
      access: "share",
    });

    const published = await hosted(`/api/files/${noteId}/publication`, "user_alice", {
      method: "PUT",
      body: { allowDownload: true, confirm: true },
    });
    expect(published.status).toBe(200);
    expect((await guest(`/api/share/${token}`)).status).toBe(404);
    expect((await guest("/alice-notes/shared-then-public")).status).toBe(200);
  });

  it("switches Public to Share with a fresh token and never redirects the slug", async () => {
    const noteId = await createNote("Public then share");
    await hosted(`/api/files/${noteId}/publication`, "user_alice", { method: "PUT", body: {} });
    const shared = await hosted(`/api/files/${noteId}/shares`, "user_alice", {
      method: "POST",
      body: { allowDownload: true },
    });
    expect(shared.status).toBe(200);
    const token = (shared.json as { token: string }).token;
    const slug = await guest("/alice-notes/public-then-share");
    expect(slug.status).toBe(404);
    expect(slug.body).toContain(UNAVAILABLE);
    expect(slug.body).not.toContain(token);
    expect(slug.headers.location).toBeUndefined();
    expect((await guest(`/api/share/${token}`)).status).toBe(200);
    expect((await hosted(`/api/files/${noteId}/shares`, "user_alice")).json).toMatchObject({
      access: "share",
    });
  });

  it("keeps retired slugs reserved for the original Note and lets another owner reuse the same slug", async () => {
    const original = await createNote("Reserved title");
    await hosted(`/api/files/${original}/publication`, "user_alice", { method: "PUT", body: {} });
    await hosted(`/api/files/${original}/shares`, "user_alice", { method: "DELETE" });
    expect((await guest("/alice-notes/reserved-title")).status).toBe(404);

    const other = await createNote("Reserved title");
    const taken = await hosted(`/api/files/${other}/publication`, "user_alice", {
      method: "PUT",
      body: {},
    });
    expect(taken.json).toMatchObject({ publication: { slug: "reserved-title-2" } });
    expect((await guest("/alice-notes/reserved-title")).status).toBe(404);

    const reclaimed = await hosted(`/api/files/${original}/publication`, "user_alice", {
      method: "PUT",
      body: {},
    });
    expect(reclaimed.json).toMatchObject({ publication: { slug: "reserved-title" } });
    expect((await guest("/alice-notes/reserved-title")).status).toBe(200);

    const bobNote = await hosted("/api/files", "user_bob", {
      method: "POST",
      body: { name: "Reserved title", kind: "notes" },
    });
    const bobId = (bobNote.json as { id: string }).id;
    await hosted(`/api/files/${bobId}`, "user_bob", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: notesBlob("# Reserved title\n\nBob can use the same slug."),
    });
    const bobPublished = await hosted(`/api/files/${bobId}/publication`, "user_bob", {
      method: "PUT",
      body: {},
    });
    expect(bobPublished.json).toMatchObject({
      publication: { slug: "reserved-title", canonicalPath: "/bob-notes/reserved-title" },
    });
    expect((await guest("/bob-notes/reserved-title")).status).toBe(200);
  });

  it("makes a Public Note Private and removes every remaining public read path", async () => {
    const noteId = await createNote("Withdraw me");
    await hosted(`/api/files/${noteId}/publication`, "user_alice", { method: "PUT", body: {} });
    const warmed = await guest("/alice-notes/withdraw-me");
    expect(warmed.status).toBe(200);
    const privatized = await hosted(`/api/files/${noteId}/shares`, "user_alice", {
      method: "DELETE",
    });
    expect(privatized.status).toBe(200);
    const after = await guest("/alice-notes/withdraw-me");
    expect(after.status).toBe(404);
    expect(after.body).toContain(UNAVAILABLE);
    expect((await guest("/api/public/alice-notes/items/withdraw-me")).status).toBe(404);
  });

  it("shows autosaved Note content and protects attachments, downloads, Trash and hidden accounts", async () => {
    const noteId = await createNote(
      "Illustrated note",
      "# Illustrated note\n\n```ts\nconst n = 1;\n```\n\n```mermaid\ngraph TD; A-->B;\n```\n",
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
        `# Illustrated note\n\n![dot](/api/files/${noteId}/attachments/${attachmentId})\n\nSaved again.`,
      ),
    });
    await hosted(`/api/files/${noteId}/publication`, "user_alice", {
      method: "PUT",
      body: { allowDownload: true },
    });

    const page = await guest("/alice-notes/illustrated-note");
    expect(page.body).toContain("Saved again.");
    expect(page.body).toContain(
      `/api/public/alice-notes/notes/illustrated-note/attachments/${attachmentId}`,
    );
    const image = await guest(
      `/api/public/alice-notes/notes/illustrated-note/attachments/${attachmentId}`,
    );
    expect(image.status).toBe(200);
    expect((await guest("/api/public/alice-notes/notes/illustrated-note/download")).status).toBe(
      200,
    );

    await hosted(`/api/files/${noteId}/publication`, "user_alice", {
      method: "PATCH",
      body: { allowDownload: false },
    });
    expect((await guest("/api/public/alice-notes/notes/illustrated-note/download")).status).toBe(
      403,
    );
    expect((await guest("/alice-notes/illustrated-note")).status).toBe(200);

    await hosted(`/api/files/${noteId}`, "user_alice", { method: "DELETE" });
    expect((await guest("/alice-notes/illustrated-note")).status).toBe(404);
    expect(
      (await guest(`/api/public/alice-notes/notes/illustrated-note/attachments/${attachmentId}`))
        .status,
    ).toBe(404);

    const otherNote = await createNote("Other illustrated");
    await hosted(`/api/files/${otherNote}/publication`, "user_alice", {
      method: "PUT",
      body: {},
    });
    expect(
      (await guest(`/api/public/alice-notes/notes/other-illustrated/attachments/${attachmentId}`))
        .status,
    ).toBe(404);
    expect((await guest(`/api/files/${noteId}/attachments/${attachmentId}`)).status).toBe(401);

    const hiddenNote = await hosted("/api/files", "user_hidden", {
      method: "POST",
      body: { name: "Hidden note", kind: "notes" },
    });
    expect(hiddenNote.status).toBe(401);

    const bobNote = await hosted("/api/files", "user_bob", {
      method: "POST",
      body: { name: "Bob note", kind: "notes" },
    });
    const bobId = (bobNote.json as { id: string }).id;
    const stolen = await hosted(`/api/files/${bobId}/publication`, "user_alice", {
      method: "PUT",
      body: {},
    });
    expect(stolen.status).toBe(404);
  });

  it("hides a published Note immediately when the account is suspended", async () => {
    if (!worker) throw new Error("worker missing");
    const noteId = await createNote("Suspend me");
    const publicThumb = await hosted(`/api/files/${noteId}/thumb`, "user_alice", {
      method: "PUT",
      headers: { "content-type": "image/svg+xml" },
      body: "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
    });
    expect(publicThumb.status).toBe(200);
    await hosted(`/api/files/${noteId}/publication`, "user_alice", { method: "PUT", body: {} });
    const sharedNoteId = await createNote("Suspend shared link");
    const thumb = await hosted(`/api/files/${sharedNoteId}/thumb`, "user_alice", {
      method: "PUT",
      headers: { "content-type": "image/svg+xml" },
      body: "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
    });
    expect(thumb.status).toBe(200);
    const shared = await hosted(`/api/files/${sharedNoteId}/shares`, "user_alice", {
      method: "POST",
      body: {},
    });
    expect(shared.status).toBe(200);
    const shareToken = (shared.json as { token: string }).token;
    const aliceSession = sessionToken("user_alice");
    expect((await guest("/alice-notes/suspend-me")).status).toBe(200);
    expect((await guest(`/api/public/alice-notes/thumbs/${noteId}`)).status).toBe(200);
    expect((await guest(`/api/share/${shareToken}`)).status).toBe(200);
    expect((await guest(`/api/share/${shareToken}/thumb`)).status).toBe(200);
    const suspended = await hosted(`/api/admin/users/${ids.alice}`, "user_owner", {
      method: "PATCH",
      body: { disabled: true },
    });
    expect(suspended.status).toBe(200);
    expect((await request(worker, "/api/me", { host, token: aliceSession })).status).toBe(401);
    const hidden = await guest("/alice-notes/suspend-me");
    expect(hidden.status).toBe(404);
    expect(hidden.body).toContain(UNAVAILABLE);
    expect((await guest("/api/public/alice-notes/items/suspend-me")).status).toBe(404);
    expect((await guest(`/api/public/alice-notes/thumbs/${noteId}`)).status).toBe(404);
    expect((await guest(`/api/share/${shareToken}`)).status).toBe(404);
    expect((await guest(`/api/share/${shareToken}/thumb`)).status).toBe(404);
    const restored = await hosted(`/api/admin/users/${ids.alice}`, "user_owner", {
      method: "PATCH",
      body: { disabled: false },
    });
    expect(restored.status).toBe(200);
    expect((await guest("/alice-notes/suspend-me")).status).toBe(200);
    expect((await guest(`/api/public/alice-notes/thumbs/${noteId}`)).status).toBe(200);
    expect((await guest(`/api/share/${shareToken}`)).status).toBe(200);
    expect((await guest(`/api/share/${shareToken}/thumb`)).status).toBe(200);
    expect((await request(worker, "/api/me", { host, token: aliceSession })).status).toBe(200);
  });

  it("lets two concurrent first publications keep unique slugs", async () => {
    const a = await createNote("Race title");
    const b = await createNote("Race title");
    const [one, two] = await Promise.all([
      hosted(`/api/files/${a}/publication`, "user_alice", { method: "PUT", body: {} }),
      hosted(`/api/files/${b}/publication`, "user_alice", { method: "PUT", body: {} }),
    ]);
    expect(one.status).toBe(200);
    expect(two.status).toBe(200);
    const slugs = [
      (one.json as { publication: { slug: string } }).publication.slug,
      (two.json as { publication: { slug: string } }).publication.slug,
    ].sort();
    expect(slugs).toEqual(["race-title", "race-title-2"]);
  });

  it("persists creator-only public pinning and ordering in API and server-rendered profiles", async () => {
    const firstId = await createNote("Layout first");
    const secondId = await createNote("Layout second");
    for (const id of [firstId, secondId]) {
      expect(
        (await hosted(`/api/files/${id}/publication`, "user_alice", { method: "PUT" })).status,
      ).toBe(200);
    }

    const current = await hosted("/api/publications", "user_alice");
    expect(current.status).toBe(200);
    const publications = (
      current.json as {
        publications: Array<{
          id: string;
          type: "file" | "folder";
          pinned: boolean;
          position: number | null;
        }>;
      }
    ).publications;
    expect(publications.find((item) => item.id === firstId)).toMatchObject({
      type: "file",
      pinned: false,
      position: null,
    });
    expect(publications.find((item) => item.id === secondId)).toMatchObject({
      type: "file",
      pinned: false,
      position: null,
    });
    const layout = [
      { type: "file", id: secondId, pinned: true, position: 0 },
      { type: "file", id: firstId, pinned: false, position: 1 },
    ] as const;
    const saved = await hosted("/api/publications/layout", "user_alice", {
      method: "PATCH",
      body: { items: layout },
    });
    expect(saved.status).toBe(200);

    const profile = await guest("/api/public/alice-notes");
    const slugs = (profile.json as { items: Array<{ slug: string }> }).items.map(
      (item) => item.slug,
    );
    expect(slugs.slice(0, 2)).toEqual(["layout-second", "layout-first"]);
    for (const view of ["grid", "list"]) {
      const html = await guest(`/alice-notes?view=${view}`);
      expect(html.status).toBe(200);
      expect(html.body.indexOf("/alice-notes/layout-second")).toBeLessThan(
        html.body.indexOf("/alice-notes/layout-first"),
      );
    }

    const outsider = await hosted("/api/publications/layout", "user_bob", {
      method: "PATCH",
      body: { items: layout },
    });
    expect(outsider.status).toBe(404);
    const unchanged = await guest("/api/public/alice-notes");
    expect(
      (unchanged.json as { items: Array<{ slug: string }> }).items
        .slice(0, 2)
        .map((item) => item.slug),
    ).toEqual(["layout-second", "layout-first"]);
  });

  it("carries creator layout changes through nested Grid and List after visitor reload", async () => {
    const createdFolder = await hosted("/api/folders", "user_alice", {
      method: "POST",
      body: { name: "Curated collection" },
    });
    expect(createdFolder.status).toBe(200);
    const folderId = (createdFolder.json as { id: string }).id;
    const childId = await createNote("Nested child note");
    await moveNote(childId, folderId);

    const folderPublished = await hosted(`/api/folders/${folderId}/publication`, "user_alice", {
      method: "PUT",
      body: { confirm: true },
    });
    expect(folderPublished.status).toBe(200);
    const folderSlug = (folderPublished.json as { publication: { slug: string } }).publication.slug;

    const rootNoteId = await createNote("Pinned root note");
    expect(
      (await hosted(`/api/files/${rootNoteId}/publication`, "user_alice", { method: "PUT" }))
        .status,
    ).toBe(200);

    const current = await hosted("/api/publications", "user_alice");
    expect(current.status).toBe(200);
    const direct = (
      current.json as {
        publications: Array<{
          id: string;
          type: "file" | "folder";
          pinned: boolean;
          position: number | null;
        }>;
      }
    ).publications;
    const ordered = [
      { type: "file" as const, id: rootNoteId, pinned: true, position: 0 },
      { type: "folder" as const, id: folderId, pinned: false, position: 1 },
      ...direct
        .filter((item) => item.id !== rootNoteId && item.id !== folderId)
        .map((item, index) => ({
          type: item.type,
          id: item.id,
          pinned: false,
          position: index + 2,
        })),
    ];
    expect(
      (
        await hosted("/api/publications/layout", "user_alice", {
          method: "PATCH",
          body: { items: ordered },
        })
      ).status,
    ).toBe(200);

    const visitorProfile = await guest("/api/public/alice-notes");
    expect(visitorProfile.status).toBe(200);
    expect(
      (visitorProfile.json as { items: Array<{ slug: string }> }).items
        .slice(0, 2)
        .map((item) => item.slug),
    ).toEqual(["pinned-root-note", folderSlug]);

    for (const view of ["grid", "list"]) {
      for (let reload = 0; reload < 2; reload += 1) {
        const html = await guest(`/alice-notes?view=${view}`);
        expect(html.status).toBe(200);
        expect(html.body.indexOf("/alice-notes/pinned-root-note")).toBeLessThan(
          html.body.indexOf(`/alice-notes/${folderSlug}`),
        );
      }
    }

    const nested = await guest(`/api/public/alice-notes/items/${folderSlug}`);
    expect(nested.status).toBe(200);
    expect(
      (nested.json as { items: Array<{ slug: string }> }).items.map((item) => item.slug),
    ).toEqual(["nested-child-note"]);
    for (const view of ["grid", "list"]) {
      const html = await guest(`/alice-notes/${folderSlug}?view=${view}`);
      expect(html.status).toBe(200);
      expect(html.body).toContain("/alice-notes/nested-child-note");
    }

    const inheritedOverride = await hosted("/api/publications/layout", "user_alice", {
      method: "PATCH",
      body: { items: [{ type: "file", id: childId, pinned: true, position: 0 }] },
    });
    expect(inheritedOverride.status).toBe(404);
    const afterAttempt = await guest("/api/public/alice-notes");
    expect(
      (afterAttempt.json as { items: Array<{ slug: string }> }).items
        .slice(0, 2)
        .map((item) => item.slug),
    ).toEqual(["pinned-root-note", folderSlug]);
  });

  it("rejects a mixed invalid or unconfirmed slug PATCH without changing downloads", async () => {
    const noteId = await createNote("Atomic patch note");
    const published = await hosted(`/api/files/${noteId}/publication`, "user_alice", {
      method: "PUT",
      body: { allowDownload: true },
    });
    expect(published.status).toBe(200);
    expect((await guest("/api/public/alice-notes/notes/atomic-patch-note/download")).status).toBe(
      200,
    );

    const invalid = await hosted(`/api/files/${noteId}/publication`, "user_alice", {
      method: "PATCH",
      body: { slug: "Not A Slug", allowDownload: false, confirm: true },
    });
    expect(invalid.status).toBe(400);
    const afterInvalid = await hosted(`/api/files/${noteId}/shares`, "user_alice");
    expect(afterInvalid.json).toMatchObject({
      access: "public",
      publication: { slug: "atomic-patch-note", allowDownload: true },
    });
    expect((await guest("/alice-notes/atomic-patch-note")).status).toBe(200);
    expect((await guest("/api/public/alice-notes/notes/atomic-patch-note/download")).status).toBe(
      200,
    );

    const unconfirmed = await hosted(`/api/files/${noteId}/publication`, "user_alice", {
      method: "PATCH",
      body: { slug: "atomic-patch-renamed", allowDownload: false },
    });
    expect(unconfirmed.status).toBe(409);
    const afterUnconfirmed = await hosted(`/api/files/${noteId}/shares`, "user_alice");
    expect(afterUnconfirmed.json).toMatchObject({
      access: "public",
      publication: { slug: "atomic-patch-note", allowDownload: true },
    });
    expect((await guest("/alice-notes/atomic-patch-note")).status).toBe(200);
    expect((await guest("/api/public/alice-notes/notes/atomic-patch-note/download")).status).toBe(
      200,
    );
  });

  it("rejects a conflicting slug PATCH without changing the current publication", async () => {
    const first = await createNote("Conflict owner slug");
    const second = await createNote("Conflict other slug");
    await hosted(`/api/files/${first}/publication`, "user_alice", {
      method: "PUT",
      body: { allowDownload: true },
    });
    await hosted(`/api/files/${second}/publication`, "user_alice", { method: "PUT", body: {} });

    const conflict = await hosted(`/api/files/${first}/publication`, "user_alice", {
      method: "PATCH",
      body: { slug: "conflict-other-slug", allowDownload: false, confirm: true },
    });
    expect(conflict.status).toBe(409);
    expect((await hosted(`/api/files/${first}/shares`, "user_alice")).json).toMatchObject({
      access: "public",
      publication: { slug: "conflict-owner-slug", allowDownload: true },
    });
    expect((await guest("/alice-notes/conflict-owner-slug")).status).toBe(200);
    expect((await guest("/alice-notes/conflict-other-slug")).status).toBe(200);
    expect((await guest("/api/public/alice-notes/notes/conflict-owner-slug/download")).status).toBe(
      200,
    );
  });

  it("keeps a retired slug reserved when publication cannot be committed", async () => {
    const original = await createNote("Batch fail slug");
    await hosted(`/api/files/${original}/publication`, "user_alice", { method: "PUT", body: {} });
    await hosted(`/api/files/${original}/shares`, "user_alice", { method: "DELETE" });
    expect((await guest("/alice-notes/batch-fail-slug")).status).toBe(404);

    sql(`CREATE TRIGGER reject_publication_insert BEFORE INSERT ON hosted_publications
         BEGIN SELECT RAISE(ABORT, 'publication unavailable'); END;`);
    try {
      const failed = await hosted(`/api/files/${original}/publication`, "user_alice", {
        method: "PUT",
        body: {},
      });
      expect(failed.status).toBeGreaterThanOrEqual(400);
      expect((await hosted(`/api/files/${original}/shares`, "user_alice")).json).toMatchObject({
        access: "private",
      });
    } finally {
      sql("DROP TRIGGER IF EXISTS reject_publication_insert");
    }

    const other = await createNote("Batch fail slug");
    const taken = await hosted(`/api/files/${other}/publication`, "user_alice", {
      method: "PUT",
      body: {},
    });
    expect(taken.status).toBe(200);
    expect(taken.json).toMatchObject({ publication: { slug: "batch-fail-slug-2" } });
    expect((await guest("/alice-notes/batch-fail-slug")).status).toBe(404);

    const reclaimed = await hosted(`/api/files/${original}/publication`, "user_alice", {
      method: "PUT",
      body: {},
    });
    expect(reclaimed.status).toBe(200);
    expect(reclaimed.json).toMatchObject({ publication: { slug: "batch-fail-slug" } });
    expect((await guest("/alice-notes/batch-fail-slug")).status).toBe(200);
  });

  it("never leaves an active Share token and a public listing on the same Note", async () => {
    const noteId = await createNote("Concurrent access note");
    const [published, shared] = await Promise.all([
      hosted(`/api/files/${noteId}/publication`, "user_alice", {
        method: "PUT",
        body: { confirm: true },
      }),
      hosted(`/api/files/${noteId}/shares`, "user_alice", {
        method: "POST",
        body: { allowDownload: true },
      }),
    ]);
    expect(
      [published.status, shared.status].every((status) => status === 200 || status === 409),
    ).toBe(true);

    const access = await hosted(`/api/files/${noteId}/shares`, "user_alice");
    const state = access.json as {
      access: string;
      tokens: { token: string }[];
      publication: { slug: string } | null;
    };
    expect(["public", "share"]).toContain(state.access);
    if (state.access === "public") {
      expect(state.tokens).toEqual([]);
      expect((await guest("/alice-notes/concurrent-access-note")).status).toBe(200);
    } else {
      expect(state.publication).toBeNull();
      expect(state.tokens.length).toBeGreaterThan(0);
      expect((await guest("/alice-notes/concurrent-access-note")).status).toBe(404);
      expect((await guest(`/api/share/${state.tokens[0]?.token}`)).status).toBe(200);
    }
  });

  it("retires the live slug when a confirmed edit races with making the Note Private", async () => {
    for (let i = 0; i < 6; i += 1) {
      const noteId = await createNote(`Retire race slug ${i}`);
      await hosted(`/api/files/${noteId}/publication`, "user_alice", { method: "PUT", body: {} });
      const nextSlug = `retire-race-next-${i}`;
      const [edited, privatized] = await Promise.all([
        hosted(`/api/files/${noteId}/publication`, "user_alice", {
          method: "PATCH",
          body: { slug: nextSlug, confirm: true },
        }),
        hosted(`/api/files/${noteId}/shares`, "user_alice", { method: "DELETE" }),
      ]);
      expect(edited.status === 200 || edited.status === 404 || edited.status === 409).toBe(true);
      expect(privatized.status).toBe(200);

      const access = await hosted(`/api/files/${noteId}/shares`, "user_alice");
      const state = access.json as {
        access: string;
        publication: { slug: string } | null;
      };
      expect((await guest(`/alice-notes/retire-race-slug-${i}`)).status).toBe(404);
      if (state.access === "public") {
        expect(state.publication?.slug).toBe(nextSlug);
        expect((await guest(`/alice-notes/${nextSlug}`)).status).toBe(200);
      } else {
        expect(state.access).toBe("private");
        if (edited.status === 200) {
          expect((await guest(`/alice-notes/${nextSlug}`)).status).toBe(404);
          const other = await createNote(`Retire race next ${i}`);
          const claimed = await hosted(`/api/files/${other}/publication`, "user_alice", {
            method: "PUT",
            body: {},
          });
          expect(claimed.json).toMatchObject({ publication: { slug: `${nextSlug}-2` } });
        }
      }
    }
  });

  it("reuses one Share token after Public to Share and keeps both retired slugs reserved", async () => {
    const noteId = await createNote("Repeat share slug");
    await hosted(`/api/files/${noteId}/publication`, "user_alice", { method: "PUT", body: {} });
    const edited = await hosted(`/api/files/${noteId}/publication`, "user_alice", {
      method: "PATCH",
      body: { slug: "repeat-share-next", confirm: true },
    });
    expect(edited.status).toBe(200);

    const first = await hosted(`/api/files/${noteId}/shares`, "user_alice", {
      method: "POST",
      body: { allowDownload: true },
    });
    expect(first.status).toBe(200);
    const token = (first.json as { token: string }).token;
    expect((await guest("/alice-notes/repeat-share-slug")).status).toBe(404);
    expect((await guest("/alice-notes/repeat-share-next")).status).toBe(404);
    expect((await guest(`/api/share/${token}`)).status).toBe(200);

    const repeated = await hosted(`/api/files/${noteId}/shares`, "user_alice", {
      method: "POST",
      body: { allowDownload: true },
    });
    expect(repeated.status).toBe(200);
    expect((repeated.json as { token: string }).token).toBe(token);

    const otherOld = await createNote("Repeat share slug");
    const otherNext = await createNote("Repeat share next");
    const claimedOld = await hosted(`/api/files/${otherOld}/publication`, "user_alice", {
      method: "PUT",
      body: {},
    });
    const claimedNext = await hosted(`/api/files/${otherNext}/publication`, "user_alice", {
      method: "PUT",
      body: {},
    });
    expect(claimedOld.json).toMatchObject({ publication: { slug: "repeat-share-slug-2" } });
    expect(claimedNext.json).toMatchObject({ publication: { slug: "repeat-share-next-2" } });
  });

  it("refuses to switch a directly public Note under a published parent to Share", async () => {
    const folder = await hosted("/api/folders", "user_alice", {
      method: "POST",
      body: { name: "Guard parent" },
    });
    expect(folder.status).toBe(200);
    const folderId = (folder.json as { id: string }).id;
    const noteId = await createNote("Guarded child note");
    await moveNote(noteId, folderId);

    // Publish the parent first so the Note inherits Public access, then
    // promote the Note to a direct publication while still inside it.
    const publishedFolder = await hosted(`/api/folders/${folderId}/publication`, "user_alice", {
      method: "PUT",
      body: { confirm: true },
    });
    expect(publishedFolder.status).toBe(200);
    const direct = await hosted(`/api/files/${noteId}/publication`, "user_alice", {
      method: "PUT",
      body: {},
    });
    expect(direct.status).toBe(200);
    expect((await hosted(`/api/files/${noteId}/shares`, "user_alice")).json).toMatchObject({
      access: "public",
      publication: { source: "direct" },
    });

    const blocked = await hosted(`/api/files/${noteId}/shares`, "user_alice", {
      method: "POST",
      body: { allowDownload: true },
    });
    expect(blocked.status).toBe(409);
    expect((await guest("/alice-notes/guarded-child-note")).status).toBe(200);
    expect((await hosted(`/api/files/${noteId}/shares`, "user_alice")).json).toMatchObject({
      access: "public",
      tokens: [],
    });

    // Once the parent stops granting Public access, the Note can switch.
    const withdrewParent = await hosted(`/api/folders/${folderId}/publication`, "user_alice", {
      method: "DELETE",
    });
    expect(withdrewParent.status).toBe(200);
    const shared = await hosted(`/api/files/${noteId}/shares`, "user_alice", {
      method: "POST",
      body: {},
    });
    expect(shared.status).toBe(200);
    expect((await guest("/alice-notes/guarded-child-note")).status).toBe(404);
    expect((await guest(`/api/share/${(shared.json as { token: string }).token}`)).status).toBe(
      200,
    );
  });

  it("refuses unsupported legacy BlockNote publication instead of showing an empty article", async () => {
    const noteId = await createNote("Legacy note");
    const legacy = JSON.stringify({
      kind: "notes",
      blocks: [{ type: "paragraph", content: "Legacy BlockNote body" }],
    });
    const saved = await hosted(`/api/files/${noteId}`, "user_alice", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: legacy,
    });
    expect(saved.status).toBe(200);

    const refused = await hosted(`/api/files/${noteId}/publication`, "user_alice", {
      method: "PUT",
      body: {},
    });
    expect(refused.status).toBe(409);
    expect((await guest("/alice-notes/legacy-note")).status).toBe(404);

    // Once saved as canonical Markdown, publication renders the article.
    const converted = await hosted(`/api/files/${noteId}`, "user_alice", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: notesBlob("# Legacy note\n\nConverted Markdown body."),
    });
    expect(converted.status).toBe(200);
    const published = await hosted(`/api/files/${noteId}/publication`, "user_alice", {
      method: "PUT",
      body: {},
    });
    expect(published.status).toBe(200);
    const page = await guest("/alice-notes/legacy-note");
    expect(page.status).toBe(200);
    expect(page.body).toContain("Converted Markdown body.");

    // A published Note reverting to a legacy blob must not render empty.
    await hosted(`/api/files/${noteId}`, "user_alice", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: legacy,
    });
    const unsupported = await guest("/alice-notes/legacy-note");
    expect(unsupported.status).toBe(404);
    expect(unsupported.body).toContain(UNAVAILABLE);
    expect((await guest("/api/public/alice-notes/items/legacy-note")).status).toBe(404);
  });
});

describe("self-hosted publication routes stay unavailable", () => {
  it("keeps self-hosted sharing without a Public publication API", async () => {
    if (!selfHostedWorker) throw new Error("self-hosted worker missing");
    const login = await request(selfHostedWorker, "/api/auth/login", {
      method: "POST",
      body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    expect(login.status).toBe(200);
    const cookie = String(login.headers["set-cookie"] ?? "").split(";")[0] ?? "";
    const created = await request(selfHostedWorker, "/api/files", {
      method: "POST",
      cookie,
      body: { name: "Local note", kind: "notes" },
    });
    expect(created.status).toBe(200);
    const id = (created.json as { id: string }).id;
    const published = await request(selfHostedWorker, `/api/files/${id}/publication`, {
      method: "PUT",
      cookie,
      body: { allowDownload: true },
    });
    expect(published.status).toBe(404);
    const access = await request(selfHostedWorker, `/api/files/${id}/shares`, { cookie });
    expect(access.json).toMatchObject({ access: "private" });
  });
});
