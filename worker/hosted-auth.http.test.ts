import { execFileSync } from "node:child_process";
import { createSign, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type Unstable_DevWorker, unstable_dev } from "wrangler";

// Worker HTTP acceptance tests for hosted Clerk GitHub authentication
// (T02, T03 closed registration, T04, T06). Tokens are minted locally
// against a disposable RSA key. Clerk Backend API calls go to a local
// mock; these tests never contact Clerk or GitHub.

const ROOT = process.cwd();
const WRANGLER_BIN = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const WRANGLER_CONFIG = path.join(ROOT, "wrangler.toml");

const SESSION_SECRET = "hosted-auth-session-secret-0123456789abcdef";
const CLERK_SECRET = "sk_test_hosted_http_fixture_not_a_real_secret";
const CLERK_PUBLISHABLE = "pk_test_hosted_http_fixture";
const ISSUER = "https://clerk.hosted-http.test";
const OWNER_GITHUB_ID = "9001";

vi.setConfig({ testTimeout: 60_000 });

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const JWT_KEY = publicKey.export({ type: "spki", format: "pem" }).toString().replace(/\n/g, "\\n");

type ClerkAccount = {
  clerkUserId: string;
  githubId: string;
  githubLogin: string;
  verified: boolean;
  extraProviders?: Array<{ provider: string; githubId: string; verified: boolean }>;
};

const accounts = new Map<string, ClerkAccount>();

let tempRoot = "";
let persistDir = "";
let assetsDir = "";
let emptyEnvFile = "";
let clerkApi: http.Server | null = null;
let clerkApiUrl = "";
let worker: Unstable_DevWorker | null = null;
let host = "";
let origin = "";

const ids = {
  owner: "user-owner-hosted",
  alice: "user-alice-hosted",
  bob: "user-bob-hosted",
  disabled: "user-disabled-hosted",
  legacyAdmin: "user-legacy-admin-hosted",
};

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

function sql(command: string): void {
  runWrangler([
    "d1",
    "execute",
    "DB",
    "--config",
    WRANGLER_CONFIG,
    "--local",
    "--persist-to",
    persistDir,
    "--command",
    command,
  ]);
}

