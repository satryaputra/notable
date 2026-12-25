import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type Unstable_DevWorker, unstable_dev } from "wrangler";

// Worker HTTP acceptance tests for hosted public profiles and the Owner
// landing page (T05 identity, T13 SSR, T14 cache isolation).

const ROOT = process.cwd();
const WRANGLER_BIN = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const WRANGLER_CONFIG = path.join(ROOT, "wrangler.toml");

const SESSION_SECRET = "hosted-profile-session-secret-0123456789abcdef";
const CLERK_SECRET = "sk_test_hosted_profile_fixture_not_a_real_secret";
const CLERK_PUBLISHABLE = "pk_test_hosted_profile_fixture";
const ISSUER = "https://clerk.hosted-profile.test";
const OWNER_GITHUB_ID = "9001";
const UNAVAILABLE = "This page is unavailable";

vi.setConfig({ testTimeout: 120_000 });

let tempRoot = "";
let persistDir = "";
let assetsDir = "";
let emptyEnvFile = "";
let worker: Unstable_DevWorker | null = null;
let selfHostedWorker: Unstable_DevWorker | null = null;
let host = "";
let origin = "";
let selfHost = "";

const ids = {
  owner: "user-owner-profile",
  alice: "user-alice-profile",
  hidden: "user-hidden-profile",
  empty: "user-empty-profile",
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

interface HttpResult {
  status: number;
  body: string;
  headers: http.IncomingHttpHeaders;
}

function request(
  target: Unstable_DevWorker,
  pathname: string,
  options: { host?: string; headers?: Record<string, string> } = {},
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (options.host) headers.host = options.host;
    const req = http.request(
      {
        host: "127.0.0.1",
        port: target.port,
        path: pathname,
        method: "GET",
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            headers: res.headers,
          });
        });
      },
    );
    req.on("error", reject);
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
  tempRoot = mkdtempSync(path.join(tmpdir(), "notable-hosted-profile-"));
  persistDir = path.join(tempRoot, "state");
  assetsDir = path.join(tempRoot, "assets");
  emptyEnvFile = path.join(tempRoot, "empty.env");
  mkdirSync(assetsDir, { recursive: true });
  writeFileSync(
    path.join(assetsDir, "index.html"),
    '<!doctype html><html><head><title>Notable</title><script type="module" src="/src/main.tsx"></script></head><body><div id="root"></div></body></html>',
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

  const claimedAt = Date.now();
  seedUser(ids.owner, "owner@hosted-profile.test", true);
  seedUser(ids.alice, "alice@hosted-profile.test", false);
  seedUser(ids.hidden, "hidden@hosted-profile.test", false, true);
  seedUser(ids.empty, "empty@hosted-profile.test", false);
  seedIdentity(ids.owner, "user_owner", OWNER_GITHUB_ID, "satryaputra");
  seedIdentity(ids.alice, "user_alice", "2001", "alice-notes");
  seedIdentity(ids.hidden, "user_hidden", "2002", "hidden-notes");
  seedIdentity(ids.empty, "user_empty", "2003", "empty-notes");
  sql(
    `INSERT INTO hosted_reserved_names (name, user_id, created_at) VALUES ('satryaputra', '${ids.owner}', ${claimedAt})`,
  );
  sql(
    `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('alice-notes', '${ids.alice}', NULL, ${claimedAt})`,
  );
  sql(
    `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('hidden-notes', '${ids.hidden}', NULL, ${claimedAt})`,
  );
  sql(
    `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('empty-notes', '${ids.empty}', NULL, ${claimedAt})`,
  );
  sql(
    `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('retired-name', NULL, ${claimedAt}, ${claimedAt})`,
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
      CLERK_JWT_KEY: "unused",
      CLERK_ISSUER: ISSUER,
    },
    logLevel: "none",
    experimental: {
      disableExperimentalWarning: true,
      showInteractiveDevSession: false,
    },
  });

  const selfPersist = path.join(tempRoot, "self-state");
  mkdirSync(selfPersist, { recursive: true });
  runWrangler([
    "d1",
    "migrations",
    "apply",
    "DB",
    "--config",
    WRANGLER_CONFIG,
    "--local",
    "--persist-to",
    selfPersist,
  ]);
  const selfPort = await getFreePort();
  selfHost = `localhost:${selfPort}`;
  selfHostedWorker = await unstable_dev(path.join(ROOT, "worker", "index.ts"), {
    config: WRANGLER_CONFIG,
    envFiles: [emptyEnvFile],
    persistTo: selfPersist,
    assets: assetsDir,
    port: selfPort,
    local: true,
    vars: {
      DEPLOYMENT_MODE: "self-hosted",
      SESSION_SECRET,
    },
    logLevel: "none",
    experimental: {
      disableExperimentalWarning: true,
      showInteractiveDevSession: false,
    },
  });
}, 300_000);

