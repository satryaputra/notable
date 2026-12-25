import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type Unstable_DevWorker, unstable_dev } from "wrangler";

// Worker HTTP acceptance tests for deployment modes (T01 and T02).
// These start the real Worker on a local port through Wrangler/Miniflare with
// a disposable D1 + R2 persistence directory and a disposable assets directory.

const ROOT = process.cwd();
const WRANGLER_BIN = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const WRANGLER_CONFIG = path.join(ROOT, "wrangler.toml");

const HOSTED_DOMAIN = "notable.satryaputra.com";
const ADMIN_EMAIL = "admin@http-test.local";
const ADMIN_PASSWORD = "admin-password-123";
const MEMBER_EMAIL = "member@http-test.local";
const MEMBER_PASSWORD = "member-password-123";
const MEMBER_PASSWORD_2 = "member-password-456";
const SESSION_SECRET = "http-test-session-secret-0123456789abcdef";

vi.setConfig({ testTimeout: 60_000 });

let tempRoot = "";
let persistDir = "";
let assetsDir = "";
let emptyEnvFile = "";
let adminCookie = "";
let memberCookie = "";
let pendingInviteToken = "";

function wranglerEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CI: "1",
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

function userCount(): number {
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
    "SELECT COUNT(*) AS count FROM users",
    "--json",
  ]);
  const start = output.indexOf("[");
  const parsed = JSON.parse(output.slice(start)) as Array<{
    results: Array<{ count: number }>;
  }>;
  return parsed[0]?.results[0]?.count ?? 0;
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