function sqlRows<T>(command: string): T[] {
  const output = runWrangler([
    "d1",
    "execute",
    "DB",
    "--config",
    WRANGLER_CONFIG,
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

function userCount(): number {
  return sqlRows<{ count: number }>("SELECT COUNT(*) AS count FROM users")[0]?.count ?? 0;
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
  const github = account.githubId
    ? {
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
      }
    : null;
  const extras = (account.extraProviders ?? []).map((extra, index) => ({
    id: `idn_extra_${index}`,
    object: "external_account",
    provider: extra.provider,
    identification_id: `idn_extra_${index}`,
    provider_user_id: extra.githubId,
    approved_scopes: "",
    email_address: "",
    first_name: "",
    last_name: "",
    image_url: "",
    username: null,
    phone_number: null,
    public_metadata: {},
    label: null,
    verification: {
      status: extra.verified ? "verified" : "unverified",
      strategy: extra.provider,
    },
  }));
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
    external_accounts: [...(github ? [github] : []), ...extras],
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
  // Worker tsconfig loads Cloudflare types, which shadow Node's crypto.Sign.
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${body}`);
  // @ts-expect-error Node Sign.sign accepts a KeyObject; Worker types hide that overload.
  const signature = signer.sign(privateKey).toString("base64url");
  return `${header}.${body}.${signature}`;
}

function sessionToken(clerkUserId: string, overrides: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  return signJwt({
    sub: clerkUserId,
    iss: ISSUER,
    azp: origin,
    iat: now,
    nbf: now - 5,
    exp: now + 60,
    sid: `sess_${clerkUserId}`,
    ...overrides,
  });
}

async function startWorker(
  vars: Record<string, string>,
  port?: number,
): Promise<Unstable_DevWorker> {
  const chosenPort = port ?? (await getFreePort());
  return await unstable_dev(path.join(ROOT, "worker", "index.ts"), {
    config: WRANGLER_CONFIG,
    envFiles: [emptyEnvFile],
    persistTo: persistDir,
    assets: assetsDir,
    port: chosenPort,
    local: true,
    vars,
    logLevel: "none",
    experimental: {
      disableExperimentalWarning: true,
      showInteractiveDevSession: false,
    },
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

    let payload: string | undefined;
    if (options.body !== undefined) {
      payload = typeof options.body === "string" ? options.body : JSON.stringify(options.body);
      if (!headers["content-type"]) headers["content-type"] = "application/json";
      headers["content-length"] = String(Buffer.byteLength(payload));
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

beforeAll(async () => {
  tempRoot = mkdtempSync(path.join(tmpdir(), "notable-hosted-auth-"));
  persistDir = path.join(tempRoot, "state");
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

  await startClerkApi();

  accounts.set("user_owner", {
    clerkUserId: "user_owner",
    githubId: OWNER_GITHUB_ID,
    githubLogin: "satryaputra",
    verified: true,
  });
  accounts.set("user_alice", {
    clerkUserId: "user_alice",
    githubId: "2001",
    githubLogin: "alice-notes",
    verified: true,
  });
  accounts.set("user_bob", {
    clerkUserId: "user_bob",
    githubId: "2002",
    githubLogin: "bob-notes",
    verified: true,
  });
  accounts.set("user_disabled", {
    clerkUserId: "user_disabled",
    githubId: "2003",
    githubLogin: "disabled-notes",
    verified: true,
  });
  accounts.set("user_unlinked", {
    clerkUserId: "user_unlinked",
    githubId: "3001",
    githubLogin: "new-github",
    verified: true,
  });
  accounts.set("user_unverified", {
    clerkUserId: "user_unverified",
    githubId: "2001",
    githubLogin: "alice-notes",
    verified: false,
  });
  accounts.set("user_google_only", {
    clerkUserId: "user_google_only",
    githubId: "",
    githubLogin: "google-only",
    verified: false,
    extraProviders: [{ provider: "oauth_google", githubId: "g-1", verified: true }],
  });

  seedUser(ids.owner, "owner@hosted-http.test", true);
  seedUser(ids.alice, "alice@hosted-http.test", false);
  seedUser(ids.bob, "bob@hosted-http.test", false);
  seedUser(ids.disabled, "disabled@hosted-http.test", false, true);
  seedUser(ids.legacyAdmin, "legacy-admin@hosted-http.test", true);
  seedIdentity(ids.owner, "user_owner", OWNER_GITHUB_ID, "satryaputra");
  seedIdentity(ids.alice, "user_alice", "2001", "alice-notes");
  seedIdentity(ids.bob, "user_bob", "2002", "bob-notes");
  seedIdentity(ids.disabled, "user_disabled", "2003", "disabled-notes");
  const reservedAt = Date.now();
  sql(
    `INSERT INTO hosted_reserved_names (name, user_id, created_at) VALUES ('satryaputra', '${ids.owner}', ${reservedAt})`,
  );
  sql(
    `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('alice-notes', '${ids.alice}', NULL, ${reservedAt})`,
  );
  sql(
    `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('bob-notes', '${ids.bob}', NULL, ${reservedAt})`,
  );
  sql(
    `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('disabled-notes', '${ids.disabled}', NULL, ${reservedAt})`,
  );

  await launchHostedWorker();
}, 180_000);

async function launchHostedWorker() {
  const port = await getFreePort();
  host = `localhost:${port}`;
  origin = `http://${host}`;
  worker = await startWorker(
    {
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
    port,
  );
}

afterAll(async () => {
  await worker?.stop();
  await new Promise<void>((resolve) => clerkApi?.close(() => resolve()) ?? resolve());
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

describe("hosted Clerk GitHub authentication (T02 T03 T04 T06)", () => {
  it("publishes the Clerk publishable key and keeps secrets off the client config", async () => {
    if (!worker) throw new Error("worker missing");
    const config = await request(worker, "/api/config", { host });
    expect(config.status).toBe(200);
    expect(config.json).toEqual({
      mode: "hosted",
      hostedDomain: host,
      registrationEnabled: false,
      clerkPublishableKey: CLERK_PUBLISHABLE,
    });
    expect(config.body).not.toContain(CLERK_SECRET);
    expect(config.body).not.toContain(SESSION_SECRET);
  });

  it("lets a linked member open their workspace and protected media", async () => {
    if (!worker) throw new Error("worker missing");
    const token = sessionToken("user_alice");
    const me = await request(worker, "/api/me", { host, token, headers: { origin } });
    expect(me.status).toBe(200);
    expect(me.json).toMatchObject({
      id: ids.alice,
      email: "alice@hosted-http.test",
      isAdmin: false,
    });

    const created = await request(worker, "/api/files", {
      method: "POST",
      host,
      token,
      headers: { origin },
      body: { name: "Alice note", kind: "notes" },
    });
    expect(created.status).toBe(200);
    const fileId = (created.json as { id: string }).id;

    const thumbPut = await request(worker, `/api/files/${fileId}/thumb`, {
      method: "PUT",
      host,
      token,
      headers: { origin, "content-type": "image/svg+xml" },
      body: "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
    });
    expect(thumbPut.status).toBe(200);

    const thumb = await request(worker, `/api/files/${fileId}/thumb`, {
      host,
      cookie: `__session=${token}`,
    });
    expect(thumb.status).toBe(200);
    expect(thumb.headers["content-type"]).toContain("image/svg+xml");
  });

  it("keeps two linked members in separate workspaces", async () => {
    if (!worker) throw new Error("worker missing");
    const alice = sessionToken("user_alice");
    const bob = sessionToken("user_bob");

    const created = await request(worker, "/api/files", {
      method: "POST",
      host,
      token: alice,
      headers: { origin },
      body: { name: "Alice private", kind: "notes" },
    });
    expect(created.status).toBe(200);
    const fileId = (created.json as { id: string }).id;

    const aliceFiles = await request(worker, "/api/files", { host, token: alice });
    const bobFiles = await request(worker, "/api/files", { host, token: bob });
    expect(aliceFiles.status).toBe(200);
    expect(bobFiles.status).toBe(200);
    const aliceIds = ((aliceFiles.json as { files: Array<{ id: string }> }).files ?? []).map(
      (file) => file.id,
    );
    const bobIds = ((bobFiles.json as { files: Array<{ id: string }> }).files ?? []).map(
      (file) => file.id,
    );
    expect(aliceIds).toContain(fileId);
    expect(bobIds).not.toContain(fileId);

    const stolen = await request(worker, `/api/files/${fileId}`, { host, token: bob });
    expect(stolen.status).toBe(404);

    const stolenThumb = await request(worker, `/api/files/${fileId}/thumb`, { host, token: bob });
    expect(stolenThumb.status).toBe(404);

    const bobMe = await request(worker, "/api/me", { host, token: bob });
    expect((bobMe.json as { id: string }).id).toBe(ids.bob);
    expect((bobMe.json as { isAdmin: boolean }).isAdmin).toBe(false);
  });

  it("keeps Owner privileges on the linked Owner and never remaps by GitHub handle", async () => {
    if (!worker) throw new Error("worker missing");
    const owner = accounts.get("user_owner");
    if (!owner) throw new Error("owner fixture missing");
    owner.githubLogin = "renamed-owner";
    accounts.set("user_owner", owner);

    const me = await request(worker, "/api/me", {
      host,
      token: sessionToken("user_owner"),
    });
    expect(me.status).toBe(200);
    expect(me.json).toMatchObject({ id: ids.owner, isAdmin: true });

    const identity = sqlRows<{ user_id: string; github_id: string }>(
      "SELECT user_id, github_id FROM hosted_identities WHERE clerk_user_id = 'user_owner'",
    )[0];
    expect(identity).toEqual({ user_id: ids.owner, github_id: OWNER_GITHUB_ID });
  });

  it("derives hosted admin status only from the verified configured Owner identity", async () => {
    if (!worker) throw new Error("worker missing");
    sql(`UPDATE users SET is_admin = 1 WHERE id = '${ids.alice}'`);
    sql(`UPDATE users SET is_admin = 0 WHERE id = '${ids.owner}'`);
    try {
      const member = await request(worker, "/api/me", {
        host,
        token: sessionToken("user_alice"),
      });
      expect(member.status).toBe(200);
      expect(member.json).toMatchObject({ id: ids.alice, isAdmin: false });
      const memberAdminList = await request(worker, "/api/admin/users", {
        host,
        token: sessionToken("user_alice"),
      });
      expect(memberAdminList.status).toBe(403);

      const owner = await request(worker, "/api/me", {
        host,
        token: sessionToken("user_owner"),
      });
      expect(owner.status).toBe(200);
      expect(owner.json).toMatchObject({ id: ids.owner, isAdmin: true });
      const ownerAdminList = await request(worker, "/api/admin/users", {
        host,
        token: sessionToken("user_owner"),
      });
      expect(ownerAdminList.status).toBe(200);
    } finally {
      sql(`UPDATE users SET is_admin = 0 WHERE id = '${ids.alice}'`);
      sql(`UPDATE users SET is_admin = 1 WHERE id = '${ids.owner}'`);
    }
  });

  it("rejects invalid, expired, wrong-issuer and wrong-origin sessions", async () => {
    if (!worker) throw new Error("worker missing");
    const expired = sessionToken("user_alice", { exp: Math.floor(Date.now() / 1000) - 30 });
    const wrongIssuer = sessionToken("user_alice", { iss: "https://evil.example" });
    const wrongAzp = sessionToken("user_alice", { azp: "http://localhost:9" });

    for (const token of ["not-a-jwt", expired, wrongIssuer, wrongAzp]) {
      const me = await request(worker, "/api/me", { host, token, headers: { origin } });
      expect(me.status).toBe(401);
    }

    const cookieSession = await request(worker, "/api/me", {
      host,
      cookie: "inkwell_session=legacy.1.sig",
    });
    expect(cookieSession.status).toBe(401);

    const malformedCookie = await request(worker, "/api/me", {
      host,
      cookie: "__session=%",
    });
    expect(malformedCookie.status).toBe(401);
  });

  it("records last_login_at once per new Clerk session and skips later requests", async () => {
    if (!worker) throw new Error("worker missing");
    const firstSid = "sess_bob_login_a";
    const secondSid = "sess_bob_login_b";

    sql(`UPDATE users SET last_login_at = NULL WHERE id = '${ids.bob}'`);
    const first = await request(worker, "/api/me", {
      host,
      token: sessionToken("user_bob", { sid: firstSid }),
    });
    expect(first.status).toBe(200);
    const afterFirst = sqlRows<{ last_login_at: number | null }>(
      `SELECT last_login_at FROM users WHERE id = '${ids.bob}'`,
    )[0]?.last_login_at;
    expect(afterFirst).toEqual(expect.any(Number));

    sql(`UPDATE users SET last_login_at = 4242 WHERE id = '${ids.bob}'`);
    const sameSession = await request(worker, "/api/me", {
      host,
      token: sessionToken("user_bob", { sid: firstSid }),
    });
    expect(sameSession.status).toBe(200);
    expect(
      sqlRows<{ last_login_at: number | null }>(
        `SELECT last_login_at FROM users WHERE id = '${ids.bob}'`,
      )[0]?.last_login_at,
    ).toBe(4242);

    const nextSession = await request(worker, "/api/me", {
      host,
      token: sessionToken("user_bob", { sid: secondSid }),
    });
    expect(nextSession.status).toBe(200);
    const afterNext = sqlRows<{ last_login_at: number | null }>(
      `SELECT last_login_at FROM users WHERE id = '${ids.bob}'`,
    )[0]?.last_login_at;
    expect(afterNext).toEqual(expect.any(Number));
    expect(afterNext).not.toBe(4242);

    // A new isolate has no in-memory record of either session.
    await worker.stop();
    await launchHostedWorker();
    const resumed = await request(worker, "/api/me", {
      host,
      token: sessionToken("user_bob", { sid: firstSid }),
    });
    expect(resumed.status).toBe(200);
    expect(
      sqlRows<{ last_login_at: number }>(
        `SELECT last_login_at FROM users WHERE id = '${ids.bob}'`,
      )[0]?.last_login_at,
    ).toBe(afterNext);
  });

  it("blocks extra hosted admin promotions and keeps the linked Owner signed in", async () => {
    if (!worker) throw new Error("worker missing");
    const ownerToken = sessionToken("user_owner");
    const promote = await request(worker, `/api/admin/users/${ids.alice}`, {
      method: "PATCH",
      host,
      token: ownerToken,
      headers: { origin },
      body: { isAdmin: true },
    });
    expect(promote.status).toBe(403);
    expect(
      sqlRows<{ is_admin: number }>(`SELECT is_admin FROM users WHERE id = '${ids.alice}'`)[0]
        ?.is_admin,
    ).toBe(0);

    const ownerMe = await request(worker, "/api/me", { host, token: ownerToken });
    expect(ownerMe.status).toBe(200);
    expect(ownerMe.json).toMatchObject({ id: ids.owner, isAdmin: true });
  });

  it("limits hosted administration to the Owner and reports account usage", async () => {
    if (!worker) throw new Error("worker missing");
    const ts = Date.now();
    sql(
      `INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, source, created_at, updated_at)
       VALUES ('pub-orphan-admin-test', '${ids.alice}', 'file', 'missing-admin-test-file', 'orphan-admin-test', 'direct', ${ts}, ${ts}),
              ('pub-stale-inherited-admin-test', '${ids.alice}', 'file', 'missing-inherited-admin-test-file', 'stale-inherited-admin-test', 'inherited', ${ts}, ${ts})`,
    );
    const baselineList = await request(worker, "/api/admin/users", {
      host,
      token: sessionToken("user_owner"),
    });
    expect(baselineList.status).toBe(200);
    const baselineUsers = (baselineList.json as { users: Array<Record<string, unknown>> }).users;
    const baselineAlice = baselineUsers.find((user) => user.id === ids.alice);
    if (!baselineAlice) throw new Error("Alice missing from hosted admin inventory");
    expect(baselineAlice.publicationCount).toBe(0);
    expect(baselineUsers.find((user) => user.id === ids.owner)?.isAdmin).toBe(true);

    const created = await request(worker, "/api/files", {
      method: "POST",
      host,
      token: sessionToken("user_alice"),
      headers: { origin },
      body: { name: "Published admin inventory note", kind: "notes" },
    });
    expect(created.status).toBe(200);
    const fileId = (created.json as { id: string }).id;
    const saved = await request(worker, `/api/files/${fileId}`, {
      method: "PUT",
      host,
      token: sessionToken("user_alice"),
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({
        kind: "notes",
        format: "markdown-v1",
        source: "# Published admin inventory note\n\nVisible to readers.",
      }),
    });
    expect(saved.status).toBe(200);
    const published = await request(worker, `/api/files/${fileId}/publication`, {
      method: "PUT",
      host,
      token: sessionToken("user_alice"),
      headers: { origin },
      body: {},
    });
    expect(published.status).toBe(200);

    const memberList = await request(worker, "/api/admin/users", {
      host,
      token: sessionToken("user_alice"),
    });
    expect(memberList.status).toBe(403);
    const memberSuspend = await request(worker, `/api/admin/users/${ids.bob}`, {
      method: "PATCH",
      host,
      token: sessionToken("user_alice"),
      headers: { origin },
      body: { disabled: true },
    });
    expect(memberSuspend.status).toBe(403);
    const memberPromote = await request(worker, `/api/admin/users/${ids.alice}`, {
      method: "PATCH",
      host,
      token: sessionToken("user_alice"),
      headers: { origin },
      body: { isAdmin: true },
    });
    expect(memberPromote.status).toBe(403);
    const ownerRoleChange = await request(worker, `/api/admin/users/${ids.alice}`, {
      method: "PATCH",
      host,
      token: sessionToken("user_owner"),
      headers: { origin },
      body: { isAdmin: false },
    });
    expect(ownerRoleChange.status).toBe(403);
    expect(
      sqlRows<{ is_admin: number }>(`SELECT is_admin FROM users WHERE id = '${ids.alice}'`)[0]
        ?.is_admin,
    ).toBe(0);

    const legacyPatch = await request(worker, `/api/admin/users/${ids.legacyAdmin}`, {
      method: "PATCH",
      host,
      token: sessionToken("user_owner"),
      headers: { origin },
      body: { firstName: "Changed legacy admin", disabled: true },
    });
    expect(legacyPatch.status).toBe(404);
    expect(
      sqlRows<{ first_name: string; disabled: number }>(
        `SELECT first_name, disabled FROM users WHERE id = '${ids.legacyAdmin}'`,
      )[0],
    ).toEqual({ first_name: "Hosted", disabled: 0 });

    const ownerDelete = await request(worker, `/api/admin/users/${ids.alice}`, {
      method: "DELETE",
      host,
      token: sessionToken("user_owner"),
      headers: { origin },
    });
    expect(ownerDelete.status).toBe(403);

    const ownerList = await request(worker, "/api/admin/users", {
      host,
      token: sessionToken("user_owner"),
    });
    expect(ownerList.status).toBe(200);
    const listed = (ownerList.json as { users: Array<Record<string, unknown>> }).users;
    expect(listed.find((user) => user.id === ids.alice)).toMatchObject({
      githubLogin: "alice-notes",
      username: "alice-notes",
      avatarUrl: "https://avatars.githubusercontent.com/u/2001",
      fileCount: expect.any(Number),
      publicationCount: Number(baselineAlice.publicationCount) + 1,
      storageBytes: expect.any(Number),
      lastLoginAt: expect.any(Number),
    });
    const aliceAfter = listed.find((user) => user.id === ids.alice);
    expect(aliceAfter?.fileCount).toBe(Number(baselineAlice.fileCount) + 1);
    expect(aliceAfter?.publicationCount).toBe(Number(baselineAlice.publicationCount) + 1);
    expect(Number(aliceAfter?.storageBytes)).toBeGreaterThan(Number(baselineAlice.storageBytes));
    expect(listed.find((user) => user.id === ids.bob)).toMatchObject({
      fileCount: 0,
      publicationCount: 0,
      storageBytes: 0,
    });

    const selfSuspend = await request(worker, `/api/admin/users/${ids.owner}`, {
      method: "PATCH",
      host,
      token: sessionToken("user_owner"),
      headers: { origin },
      body: { disabled: true },
    });
    expect(selfSuspend.status).toBe(400);

    const suspend = await request(worker, `/api/admin/users/${ids.alice}`, {
      method: "PATCH",
      host,
      token: sessionToken("user_owner"),
      headers: { origin },
      body: { disabled: true },
    });
    expect(suspend.status).toBe(200);
    const existingSession = await request(worker, "/api/me", {
      host,
      token: sessionToken("user_alice"),
    });
    expect(existingSession.status).toBe(401);

    const restore = await request(worker, `/api/admin/users/${ids.alice}`, {
      method: "PATCH",
      host,
      token: sessionToken("user_owner"),
      headers: { origin },
      body: { disabled: false },
    });
    expect(restore.status).toBe(200);
    expect(
      (await request(worker, "/api/me", { host, token: sessionToken("user_alice") })).status,
    ).toBe(200);
  });

  it("revalidates a warmed workspace thumbnail URL across suspension", async () => {
    if (!worker) throw new Error("worker missing");
    const created = await request(worker, "/api/files", {
      method: "POST",
      host,
      token: sessionToken("user_alice"),
      headers: { origin },
      body: { name: "Suspend thumb", kind: "notes" },
    });
    expect(created.status).toBe(200);
    const fileId = (created.json as { id: string }).id;
    const thumbBody = "<svg xmlns='http://www.w3.org/2000/svg'></svg>";
    const putThumb = await request(worker, `/api/files/${fileId}/thumb`, {
      method: "PUT",
      host,
      token: sessionToken("user_alice"),
      headers: { origin, "content-type": "image/svg+xml" },
      body: thumbBody,
    });
    expect(putThumb.status).toBe(200);
    const thumbUrl = `/api/files/${fileId}/thumb?v=${putThumb.headers.etag ?? "1"}`;
    const warm = await request(worker, thumbUrl, {
      host,
      token: sessionToken("user_alice"),
      headers: { origin },
    });
    expect(warm.status).toBe(200);
    expect(warm.body).toBe(thumbBody);
    expect(String(warm.headers["cache-control"] ?? "")).toContain("no-store");

    const inventoryBefore = await request(worker, "/api/admin/users", {
      host,
      token: sessionToken("user_owner"),
    });
    const beforeBytes = Number(
      (inventoryBefore.json as { users: Array<{ id: string; storageBytes: number }> }).users.find(
        (user) => user.id === ids.alice,
      )?.storageBytes,
    );

    const suspend = await request(worker, `/api/admin/users/${ids.alice}`, {
      method: "PATCH",
      host,
      token: sessionToken("user_owner"),
      headers: { origin },
      body: { disabled: true },
    });
    expect(suspend.status).toBe(200);
    // Same URL, same browser/session token: warmed cache must not bypass the
    // suspension check.
    const denied = await request(worker, thumbUrl, {
      host,
      token: sessionToken("user_alice"),
      headers: { origin },
    });
    expect(denied.status).toBe(401);

    const inventorySuspended = await request(worker, "/api/admin/users", {
      host,
      token: sessionToken("user_owner"),
    });
    expect(
      (
        inventorySuspended.json as { users: Array<{ id: string; storageBytes: number }> }
      ).users.find((user) => user.id === ids.alice)?.storageBytes,
    ).toBe(beforeBytes);

    const restore = await request(worker, `/api/admin/users/${ids.alice}`, {
      method: "PATCH",
      host,
      token: sessionToken("user_owner"),
      headers: { origin },
      body: { disabled: false },
    });
    expect(restore.status).toBe(200);
    const allowed = await request(worker, thumbUrl, {
      host,
      token: sessionToken("user_alice"),
      headers: { origin },
    });
    expect(allowed.status).toBe(200);
    expect(allowed.body).toBe(thumbBody);
  });

  // Proposed #25 HTTP contract: confirmed self-delete/recovery use
  // POST /api/me/deletion and POST /api/me/deletion/recover; Owner-managed
  // deletion uses POST /api/admin/users/:id/deletion. The immediate admin
  // DELETE endpoint remains forbidden as asserted above.
  it("requests and recovers deletion only for the verified member while preserving suspension", async () => {
    if (!worker) throw new Error("worker missing");
    const aliceToken = sessionToken("user_alice");
    const bobToken = sessionToken("user_bob");
    const ownerToken = sessionToken("user_owner");

    const created = await request(worker, "/api/files", {
      method: "POST",
      host,
      token: aliceToken,
      headers: { origin },
      body: { name: "Account deletion note", kind: "notes" },
    });
    expect(created.status).toBe(200);
    const fileId = (created.json as { id: string }).id;
    const saved = await request(worker, `/api/files/${fileId}`, {
      method: "PUT",
      host,
      token: aliceToken,
      headers: { origin },
      body: {
        kind: "notes",
        format: "markdown-v1",
        source: "# Account deletion note\n\nThis should disappear while deletion is pending.",
      },
    });
    expect(saved.status).toBe(200);
    const published = await request(worker, `/api/files/${fileId}/publication`, {
      method: "PUT",
      host,
      token: aliceToken,
      headers: { origin },
      body: {},
    });
    expect(published.status).toBe(200);
    expect((await request(worker, "/alice-notes/account-deletion-note", { host })).status).toBe(
      200,
    );

    const unconfirmed = await request(worker, "/api/me/deletion", {
      method: "POST",
      host,
      token: aliceToken,
      headers: { origin },
    });
    expect(unconfirmed.status).toBe(400);

    const deletion = await request(worker, "/api/me/deletion", {
      method: "POST",
      host,
      token: aliceToken,
      headers: { origin },
      body: { confirm: true },
    });
    expect(deletion.status).toBe(202);
    expect((await request(worker, "/api/me", { host, token: aliceToken })).status).toBe(401);
    expect((await request(worker, "/alice-notes/account-deletion-note", { host })).status).toBe(
      404,
    );

    const bobRecovery = await request(worker, "/api/me/deletion/recover", {
      method: "POST",
      host,
      token: bobToken,
      headers: { origin },
    });
    expect(bobRecovery.status).toBe(409);
    expect((await request(worker, "/api/me", { host, token: aliceToken })).status).toBe(401);

    const suspended = await request(worker, `/api/admin/users/${ids.alice}`, {
      method: "PATCH",
      host,
      token: ownerToken,
      headers: { origin },
      body: { disabled: true },
    });
    expect(suspended.status).toBe(200);
    const recovered = await request(worker, "/api/me/deletion/recover", {
      method: "POST",
      host,
      token: aliceToken,
      headers: { origin },
    });
    expect(recovered.status).toBe(200);
    expect((await request(worker, "/api/me", { host, token: aliceToken })).status).toBe(401);

    const restored = await request(worker, `/api/admin/users/${ids.alice}`, {
      method: "PATCH",
      host,
      token: ownerToken,
      headers: { origin },
      body: { disabled: false },
    });
    expect(restored.status).toBe(200);
    expect((await request(worker, "/api/me", { host, token: aliceToken })).status).toBe(200);
    expect((await request(worker, "/alice-notes/account-deletion-note", { host })).status).toBe(
      200,
    );
  });

  it("allows confirmed Owner-managed deletion but protects the Owner and forbids member management", async () => {
    if (!worker) throw new Error("worker missing");
    const ownerToken = sessionToken("user_owner");
    const bobToken = sessionToken("user_bob");

    const memberManaged = await request(worker, `/api/admin/users/${ids.bob}/deletion`, {
      method: "POST",
      host,
      token: bobToken,
      headers: { origin },
      body: { confirm: true },
    });
    expect(memberManaged.status).toBe(403);
    expect((await request(worker, "/api/me", { host, token: bobToken })).status).toBe(200);

    const ownerDeletion = await request(worker, `/api/admin/users/${ids.alice}/deletion`, {
      method: "POST",
      host,
      token: ownerToken,
      headers: { origin },
      body: { confirm: true },
    });
    expect(ownerDeletion.status).toBe(202);
    expect(
      (await request(worker, "/api/me", { host, token: sessionToken("user_alice") })).status,
    ).toBe(401);

    const protectedOwner = await request(worker, `/api/admin/users/${ids.owner}/deletion`, {
      method: "POST",
      host,
      token: ownerToken,
      headers: { origin },
      body: { confirm: true },
    });
    expect(protectedOwner.status).toBe(400);
    expect((await request(worker, "/api/me", { host, token: ownerToken })).status).toBe(200);
  });

  it("rejects unlinked GitHub identities while registration is closed", async () => {
    if (!worker) throw new Error("worker missing");
    const before = userCount();
    const me = await request(worker, "/api/me", {
      host,
      token: sessionToken("user_unlinked"),
    });
    expect(me.status).toBe(403);
    expect(userCount()).toBe(before);
  });

  it("rejects unverified or non-GitHub provider identities", async () => {
    if (!worker) throw new Error("worker missing");
    const unverified = await request(worker, "/api/me", {
      host,
      token: sessionToken("user_unverified"),
    });
    expect(unverified.status).toBe(401);

    const google = await request(worker, "/api/me", {
      host,
      token: sessionToken("user_google_only"),
    });
    expect(google.status).toBe(401);
  });

  it("rejects a disabled linked account", async () => {
    if (!worker) throw new Error("worker missing");
    const me = await request(worker, "/api/me", {
      host,
      token: sessionToken("user_disabled"),
    });
    expect(me.status).toBe(401);
  });

  it("still rejects password, invite and password-change routes in hosted mode", async () => {
    if (!worker) throw new Error("worker missing");
    const login = await request(worker, "/api/auth/login", {
      method: "POST",
      host,
      headers: { origin },
      body: { email: "alice@hosted-http.test", password: "whatever-password" },
    });
    expect(login.status).toBe(403);

    const password = await request(worker, "/api/me/password", {
      method: "POST",
      host,
      token: sessionToken("user_alice"),
      body: { currentPassword: "a", newPassword: "bbbbbbbb" },
    });
    expect(password.status).toBe(403);
  });

  it("fails closed when Clerk hosted credentials are missing", async () => {
    const port = await getFreePort();
    const missingHost = `localhost:${port}`;
    const missingOrigin = `http://${missingHost}`;
    const missing = await unstable_dev(path.join(ROOT, "worker", "index.ts"), {
      config: WRANGLER_CONFIG,
      envFiles: [emptyEnvFile],
      persistTo: persistDir,
      assets: assetsDir,
      port,
      local: true,
      vars: {
        DEPLOYMENT_MODE: "hosted",
        HOSTED_DOMAIN: missingOrigin,
        REGISTRATION_ENABLED: "false",
        SESSION_SECRET,
      },
      logLevel: "none",
      experimental: {
        disableExperimentalWarning: true,
        showInteractiveDevSession: false,
      },
    });
    try {
      const me = await request(missing, "/api/me", {
        host: missingHost,
        token: sessionToken("user_alice"),
      });
      expect(me.status).toBe(401);
    } finally {
      await missing.stop();
    }
  });
});