afterAll(async () => {
  await worker?.stop();
  await selfHostedWorker?.stop();
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

function seedFolder(id: string, owner: string, name: string, parentId: string | null = null): void {
  const ts = Date.now();
  sql(
    `INSERT INTO folders (id, owner, parent_id, name, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES ('${id}', '${owner}', ${parentId ? `'${parentId}'` : "NULL"}, '${name}', ${ts}, ${ts}, NULL, NULL, NULL)`,
  );
}

function seedFile(
  id: string,
  owner: string,
  name: string,
  kind: string,
  folderId: string | null = null,
  size = 120,
): void {
  const ts = Date.now();
  sql(
    `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES ('${id}', '${owner}', ${folderId ? `'${folderId}'` : "NULL"}, '${name}', '${kind}', 1, ${size}, NULL, 0, 0, ${ts}, ${ts}, NULL, NULL, NULL)`,
  );
}

function seedPublication(
  id: string,
  owner: string,
  targetType: "file" | "folder",
  targetId: string,
  slug: string,
): void {
  const ts = Date.now();
  sql(
    `INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, allow_download, source, public_pin, public_position, created_at, updated_at) VALUES ('${id}', '${owner}', '${targetType}', '${targetId}', '${slug}', 1, 'direct', NULL, NULL, ${ts}, ${ts})`,
  );
}

describe("hosted public profile landing (T13)", () => {
  it("serves the Owner collection at / without client JavaScript", async () => {
    if (!worker) throw new Error("worker missing");
    const home = await request(worker, "/", { host });
    expect(home.status).toBe(200);
    expect(home.headers["content-type"] ?? "").toMatch(/text\/html/);
    expect(home.body).toContain("satryaputra");
    expect(home.body).toContain("No public files yet.");
    expect(home.body).toContain("Try free");
    expect(home.body).toContain("Self hosted");
    expect(home.body).toContain("View architecture");
    expect(home.body).toContain("Sign in");
    expect(home.body).toMatch(/rel=["']canonical["']/);
    expect(home.body).toMatch(/property=["']og:title["']/);
    expect(home.body).toMatch(/name=["']description["']/);
    expect(home.body).toContain('id="root"');
    expect(home.body).toContain("/src/main.tsx");
    expect(home.body).not.toContain("owner@hosted-profile.test");
    expect(home.body).not.toContain(SESSION_SECRET);
  });

  it("serves the same Owner collection at /satryaputra with one canonical address", async () => {
    if (!worker) throw new Error("worker missing");
    const home = await request(worker, "/", { host });
    const named = await request(worker, "/satryaputra", { host });
    expect(named.status).toBe(200);
    expect(named.body).toContain("No public files yet.");
    const canonical =
      /rel=["']canonical["'][^>]*href=["']([^"']+)["']|href=["']([^"']+)["'][^>]*rel=["']canonical["']/;
    const homeCanonical = canonical.exec(home.body)?.[1] ?? canonical.exec(home.body)?.[2];
    const namedCanonical = canonical.exec(named.body)?.[1] ?? canonical.exec(named.body)?.[2];
    expect(homeCanonical).toBe(`${origin}/satryaputra`);
    expect(namedCanonical).toBe(homeCanonical);
  });

  it("keeps application routes and self-hosted Home outside the public profile", async () => {
    if (!worker || !selfHostedWorker) throw new Error("worker missing");
    const login = await request(worker, "/login", { host });
    expect(login.status).toBe(200);
    expect(login.body).toContain('id="root"');
    expect(login.body).not.toContain("No public files yet.");
    const dashboard = await request(worker, "/dashboard", { host });
    expect(dashboard.body).toContain('id="root"');
    const selfHome = await request(selfHostedWorker, "/", { host: selfHost });
    expect(selfHome.status).toBe(200);
    expect(selfHome.body).toContain('id="root"');
    expect(selfHome.body).not.toContain("Try free");
    const selfProfile = await request(selfHostedWorker, "/satryaputra", { host: selfHost });
    expect(selfProfile.body).toContain('id="root"');
    expect(selfProfile.body).not.toContain("No public files yet.");
  });

  it("shows an existing empty member profile and hides missing or private accounts", async () => {
    if (!worker) throw new Error("worker missing");
    const empty = await request(worker, "/empty-notes", { host });
    expect(empty.status).toBe(200);
    expect(empty.body).toContain("empty-notes");
    expect(empty.body).toContain("No public files yet.");
    expect(empty.body).toContain("https://avatars.githubusercontent.com/u/2003");

    const missing = await request(worker, "/nobody-here", { host });
    const hidden = await request(worker, "/hidden-notes", { host });
    const retired = await request(worker, "/retired-name", { host });
    expect(missing.status).toBe(404);
    expect(hidden.status).toBe(404);
    expect(retired.status).toBe(404);
    expect(missing.body).toContain(UNAVAILABLE);
    expect(hidden.body).toBe(missing.body);
    expect(retired.body).toBe(missing.body);
  });

  it("lists only visible published roots with public counts, previews and dates", async () => {
    if (!worker) throw new Error("worker missing");
    seedFolder("folder-runbooks", ids.alice, "Incident runbooks");
    seedFile("file-nested", ids.alice, "Nested note", "notes", "folder-runbooks", 80);
    seedFile("file-receipt", ids.alice, "Receipt runbook", "notes", null, 503);
    seedFile("file-private", ids.alice, "Secret draft", "notes", null, 40);
    seedPublication("pub-folder", ids.alice, "folder", "folder-runbooks", "incident-runbooks");
    seedPublication("pub-nested", ids.alice, "file", "file-nested", "nested-note");
    seedPublication("pub-receipt", ids.alice, "file", "file-receipt", "receipt-runbook");

    const grid = await request(worker, "/alice-notes", { host });
    expect(grid.status).toBe(200);
    expect(grid.body).toContain("Incident runbooks");
    expect(grid.body).toContain("1 item");
    expect(grid.body).toContain("Receipt runbook");
    expect(grid.body).toContain("Note");
    expect(grid.body).not.toContain("Secret draft");
    expect(grid.body).not.toContain("Nested note");
    expect(grid.body).not.toContain("alice@hosted-profile.test");

    const list = await request(worker, "/alice-notes?view=list", { host });
    expect(list.body).toContain("Modified");
    expect(list.body).toContain("503 B");
    expect(list.body).toContain("Receipt runbook");

    const item = await request(worker, "/alice-notes/receipt-runbook", { host });
    expect(item.status).toBe(200);
    expect(item.body).toContain("Receipt runbook");
    expect(item.body).toMatch(/rel=["']canonical["']/);
    expect(item.body).toMatch(/property=["']og:title["']/);

    const itemJson = await request(worker, "/api/public/alice-notes/items/receipt-runbook", {
      host,
    });
    expect(itemJson.status).toBe(200);
    expect(JSON.parse(itemJson.body)).toMatchObject({
      username: "alice-notes",
      name: "Receipt runbook",
      slug: "receipt-runbook",
    });
    expect(itemJson.body).not.toContain("alice@hosted-profile.test");

    const unpublished = await request(worker, "/alice-notes/secret-draft", { host });
    expect(unpublished.status).toBe(404);
    expect(unpublished.body).toContain(UNAVAILABLE);
  });

  it("keeps session-specific controls and personal fields out of shared profile HTML", async () => {
    if (!worker) throw new Error("worker missing");
    const guest = await request(worker, "/alice-notes", { host });
    const signed = await request(worker, "/alice-notes", {
      host,
      headers: { cookie: "session=fake-member-session", authorization: "Bearer fake" },
    });
    expect(signed.body).toBe(guest.body);
    expect(signed.body).toContain("Sign in");
    expect(signed.body).not.toContain("Dashboard");
    expect(signed.body).not.toContain("Copy profile link");
    expect(signed.headers["cache-control"] ?? "").toMatch(/public/);
    expect(String(signed.headers["set-cookie"] ?? "")).toBe("");
  });
});