async function startWorker(vars: Record<string, string>): Promise<Unstable_DevWorker> {
  const port = await getFreePort();
  return await unstable_dev(path.join(ROOT, "worker", "index.ts"), {
    config: WRANGLER_CONFIG,
    envFiles: [emptyEnvFile],
    persistTo: persistDir,
    assets: assetsDir,
    port,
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
}

interface HttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: unknown;
}

function request(
  worker: Unstable_DevWorker,
  pathname: string,
  options: RequestOptions = {},
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (options.host) headers.host = options.host;
    if (options.cookie) headers.cookie = options.cookie;

    let payload: string | undefined;
    if (options.body !== undefined) {
      payload = typeof options.body === "string" ? options.body : JSON.stringify(options.body);
      if (!headers["content-type"]) headers["content-type"] = "application/json";
      headers["content-length"] = String(Buffer.byteLength(payload));
    }

    const req = http.request(
      {
        host: "127.0.0.1",
        port: worker.port,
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

function cookieFrom(result: HttpResult): string {
  const raw = result.headers["set-cookie"];
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (!first) throw new Error(`Expected a Set-Cookie header (status ${result.status})`);
  return first.split(";")[0];
}

beforeAll(() => {
  tempRoot = mkdtempSync(path.join(tmpdir(), "notable-http-test-"));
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
}, 120_000);

afterAll(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

describe("self-hosted mode (T01)", () => {
  let worker: Unstable_DevWorker;

  beforeAll(async () => {
    worker = await startWorker({
      SUPER_ADMIN_EMAIL: ADMIN_EMAIL,
      SUPER_ADMIN_PASSWORD: ADMIN_PASSWORD,
      SESSION_SECRET,
    });
  }, 120_000);

  afterAll(async () => {
    await worker?.stop();
  });

  it("defaults to self-hosted and publishes only safe client configuration", async () => {
    const config = await request(worker, "/api/config", { host: "any-self-hosted.example" });
    expect(config.status).toBe(200);
    expect(config.json).toEqual({
      mode: "self-hosted",
      hostedDomain: null,
      registrationEnabled: false,
    });
    expect(config.body).not.toContain(ADMIN_PASSWORD);
    expect(config.body).not.toContain(SESSION_SECRET);
    expect(config.headers["set-cookie"]).toBeUndefined();
  });

  it("supports bootstrap, invitations, password changes, logout and all file kinds without Clerk", async () => {
    const login = await request(worker, "/api/auth/login", {
      method: "POST",
      body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    expect(login.status).toBe(200);
    adminCookie = cookieFrom(login);
    expect((login.json as { isAdmin: boolean }).isAdmin).toBe(true);

    const me = await request(worker, "/api/me", { cookie: adminCookie });
    expect(me.status).toBe(200);
    expect((me.json as { email: string }).email).toBe(ADMIN_EMAIL);

    const invite = await request(worker, "/api/admin/invites", {
      method: "POST",
      cookie: adminCookie,
      body: { note: "member invite" },
    });
    expect(invite.status).toBe(200);
    const inviteToken = (invite.json as { token: string }).token;

    const secondInvite = await request(worker, "/api/admin/invites", {
      method: "POST",
      cookie: adminCookie,
      body: { note: "pending hosted reject invite" },
    });
    expect(secondInvite.status).toBe(200);
    pendingInviteToken = (secondInvite.json as { token: string }).token;

    const accept = await request(worker, `/api/invites/${inviteToken}/accept`, {
      method: "POST",
      body: {
        email: MEMBER_EMAIL,
        password: MEMBER_PASSWORD,
        firstName: "Test",
        lastName: "Member",
      },
    });
    expect(accept.status).toBe(200);
    memberCookie = cookieFrom(accept);
    expect((accept.json as { isAdmin: boolean }).isAdmin).toBe(false);

    const changed = await request(worker, "/api/me/password", {
      method: "POST",
      cookie: memberCookie,
      body: { currentPassword: MEMBER_PASSWORD, newPassword: MEMBER_PASSWORD_2 },
    });
    expect(changed.status).toBe(200);

    const oldLogin = await request(worker, "/api/auth/login", {
      method: "POST",
      body: { email: MEMBER_EMAIL, password: MEMBER_PASSWORD },
    });
    expect(oldLogin.status).toBe(401);

    const newLogin = await request(worker, "/api/auth/login", {
      method: "POST",
      body: { email: MEMBER_EMAIL, password: MEMBER_PASSWORD_2 },
    });
    expect(newLogin.status).toBe(200);
    memberCookie = cookieFrom(newLogin);

    for (const kind of ["excalidraw", "drawio", "notes", "static-site"]) {
      const created = await request(worker, "/api/files", {
        method: "POST",
        cookie: adminCookie,
        body: { name: `Self-hosted ${kind}`, kind },
      });
      expect(created.status, `create ${kind}`).toBe(200);
      expect((created.json as { kind: string }).kind).toBe(kind);
    }

    const uploaded = await request(worker, "/api/files/upload?name=upload.txt", {
      method: "POST",
      cookie: adminCookie,
      headers: { "content-type": "text/plain" },
      body: "self-hosted upload",
    });
    expect(uploaded.status).toBe(200);
    expect((uploaded.json as { kind: string }).kind).toBe("file");

    const files = await request(worker, "/api/files", { cookie: adminCookie });
    expect(files.status).toBe(200);
    expect((files.json as { files: unknown[] }).files).toHaveLength(5);

    const logout = await request(worker, "/api/auth/logout", {
      method: "POST",
      cookie: adminCookie,
    });
    expect(logout.status).toBe(204);
    expect(String(logout.headers["set-cookie"])).toContain("Max-Age=0");
  });
});

describe("hosted mode (T02)", () => {
  let worker: Unstable_DevWorker;

  beforeAll(async () => {
    worker = await startWorker({
      DEPLOYMENT_MODE: "hosted",
      HOSTED_DOMAIN,
      REGISTRATION_ENABLED: "false",
      SUPER_ADMIN_EMAIL: ADMIN_EMAIL,
      SUPER_ADMIN_PASSWORD: ADMIN_PASSWORD,
      SESSION_SECRET,
    });
  }, 120_000);

  afterAll(async () => {
    await worker?.stop();
  });

  it("serves only safe client configuration on the configured host", async () => {
    const config = await request(worker, "/api/config", { host: HOSTED_DOMAIN });
    expect(config.status).toBe(200);
    expect(config.json).toEqual({
      mode: "hosted",
      hostedDomain: HOSTED_DOMAIN,
      registrationEnabled: false,
    });
    expect(config.body).not.toContain(ADMIN_PASSWORD);
    expect(config.body).not.toContain(SESSION_SECRET);
  });

  it("rejects password login and never bootstraps a local admin", async () => {
    const before = userCount();
    const existing = await request(worker, "/api/auth/login", {
      method: "POST",
      host: HOSTED_DOMAIN,
      body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    expect(existing.status).toBe(403);
    expect(existing.headers["set-cookie"]).toBeUndefined();

    const fresh = await request(worker, "/api/auth/login", {
      method: "POST",
      host: HOSTED_DOMAIN,
      body: { email: "new-hosted@http-test.local", password: "new-password-123" },
    });
    expect(fresh.status).toBe(403);
    expect(fresh.headers["set-cookie"]).toBeUndefined();
    expect(userCount()).toBe(before);
  });

  it("rejects invitation peek and acceptance without creating a user", async () => {
    const before = userCount();
    const peek = await request(worker, `/api/invites/${pendingInviteToken}`, {
      host: HOSTED_DOMAIN,
    });
    expect(peek.status).toBe(403);

    const accept = await request(worker, `/api/invites/${pendingInviteToken}/accept`, {
      method: "POST",
      host: HOSTED_DOMAIN,
      body: { email: "invitee@http-test.local", password: "invitee-password" },
    });
    expect(accept.status).toBe(403);
    expect(accept.headers["set-cookie"]).toBeUndefined();
    expect(userCount()).toBe(before);
  });

  it("rejects legacy self-hosted session cookies and password changes", async () => {
    const me = await request(worker, "/api/me", { host: HOSTED_DOMAIN, cookie: adminCookie });
    expect(me.status).toBe(401);

    const files = await request(worker, "/api/files", {
      host: HOSTED_DOMAIN,
      cookie: memberCookie,
    });
    expect(files.status).toBe(401);

    const admin = await request(worker, "/api/admin/users", {
      host: HOSTED_DOMAIN,
      cookie: adminCookie,
    });
    expect(admin.status).toBe(401);

    const password = await request(worker, "/api/me/password", {
      method: "POST",
      host: HOSTED_DOMAIN,
      cookie: memberCookie,
      body: { currentPassword: MEMBER_PASSWORD_2, newPassword: "ignored-password-999" },
    });
    expect(password.status).toBe(403);
  });

  it("rejects every request for a host other than the configured domain", async () => {
    const config = await request(worker, "/api/config", { host: "example.com" });
    expect(config.status).toBe(403);

    const login = await request(worker, "/api/auth/login", {
      method: "POST",
      host: "example.com",
      body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    expect(login.status).toBe(403);
    expect(login.headers["set-cookie"]).toBeUndefined();

    const spoofedSuffix = await request(worker, "/api/config", {
      host: `${HOSTED_DOMAIN}.evil.example`,
    });
    expect(spoofedSuffix.status).toBe(403);

    const home = await request(worker, "/", { host: "example.com" });
    expect(home.status).toBe(403);
  });
});

describe("hosted misconfiguration fails closed (T02)", () => {
  it("returns 503 for every request when HOSTED_DOMAIN is missing", async () => {
    const before = userCount();
    const worker = await startWorker({
      DEPLOYMENT_MODE: "hosted",
      HOSTED_DOMAIN: "",
      SUPER_ADMIN_EMAIL: ADMIN_EMAIL,
      SUPER_ADMIN_PASSWORD: ADMIN_PASSWORD,
      SESSION_SECRET,
    });
    try {
      const config = await request(worker, "/api/config", { host: HOSTED_DOMAIN });
      expect(config.status).toBe(503);

      const login = await request(worker, "/api/auth/login", {
        method: "POST",
        host: HOSTED_DOMAIN,
        body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
      });
      expect(login.status).toBe(503);
      expect(login.headers["set-cookie"]).toBeUndefined();
      expect(userCount()).toBe(before);
    } finally {
      await worker.stop();
    }
  }, 120_000);

  it("returns 503 when HOSTED_DOMAIN is invalid", async () => {
    const worker = await startWorker({
      DEPLOYMENT_MODE: "hosted",
      HOSTED_DOMAIN: "https://notable.satryaputra.com/nested/path",
      SUPER_ADMIN_EMAIL: ADMIN_EMAIL,
      SUPER_ADMIN_PASSWORD: ADMIN_PASSWORD,
      SESSION_SECRET,
    });
    try {
      const config = await request(worker, "/api/config", { host: HOSTED_DOMAIN });
      expect(config.status).toBe(503);
    } finally {
      await worker.stop();
    }
  }, 120_000);

  it("returns 503 for an unknown DEPLOYMENT_MODE instead of falling back to self-hosted auth", async () => {
    const worker = await startWorker({
      DEPLOYMENT_MODE: "clerk-only",
      SUPER_ADMIN_EMAIL: ADMIN_EMAIL,
      SUPER_ADMIN_PASSWORD: ADMIN_PASSWORD,
      SESSION_SECRET,
    });
    try {
      const login = await request(worker, "/api/auth/login", {
        method: "POST",
        host: HOSTED_DOMAIN,
        body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
      });
      expect(login.status).toBe(503);
      expect(login.headers["set-cookie"]).toBeUndefined();
    } finally {
      await worker.stop();
    }
  }, 120_000);
});
