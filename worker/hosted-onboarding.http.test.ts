import { execFileSync } from "node:child_process";
import { createSign, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type Unstable_DevWorker, unstable_dev } from "wrangler";

// Worker HTTP acceptance tests for hosted username onboarding
// (T03 open registration, T04 interrupted, T05 names, T06 incomplete workspace).
// Tokens are minted locally. Clerk Backend API calls go to a local mock.

const ROOT = process.cwd();
const WRANGLER_BIN = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const WRANGLER_CONFIG = path.join(ROOT, "wrangler.toml");

const SESSION_SECRET = "hosted-onboard-session-secret-0123456789abcdef";
const CLERK_SECRET = "sk_test_hosted_onboard_fixture_not_a_real_secret";
const CLERK_PUBLISHABLE = "pk_test_hosted_onboard_fixture";
const ISSUER = "https://clerk.hosted-onboard.test";
const OWNER_GITHUB_ID = "9001";

vi.setConfig({ testTimeout: 60_000 });

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const JWT_KEY = publicKey.export({ type: "spki", format: "pem" }).toString().replace(/\n/g, "\\n");

type ClerkAccount = {
  clerkUserId: string;
  githubId: string;
  githubLogin: string;
  imageUrl: string;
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
  owner: "user-owner-onboard",
  alice: "user-alice-onboard",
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
    image_url: account.imageUrl,
    has_image: Boolean(account.imageUrl),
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
        image_url: account.imageUrl,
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

interface RequestOptions {
  method?: string;
  host?: string;
  headers?: Record<string, string>;
  body?: unknown;
  token?: string;
}

interface HttpResult {
  status: number;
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
          resolve({ status: res.statusCode ?? 0, body, json });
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

beforeAll(async () => {
  tempRoot = mkdtempSync(path.join(tmpdir(), "notable-hosted-onboard-"));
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
    imageUrl: "https://avatars.githubusercontent.test/u/9001",
  });
  accounts.set("user_alice", {
    clerkUserId: "user_alice",
    githubId: "2001",
    githubLogin: "alice-notes",
    imageUrl: "https://avatars.githubusercontent.test/u/2001",
  });
  accounts.set("user_new", {
    clerkUserId: "user_new",
    githubId: "4001",
    githubLogin: "New-Member",
    imageUrl: "https://avatars.githubusercontent.test/u/4001",
  });
  accounts.set("user_rival_a", {
    clerkUserId: "user_rival_a",
    githubId: "4002",
    githubLogin: "rival-a",
    imageUrl: "https://avatars.githubusercontent.test/u/4002",
  });
  accounts.set("user_rival_b", {
    clerkUserId: "user_rival_b",
    githubId: "4003",
    githubLogin: "rival-b",
    imageUrl: "https://avatars.githubusercontent.test/u/4003",
  });
  accounts.set("user_interrupt", {
    clerkUserId: "user_interrupt",
    githubId: "4004",
    githubLogin: "interrupt-me",
    imageUrl: "https://avatars.githubusercontent.test/u/4004",
  });
  accounts.set("user_rename", {
    clerkUserId: "user_rename",
    githubId: "4005",
    githubLogin: "rename-me",
    imageUrl: "https://avatars.githubusercontent.test/u/4005",
  });
  accounts.set("user_owner_unlinked", {
    clerkUserId: "user_owner_unlinked",
    githubId: OWNER_GITHUB_ID,
    githubLogin: "satryaputra",
    imageUrl: "https://avatars.githubusercontent.test/u/9001",
  });
  accounts.set("user_claim_type", {
    clerkUserId: "user_claim_type",
    githubId: "4006",
    githubLogin: "claim-type",
    imageUrl: "https://avatars.githubusercontent.test/u/4006",
  });
  accounts.set("user_kelvin", {
    clerkUserId: "user_kelvin",
    githubId: "4007",
    githubLogin: "kelvin-user",
    imageUrl: "https://avatars.githubusercontent.test/u/4007",
  });
  accounts.set("user_burst", {
    clerkUserId: "user_burst",
    githubId: "4008",
    githubLogin: "burst-user",
    imageUrl: "https://avatars.githubusercontent.test/u/4008",
  });
  for (let i = 0; i < 6; i += 1) {
    accounts.set(`user_reg_${i}`, {
      clerkUserId: `user_reg_${i}`,
      githubId: `${4100 + i}`,
      githubLogin: `reg-user-${i}`,
      imageUrl: `https://avatars.githubusercontent.test/u/${4100 + i}`,
    });
  }

  seedUser(ids.owner, "owner@hosted-onboard.test", true);
  seedUser(ids.alice, "alice@hosted-onboard.test", false);
  seedIdentity(ids.owner, "user_owner", OWNER_GITHUB_ID, "satryaputra");
  seedIdentity(ids.alice, "user_alice", "2001", "alice-notes");
  sql(
    `INSERT INTO hosted_reserved_names (name, user_id, created_at) VALUES ('satryaputra', '${ids.owner}', ${Date.now()})`,
  );
  sql(
    `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('alice-notes', '${ids.alice}', NULL, ${Date.now()})`,
  );
  sql(
    `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('retired-name', NULL, ${Date.now()}, ${Date.now()})`,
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
      REGISTRATION_ENABLED: "true",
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
}, 180_000);

afterAll(async () => {
  await worker?.stop();
  await new Promise<void>((resolve) => clerkApi?.close(() => resolve()) ?? resolve());
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

describe("hosted username onboarding (T03 T04 T05 T06)", () => {
  it("creates only a regular incomplete account when registration is open", async () => {
    if (!worker) throw new Error("worker missing");
    const before = userCount();
    const me = await request(worker, "/api/me", {
      host,
      token: sessionToken("user_new"),
      headers: { origin },
    });
    expect(me.status).toBe(200);
    expect(me.json).toMatchObject({
      isAdmin: false,
      onboardingComplete: false,
      username: null,
      suggestedUsername: "new-member",
      avatarUrl: "https://avatars.githubusercontent.test/u/4001",
    });
    expect(userCount()).toBe(before + 1);
    const created = sqlRows<{ is_admin: number; id: string }>(
      "SELECT id, is_admin FROM users WHERE is_admin = 0 ORDER BY created_at DESC",
    );
    expect(created[0]?.is_admin).toBe(0);
    expect((me.json as { id: string }).id).toBe(created[0]?.id);
  });

  it("lets an existing member sign in while registration is open", async () => {
    if (!worker) throw new Error("worker missing");
    const me = await request(worker, "/api/me", {
      host,
      token: sessionToken("user_alice"),
      headers: { origin },
    });
    expect(me.status).toBe(200);
    expect(me.json).toMatchObject({
      id: ids.alice,
      isAdmin: false,
      onboardingComplete: true,
      username: "alice-notes",
    });
  });

  it("does not create a workspace for the unlinked Owner GitHub identity", async () => {
    if (!worker) throw new Error("worker missing");
    const before = userCount();
    const me = await request(worker, "/api/me", {
      host,
      token: sessionToken("user_owner_unlinked"),
      headers: { origin },
    });
    expect(me.status).toBe(403);
    expect(userCount()).toBe(before);
  });

  it("rejects private workspace requests before username completion", async () => {
    if (!worker) throw new Error("worker missing");
    const files = await request(worker, "/api/files", {
      host,
      token: sessionToken("user_new"),
      headers: { origin },
    });
    expect(files.status).toBe(403);
    const created = await request(worker, "/api/files", {
      method: "POST",
      host,
      token: sessionToken("user_new"),
      headers: { origin },
      body: { name: "Should not exist", kind: "notes" },
    });
    expect(created.status).toBe(403);
  });

  it("reports live availability, reserved names and retired names", async () => {
    if (!worker) throw new Error("worker missing");
    const token = sessionToken("user_new");
    const free = await request(worker, "/api/usernames/availability?username=Fresh-Name", {
      host,
      token,
      headers: { origin },
    });
    expect(free.status).toBe(200);
    expect(free.json).toMatchObject({ username: "fresh-name", available: true });

    const reserved = await request(worker, "/api/usernames/availability?username=admin", {
      host,
      token,
      headers: { origin },
    });
    expect(reserved.json).toMatchObject({ available: false, reason: "reserved" });

    const taken = await request(worker, "/api/usernames/availability?username=alice-notes", {
      host,
      token,
      headers: { origin },
    });
    expect(taken.json).toMatchObject({ available: false, reason: "taken" });

    const retired = await request(worker, "/api/usernames/availability?username=retired-name", {
      host,
      token,
      headers: { origin },
    });
    expect(retired.json).toMatchObject({ available: false, reason: "retired" });

    const tooLong = await request(
      worker,
      `/api/usernames/availability?username=${"a".repeat(40)}`,
      { host, token, headers: { origin } },
    );
    expect(tooLong.json).toMatchObject({ available: false, reason: "invalid" });

    const kelvin = await request(
      worker,
      `/api/usernames/availability?username=${encodeURIComponent("\u212A")}`,
      { host, token, headers: { origin } },
    );
    expect(kelvin.json).toMatchObject({ available: false, reason: "invalid" });
  });

  it("rejects non-string claim inputs as 400 and keeps the account incomplete", async () => {
    if (!worker) throw new Error("worker missing");
    const token = sessionToken("user_claim_type");
    await request(worker, "/api/me", {
      host,
      token,
      headers: { origin, "cf-connecting-ip": "203.0.113.30" },
    });
    for (const username of [12, null, ["taken-name"], { name: "taken-name" }, true]) {
      const claim = await request(worker, "/api/usernames/claim", {
        method: "POST",
        host,
        token,
        headers: { origin, "cf-connecting-ip": "203.0.113.30" },
        body: { username },
      });
      expect(claim.status).toBe(400);
    }
    const me = await request(worker, "/api/me", { host, token, headers: { origin } });
    expect(me.json).toMatchObject({ onboardingComplete: false, username: null });
  });

  it("rejects a Kelvin-sign claim instead of folding it to k", async () => {
    if (!worker) throw new Error("worker missing");
    const token = sessionToken("user_kelvin");
    await request(worker, "/api/me", {
      host,
      token,
      headers: { origin, "cf-connecting-ip": "203.0.113.31" },
    });
    const claim = await request(worker, "/api/usernames/claim", {
      method: "POST",
      host,
      token,
      headers: { origin, "cf-connecting-ip": "203.0.113.31" },
      body: { username: "\u212A" },
    });
    expect(claim.status).toBe(400);
    const me = await request(worker, "/api/me", { host, token, headers: { origin } });
    expect(me.json).toMatchObject({ onboardingComplete: false, username: null });
    const takenK = sqlRows<{ name: string }>("SELECT name FROM hosted_usernames WHERE name = 'k'");
    expect(takenK).toHaveLength(0);
  });

  it("claims a permanent username and then opens the workspace", async () => {
    if (!worker) throw new Error("worker missing");
    const token = sessionToken("user_new");
    const claim = await request(worker, "/api/usernames/claim", {
      method: "POST",
      host,
      token,
      headers: { origin },
      body: { username: "New-Member" },
    });
    expect(claim.status).toBe(200);
    expect(claim.json).toMatchObject({ username: "new-member" });

    const me = await request(worker, "/api/me", { host, token, headers: { origin } });
    expect(me.json).toMatchObject({
      onboardingComplete: true,
      username: "new-member",
    });

    const files = await request(worker, "/api/files", { host, token, headers: { origin } });
    expect(files.status).toBe(200);
  });

  it("keeps the typed name available after a uniqueness conflict", async () => {
    if (!worker) throw new Error("worker missing");
    const interrupt = await request(worker, "/api/me", {
      host,
      token: sessionToken("user_interrupt"),
      headers: { origin },
    });
    expect(interrupt.status).toBe(200);
    const claim = await request(worker, "/api/usernames/claim", {
      method: "POST",
      host,
      token: sessionToken("user_interrupt"),
      headers: { origin },
      body: { username: "alice-notes" },
    });
    expect(claim.status).toBe(409);
    const again = await request(worker, "/api/me", {
      host,
      token: sessionToken("user_interrupt"),
      headers: { origin },
    });
    expect(again.json).toMatchObject({ onboardingComplete: false, username: null });
  });

  it("resumes the same incomplete account after an interrupted login", async () => {
    if (!worker) throw new Error("worker missing");
    const first = await request(worker, "/api/me", {
      host,
      token: sessionToken("user_interrupt"),
      headers: { origin },
    });
    const second = await request(worker, "/api/me", {
      host,
      token: sessionToken("user_interrupt", { sid: "sess_interrupt_again" }),
      headers: { origin },
    });
    expect(first.json).toMatchObject({ onboardingComplete: false });
    expect((second.json as { id: string }).id).toBe((first.json as { id: string }).id);
    expect(second.json).toMatchObject({ onboardingComplete: false });
  });

  it("keeps a completed claim after a GitHub rename", async () => {
    if (!worker) throw new Error("worker missing");
    const token = sessionToken("user_rename");
    await request(worker, "/api/me", { host, token, headers: { origin } });
    const claim = await request(worker, "/api/usernames/claim", {
      method: "POST",
      host,
      token,
      headers: { origin },
      body: { username: "kept-address" },
    });
    expect(claim.status).toBe(200);
    const account = accounts.get("user_rename");
    if (!account) throw new Error("rename fixture missing");
    account.githubLogin = "totally-new-login";
    accounts.set("user_rename", account);

    const me = await request(worker, "/api/me", { host, token, headers: { origin } });
    expect(me.json).toMatchObject({
      onboardingComplete: true,
      username: "kept-address",
      githubLogin: "totally-new-login",
    });
  });

  it("lets only one simultaneous claimant keep the same username", async () => {
    if (!worker) throw new Error("worker missing");
    await request(worker, "/api/me", {
      host,
      token: sessionToken("user_rival_a"),
      headers: { origin },
    });
    await request(worker, "/api/me", {
      host,
      token: sessionToken("user_rival_b"),
      headers: { origin },
    });
    const [first, second] = await Promise.all([
      request(worker, "/api/usernames/claim", {
        method: "POST",
        host,
        token: sessionToken("user_rival_a"),
        headers: { origin },
        body: { username: "shared-claim" },
      }),
      request(worker, "/api/usernames/claim", {
        method: "POST",
        host,
        token: sessionToken("user_rival_b"),
        headers: { origin },
        body: { username: "shared-claim" },
      }),
    ]);
    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual([200, 409]);
    const winners = sqlRows<{ user_id: string }>(
      "SELECT user_id FROM hosted_usernames WHERE name = 'shared-claim'",
    );
    expect(winners).toHaveLength(1);
  });

  it("throttles registration and username checks", async () => {
    if (!worker) throw new Error("worker missing");
    const ip = { origin, "cf-connecting-ip": "203.0.113.20" };
    let lastReg = 0;
    for (let i = 0; i < 6; i += 1) {
      const me = await request(worker, "/api/me", {
        host,
        token: sessionToken(`user_reg_${i}`),
        headers: ip,
      });
      lastReg = me.status;
    }
    expect(lastReg).toBe(429);

    const token = sessionToken("user_new");
    let lastCheck = 0;
    for (let i = 0; i < 31; i += 1) {
      const check = await request(worker, `/api/usernames/availability?username=n${i}`, {
        host,
        token,
        headers: { origin, "cf-connecting-ip": "203.0.113.21" },
      });
      lastCheck = check.status;
    }
    expect(lastCheck).toBe(429);
  });

  it("lets only the configured number of concurrent name checks consume an empty bucket", async () => {
    if (!worker) throw new Error("worker missing");
    const started = worker;
    const token = sessionToken("user_burst");
    await request(started, "/api/me", {
      host,
      token,
      headers: { origin, "cf-connecting-ip": "203.0.113.40" },
    });
    const headers = { origin, "cf-connecting-ip": "203.0.113.40" };
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        request(started, `/api/usernames/availability?username=burst${i}`, {
          host,
          token,
          headers,
        }),
      ),
    );
    expect(results.filter((result) => result.status === 200)).toHaveLength(30);
    expect(results.filter((result) => result.status === 429)).toHaveLength(10);
  });

  it("lets only one concurrent name check consume a nearly exhausted bucket", async () => {
    if (!worker) throw new Error("worker missing");
    const started = worker;
    const token = sessionToken("user_burst");
    const headers = { origin, "cf-connecting-ip": "203.0.113.41" };
    for (let i = 0; i < 29; i += 1) {
      const check = await request(started, `/api/usernames/availability?username=near${i}`, {
        host,
        token,
        headers,
      });
      expect(check.status).toBe(200);
    }
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        request(started, `/api/usernames/availability?username=rest${i}`, {
          host,
          token,
          headers,
        }),
      ),
    );
    expect(results.filter((result) => result.status === 200)).toHaveLength(1);
    expect(results.filter((result) => result.status === 429)).toHaveLength(11);
  });
});
