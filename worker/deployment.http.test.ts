import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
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

type WorkerVars = Record<string, string> | ((port: number) => Record<string, string>);

async function startWorker(
  vars: WorkerVars,
  opts: { localProtocol?: "http" | "https" } = {},
): Promise<Unstable_DevWorker> {
  const port = await getFreePort();
  const resolvedVars = typeof vars === "function" ? vars(port) : vars;
  return await unstable_dev(path.join(ROOT, "worker", "index.ts"), {
    config: WRANGLER_CONFIG,
    envFiles: [emptyEnvFile],
    persistTo: persistDir,
    assets: assetsDir,
    port,
    local: true,
    localProtocol: opts.localProtocol ?? "http",
    vars: resolvedVars,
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
  protocol?: "http" | "https";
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
  const protocol = options.protocol ?? "http";
  const transport = protocol === "https" ? https : http;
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

    const req = transport.request(
      {
        host: "127.0.0.1",
        port: worker.port,
        path: pathname,
        method: options.method ?? "GET",
        headers,
        rejectUnauthorized: false,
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

  it("still lets a self-hosted admin promote and demote another user", async () => {
    const relogin = await request(worker, "/api/auth/login", {
      method: "POST",
      body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    expect(relogin.status).toBe(200);
    adminCookie = cookieFrom(relogin);

    const users = await request(worker, "/api/admin/users", { cookie: adminCookie });
    expect(users.status).toBe(200);
    const member = (
      (users.json as { users: Array<{ id: string; email: string }> }).users ?? []
    ).find((user) => user.email === MEMBER_EMAIL);
    expect(member?.id).toBeTruthy();
    const memberId = member?.id ?? "";

    const promoted = await request(worker, `/api/admin/users/${memberId}`, {
      method: "PATCH",
      cookie: adminCookie,
      body: { isAdmin: true },
    });
    expect(promoted.status).toBe(200);
    expect(promoted.json).toMatchObject({ id: memberId, isAdmin: true });

    const demoted = await request(worker, `/api/admin/users/${memberId}`, {
      method: "PATCH",
      cookie: adminCookie,
      body: { isAdmin: false },
    });
    expect(demoted.status).toBe(200);
    expect(demoted.json).toMatchObject({ id: memberId, isAdmin: false });
  });
});

describe("hosted mode on a local loopback origin (T02)", () => {
  let worker: Unstable_DevWorker;
  let host = "";
  let origin = "";

  beforeAll(async () => {
    worker = await startWorker((port) => {
      host = `localhost:${port}`;
      origin = `http://${host}`;
      return {
        DEPLOYMENT_MODE: "hosted",
        HOSTED_DOMAIN: origin,
        REGISTRATION_ENABLED: "false",
        SUPER_ADMIN_EMAIL: ADMIN_EMAIL,
        SUPER_ADMIN_PASSWORD: ADMIN_PASSWORD,
        SESSION_SECRET,
      };
    });
  }, 120_000);

  afterAll(async () => {
    await worker?.stop();
  });

  it("serves only safe client configuration on the configured origin", async () => {
    const config = await request(worker, "/api/config", { host });
    expect(config.status).toBe(200);
    expect(config.json).toEqual({
      mode: "hosted",
      hostedDomain: host,
      registrationEnabled: false,
      clerkPublishableKey: null,
    });
    expect(config.body).not.toContain(ADMIN_PASSWORD);
    expect(config.body).not.toContain(SESSION_SECRET);
  });

  it("rejects mismatched browser Origin while keeping same-origin and absent Origin", async () => {
    const mismatched = await request(worker, "/api/config", {
      host,
      headers: { origin: "http://localhost:9999" },
    });
    expect(mismatched.status).toBe(403);
    expect((mismatched.json as { error?: string }).error).toBe("origin not allowed");

    const sameOrigin = await request(worker, "/api/config", {
      host,
      headers: { origin },
    });
    expect(sameOrigin.status).toBe(200);

    const absentOrigin = await request(worker, "/api/config", { host });
    expect(absentOrigin.status).toBe(200);

    const crossOriginLogin = await request(worker, "/api/auth/login", {
      method: "POST",
      host,
      headers: { origin: "https://evil.example" },
      body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    expect(crossOriginLogin.status).toBe(403);
    expect((crossOriginLogin.json as { error?: string }).error).toBe("origin not allowed");
  });

  it("rejects password login and never bootstraps a local admin", async () => {
    const before = userCount();
    for (const [email, password] of [
      [ADMIN_EMAIL, ADMIN_PASSWORD],
      ["new-hosted@http-test.local", "new-password-123"],
    ]) {
      const login = await request(worker, "/api/auth/login", {
        method: "POST",
        host,
        headers: { origin },
        body: { email, password },
      });
      expect(login.status).toBe(403);
      expect(login.headers["set-cookie"]).toBeUndefined();
    }
    expect(userCount()).toBe(before);
  });

  it("rejects invitation peek and acceptance without creating a user", async () => {
    const before = userCount();
    const peek = await request(worker, `/api/invites/${pendingInviteToken}`, { host });
    expect(peek.status).toBe(403);

    const accept = await request(worker, `/api/invites/${pendingInviteToken}/accept`, {
      method: "POST",
      host,
      body: { email: "invitee@http-test.local", password: "invitee-password" },
    });
    expect(accept.status).toBe(403);
    expect(accept.headers["set-cookie"]).toBeUndefined();
    expect(userCount()).toBe(before);
  });

  it("rejects legacy self-hosted session cookies and password changes", async () => {
    const me = await request(worker, "/api/me", { host, cookie: adminCookie });
    expect(me.status).toBe(401);

    const files = await request(worker, "/api/files", {
      host,
      cookie: memberCookie,
    });
    expect(files.status).toBe(401);

    const admin = await request(worker, "/api/admin/users", {
      host,
      cookie: adminCookie,
    });
    expect(admin.status).toBe(401);

    const password = await request(worker, "/api/me/password", {
      method: "POST",
      host,
      cookie: memberCookie,
      body: { currentPassword: MEMBER_PASSWORD_2, newPassword: "ignored-password-999" },
    });
    expect(password.status).toBe(403);
  });

  it("rejects every request for a different host, port or scheme", async () => {
    for (const pathname of ["/api/config", "/"]) {
      const otherHost = await request(worker, pathname, { host: "example.com" });
      expect(otherHost.status).toBe(403);
      const spoofedPrefix = await request(worker, pathname, { host: `sub.${host}` });
      expect(spoofedPrefix.status).toBe(403);
      const otherPort = await request(worker, pathname, { host: "localhost:9999" });
      expect(otherPort.status).toBe(403);
    }
    const login = await request(worker, "/api/auth/login", {
      method: "POST",
      host: "example.com",
      body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    expect(login.status).toBe(403);
    expect(login.headers["set-cookie"]).toBeUndefined();
  });
});

describe("hosted production origin uses HTTPS exactly (T02)", () => {
  let worker: Unstable_DevWorker;

  beforeAll(async () => {
    worker = await startWorker(
      {
        DEPLOYMENT_MODE: "hosted",
        HOSTED_DOMAIN: "notable.satryaputra.com",
        REGISTRATION_ENABLED: "false",
        SUPER_ADMIN_EMAIL: ADMIN_EMAIL,
        SUPER_ADMIN_PASSWORD: ADMIN_PASSWORD,
        SESSION_SECRET,
      },
      { localProtocol: "https" },
    );
  }, 120_000);

  afterAll(async () => {
    await worker?.stop();
  });

  it("accepts the configured host over HTTPS and rejects another port or host", async () => {
    const ok = await request(worker, "/api/config", {
      host: "notable.satryaputra.com",
      protocol: "https",
    });
    expect(ok.status).toBe(200);
    expect(ok.json).toEqual({
      mode: "hosted",
      hostedDomain: "notable.satryaputra.com",
      registrationEnabled: false,
      clerkPublishableKey: null,
    });

    const wrongPort = await request(worker, "/api/config", {
      host: "notable.satryaputra.com:8443",
      protocol: "https",
    });
    expect(wrongPort.status).toBe(403);

    const wrongHost = await request(worker, "/api/config", {
      host: "example.com",
      protocol: "https",
    });
    expect(wrongHost.status).toBe(403);
  });
});

describe("hosted production origin rejects plain HTTP (T02)", () => {
  let worker: Unstable_DevWorker;
  const hostedHost = "notable.satryaputra.com";

  beforeAll(async () => {
    // Real plain-HTTP listener: the Worker sees an http: request URL while the
    // configured HOSTED_DOMAIN is a bare hostname, which means HTTPS.
    worker = await startWorker(
      {
        DEPLOYMENT_MODE: "hosted",
        HOSTED_DOMAIN: hostedHost,
        REGISTRATION_ENABLED: "false",
        SUPER_ADMIN_EMAIL: ADMIN_EMAIL,
        SUPER_ADMIN_PASSWORD: ADMIN_PASSWORD,
        SESSION_SECRET,
      },
      { localProtocol: "http" },
    );
  }, 120_000);

  afterAll(async () => {
    await worker?.stop();
  });

  it("returns 403 over plain HTTP for the exact hosted host, the SPA and password login", async () => {
    const config = await request(worker, "/api/config", {
      host: hostedHost,
      protocol: "http",
    });
    expect(config.status).toBe(403);
    expect((config.json as { error?: string }).error).toBe("host not allowed");
    expect(config.body).not.toContain("hostedDomain");

    const spa = await request(worker, "/", {
      host: hostedHost,
      protocol: "http",
    });
    expect(spa.status).toBe(403);
    expect(spa.body).toContain("host not allowed");

    const before = userCount();
    const login = await request(worker, "/api/auth/login", {
      method: "POST",
      host: hostedHost,
      protocol: "http",
      body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    expect(login.status).toBe(403);
    expect((login.json as { error?: string }).error).toBe("host not allowed");
    expect(login.headers["set-cookie"]).toBeUndefined();
    expect(userCount()).toBe(before);
  });
});

describe("hosted misconfiguration fails closed (T02)", () => {
  const assertFailsClosed = async (vars: Record<string, string>, host: string) => {
    const before = userCount();
    const worker = await startWorker(vars);
    try {
      const config = await request(worker, "/api/config", { host });
      expect(config.status).toBe(503);
      const login = await request(worker, "/api/auth/login", {
        method: "POST",
        host,
        body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
      });
      expect(login.status).toBe(503);
      expect(login.headers["set-cookie"]).toBeUndefined();
      expect(userCount()).toBe(before);
    } finally {
      await worker.stop();
    }
  };

  it("returns 503 when HOSTED_DOMAIN is missing", async () => {
    await assertFailsClosed(
      {
        DEPLOYMENT_MODE: "hosted",
        HOSTED_DOMAIN: "",
        SUPER_ADMIN_EMAIL: ADMIN_EMAIL,
        SUPER_ADMIN_PASSWORD: ADMIN_PASSWORD,
        SESSION_SECRET,
      },
      "notable.satryaputra.com",
    );
  }, 120_000);

  it("returns 503 when HOSTED_DOMAIN is invalid", async () => {
    await assertFailsClosed(
      {
        DEPLOYMENT_MODE: "hosted",
        HOSTED_DOMAIN: "https://notable.satryaputra.com/nested/path",
        SUPER_ADMIN_EMAIL: ADMIN_EMAIL,
        SUPER_ADMIN_PASSWORD: ADMIN_PASSWORD,
        SESSION_SECRET,
      },
      "notable.satryaputra.com",
    );
  }, 120_000);

  it("returns 503 for unknown, blank or non-canonical DEPLOYMENT_MODE instead of falling back to self-hosted auth", async () => {
    for (const mode of ["clerk-only", "", " Hosted "]) {
      await assertFailsClosed(
        {
          DEPLOYMENT_MODE: mode,
          SUPER_ADMIN_EMAIL: ADMIN_EMAIL,
          SUPER_ADMIN_PASSWORD: ADMIN_PASSWORD,
          SESSION_SECRET,
        },
        "notable.satryaputra.com",
      );
    }
  }, 180_000);
});
