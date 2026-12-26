import { execFileSync } from "node:child_process";
import { createSign, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Unstable_DevWorker, unstable_dev } from "wrangler";
import {
  DRAWIO_COMPRESSED_XML,
  DRAWIO_XML,
  GIF,
  INVALID_DRAWIO_XML,
  INVALID_IMAGES,
  MARKDOWN_HTML,
  MARKDOWN_VALID,
  PNG,
  TRUNCATED_PNG,
  VALID_IMAGES,
} from "../src/lib/hosted-content-fixtures";

const ROOT = process.cwd();
const WRANGLER_BIN = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const WRANGLER_CONFIG = path.join(ROOT, "wrangler.toml");

const SESSION_SECRET = "hosted-files-session-secret-0123456789abcdef";
const CLERK_SECRET = "sk_test_hosted_files_fixture_not_a_real_secret";
const CLERK_PUBLISHABLE = "pk_test_hosted_files_fixture";
const ISSUER = "https://clerk.hosted-files.test";
const OWNER_GITHUB_ID = "9101";
const ADMIN_EMAIL = "admin@files-self-hosted.test";
const ADMIN_PASSWORD = "admin-password-123";
const MB = 1024 * 1024;

const pngBuf = Buffer.from(PNG);
const gifBuf = Buffer.from(GIF);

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
  owner: "user-owner-files",
  alice: "user-alice-files",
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

function putR2(key: string, bytes: Buffer, persist = persistDir): void {
  const file = path.join(tempRoot, `r2-${key.replace(/[\\/]/g, "_")}`);
  writeFileSync(file, bytes);
  runWrangler([
    "r2",
    "object",
    "put",
    `notable-self-hosted/${key}`,
    "--file",
    file,
    "--config",
    WRANGLER_CONFIG,
    "--local",
    "--persist-to",
    persist,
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

function wipeMembers(): void {
  const owners = `'${ids.alice}', '${ids.owner}'`;
  sql(
    `DELETE FROM file_storage_bytes WHERE file_id IN (SELECT id FROM files WHERE owner IN (${owners})); DELETE FROM files WHERE owner IN (${owners}); DELETE FROM folders WHERE owner IN (${owners}); DELETE FROM hosted_quota_holds WHERE user_id IN (${owners}); DELETE FROM hosted_quota_usage WHERE user_id IN (${owners});`,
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

async function selfHosted(pathname: string, cookie: string, options: RequestOptions = {}) {
  if (!selfHostedWorker) throw new Error("self-hosted worker missing");
  return await request(selfHostedWorker, pathname, { ...options, cookie });
}

async function loginSelfHosted(): Promise<string> {
  if (!selfHostedWorker) throw new Error("self-hosted worker missing");
  const login = await request(selfHostedWorker, "/api/auth/login", {
    method: "POST",
    body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  expect(login.status).toBe(200);
  return String(login.headers["set-cookie"] ?? "").split(";")[0] ?? "";
}

beforeAll(async () => {
  tempRoot = mkdtempSync(path.join(tmpdir(), "notable-hosted-files-"));
  persistDir = path.join(tempRoot, "state");
  selfHostedPersistDir = path.join(tempRoot, "self-hosted");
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

  await startClerkApi();
  accounts.set("user_owner", {
    clerkUserId: "user_owner",
    githubId: OWNER_GITHUB_ID,
    githubLogin: "satryaputra",
  });
  accounts.set("user_alice", {
    clerkUserId: "user_alice",
    githubId: "2101",
    githubLogin: "alice-files",
  });

  seedUser(ids.owner, "owner@hosted-files.test", true);
  seedUser(ids.alice, "alice@hosted-files.test", false);
  seedIdentity(ids.owner, "user_owner", OWNER_GITHUB_ID, "satryaputra");
  seedIdentity(ids.alice, "user_alice", "2101", "alice-files");
  const claimedAt = Date.now();
  sql(
    `INSERT INTO hosted_reserved_names (name, user_id, created_at) VALUES ('satryaputra', '${ids.owner}', ${claimedAt})`,
  );
  sql(
    `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('alice-files', '${ids.alice}', NULL, ${claimedAt})`,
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
}, 180_000);

afterAll(async () => {
  await worker?.stop();
  await selfHostedWorker?.stop();
  await new Promise<void>((resolve) => clerkApi?.close(() => resolve()) ?? resolve());
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

beforeEach(() => {
  wipeMembers();
}, 60_000);

describe("hosted member file restrictions (T07)", () => {
  it("exposes member capabilities and allows notes, whiteboards, diagrams, folders and projects", async () => {
    const me = await hosted("/api/me", "user_alice");
    expect(me.status).toBe(200);
    expect(me.json).toMatchObject({
      isAdmin: false,
      capabilities: { htmlSites: false, genericUploads: false },
    });

    for (const kind of ["notes", "excalidraw", "drawio"] as const) {
      const created = await hosted("/api/files", "user_alice", {
        method: "POST",
        body: { name: kind, kind },
      });
      expect(created.status).toBe(200);
      expect((created.json as { kind: string }).kind).toBe(kind);
    }

    const folder = await hosted("/api/folders", "user_alice", {
      method: "POST",
      body: { name: "Project" },
    });
    expect(folder.status).toBe(200);
  });

  it("imports validated Markdown, Excalidraw and draw.io and rejects mislabeled content", async () => {
    const markdown = await hosted("/api/files/import?name=Imported.md&kind=notes", "user_alice", {
      method: "POST",
      headers: { "content-type": "text/markdown" },
      body: MARKDOWN_VALID,
    });
    expect(markdown.status).toBe(200);
    expect((markdown.json as { kind: string }).kind).toBe("notes");

    const drawing = await hosted("/api/files/import?name=Scene.excalidraw", "user_alice", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: { type: "excalidraw", elements: [], appState: {}, files: {} },
    });
    expect(drawing.status).toBe(200);

    for (const [name, xml] of [
      ["Net.drawio", DRAWIO_XML],
      ["Compressed.drawio", DRAWIO_COMPRESSED_XML],
    ] as const) {
      const diagram = await hosted(`/api/files/import?name=${name}&kind=drawio`, "user_alice", {
        method: "POST",
        headers: { "content-type": "application/xml" },
        body: xml,
      });
      expect(diagram.status, name).toBe(200);
      expect((diagram.json as { kind: string }).kind).toBe("drawio");
    }

    const fakeMarkdown = await hosted("/api/files/import?name=binary.md&kind=notes", "user_alice", {
      method: "POST",
      headers: { "content-type": "text/markdown" },
      body: Buffer.from([0, 1, 2, 3, 4]),
    });
    expect(fakeMarkdown.status).toBe(400);

    const fakeDiagram = await hosted(
      "/api/files/import?name=not-a-diagram.drawio&kind=drawio",
      "user_alice",
      {
        method: "POST",
        headers: { "content-type": "application/xml" },
        body: "<rss><channel/></rss>",
      },
    );
    expect(fakeDiagram.status).toBe(400);

    const substringDiagram = await hosted(
      "/api/files/import?name=wrapped.drawio&kind=drawio",
      "user_alice",
      {
        method: "POST",
        headers: { "content-type": "application/xml" },
        body: "<rss><mxfile></mxfile></rss>",
      },
    );
    expect(substringDiagram.status).toBe(400);

    for (const [label, xml] of INVALID_DRAWIO_XML) {
      if (!xml) continue; // empty bodies are rejected as 400 empty body before import
      const malformed = await hosted(
        "/api/files/import?name=bad.drawio&kind=drawio",
        "user_alice",
        {
          method: "POST",
          headers: { "content-type": "application/xml" },
          body: xml,
        },
      );
      expect(malformed.status, label).toBe(400);
    }

    const htmlAsMarkdown = await hosted("/api/files/import?name=site.md&kind=notes", "user_alice", {
      method: "POST",
      headers: { "content-type": "text/markdown" },
      body: MARKDOWN_HTML,
    });
    expect(htmlAsMarkdown.status).toBe(400);

    const listedAfterImport = await hosted("/api/files", "user_alice");
    expect((listedAfterImport.json as { files: unknown[] }).files).toHaveLength(4);

    const fakeScene = await hosted("/api/files/import?name=notes.excalidraw", "user_alice", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: { hello: "world" },
    });
    expect(fakeScene.status).toBe(400);

    const gifScene = await hosted("/api/files/import?name=Gif.excalidraw", "user_alice", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: {
        type: "excalidraw",
        elements: [],
        appState: {},
        files: {
          gif1: {
            mimeType: "image/gif",
            id: "gif1",
            dataURL: `data:image/gif;base64,${gifBuf.toString("base64")}`,
            created: 1,
          },
        },
      },
    });
    expect(gifScene.status).toBe(415);

    const truncatedScene = await hosted("/api/files/import?name=Cut.excalidraw", "user_alice", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: {
        type: "excalidraw",
        elements: [],
        appState: {},
        files: {
          cut1: {
            mimeType: "image/png",
            id: "cut1",
            dataURL: `data:image/png;base64,${Buffer.from(TRUNCATED_PNG).toString("base64")}`,
            created: 1,
          },
        },
      },
    });
    expect(truncatedScene.status).toBe(415);
  });

  it("accepts validated PNG, JPEG and WebP attachments and rejects mismatched, unsupported or oversized images", async () => {
    const created = await hosted("/api/files", "user_alice", {
      method: "POST",
      body: { name: "Pictures", kind: "notes" },
    });
    expect(created.status).toBe(200);
    const noteId = (created.json as { id: string }).id;

    for (const [name, mime, bytes] of VALID_IMAGES) {
      const uploaded = await hosted(`/api/files/${noteId}/attachments?name=${name}`, "user_alice", {
        method: "POST",
        headers: { "content-type": mime },
        body: Buffer.from(bytes),
      });
      expect(uploaded.status, name).toBe(200);
    }

    for (const [name, mime, bytes] of INVALID_IMAGES) {
      const rejected = await hosted(`/api/files/${noteId}/attachments?name=${name}`, "user_alice", {
        method: "POST",
        headers: { "content-type": mime },
        body: Buffer.from(bytes),
      });
      expect(rejected.status, name).toBe(415);
    }

    const oversized = Buffer.concat([pngBuf, Buffer.alloc(5 * MB)]);
    const tooBig = await hosted(`/api/files/${noteId}/attachments?name=huge.png`, "user_alice", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: oversized,
    });
    expect(tooBig.status).toBe(413);

    const listed = await hosted(`/api/files/${noteId}/attachments`, "user_alice");
    expect((listed.json as { attachments: unknown[] }).attachments).toHaveLength(
      VALID_IMAGES.length,
    );
  });

  it("rejects embedded images that are unsupported, mismatched or oversized on save", async () => {
    const created = await hosted("/api/files", "user_alice", {
      method: "POST",
      body: { name: "Embeds", kind: "notes" },
    });
    const noteId = (created.json as { id: string }).id;
    const original = await hosted(`/api/files/${noteId}`, "user_alice");

    for (const [name, mime, bytes] of INVALID_IMAGES) {
      const rejected = await hosted(`/api/files/${noteId}`, "user_alice", {
        method: "PUT",
        body: notesBlob(`![img](data:${mime};base64,${Buffer.from(bytes).toString("base64")})`),
      });
      expect(rejected.status, name).toBe(415);
    }

    const huge = Buffer.concat([pngBuf, Buffer.alloc(5 * MB)]).toString("base64");
    const oversized = await hosted(`/api/files/${noteId}`, "user_alice", {
      method: "PUT",
      body: notesBlob(`![png](data:image/png;base64,${huge})`),
    });
    expect(oversized.status).toBe(413);

    const after = await hosted(`/api/files/${noteId}`, "user_alice");
    expect(after.body).toBe(original.body);

    for (const [name, mime, bytes] of VALID_IMAGES) {
      const ok = await hosted(`/api/files/${noteId}`, "user_alice", {
        method: "PUT",
        body: notesBlob(`![img](data:${mime};base64,${Buffer.from(bytes).toString("base64")})`),
      });
      expect(ok.status, name).toBe(200);
    }

    const legitimate = await hosted(`/api/files/${noteId}`, "user_alice", {
      method: "PUT",
      body: notesBlob("# Title\n\nKeep `data:image/png;base64` as ordinary text.\n"),
    });
    expect(legitimate.status).toBe(200);

    const nonBase64 = await hosted(`/api/files/${noteId}`, "user_alice", {
      method: "PUT",
      body: notesBlob("![png](data:image/png,iVBORw0KGgo)"),
    });
    expect(nonBase64.status).toBe(415);

    const htmlSave = await hosted(`/api/files/${noteId}`, "user_alice", {
      method: "PUT",
      body: notesBlob(MARKDOWN_HTML),
    });
    expect(htmlSave.status).toBe(400);

    const diagram = await hosted("/api/files", "user_alice", {
      method: "POST",
      body: { name: "Board", kind: "drawio" },
    });
    const diagramId = (diagram.json as { id: string }).id;
    const compressed = await hosted(`/api/files/${diagramId}`, "user_alice", {
      method: "PUT",
      body: JSON.stringify({ kind: "drawio", xml: DRAWIO_COMPRESSED_XML }),
    });
    expect(compressed.status).toBe(200);
    for (const [label, xml] of INVALID_DRAWIO_XML) {
      const bad = await hosted(`/api/files/${diagramId}`, "user_alice", {
        method: "PUT",
        body: JSON.stringify({ kind: "drawio", xml }),
      });
      expect(bad.status, label).toBe(400);
    }
  });

  it("checks every embedded image across concurrent member saves", async () => {
    const first = await hosted("/api/files", "user_alice", {
      method: "POST",
      body: { name: "Concurrent A", kind: "notes" },
    });
    const second = await hosted("/api/files", "user_alice", {
      method: "POST",
      body: { name: "Concurrent B", kind: "notes" },
    });
    const firstId = (first.json as { id: string }).id;
    const secondId = (second.json as { id: string }).id;
    const png = pngBuf.toString("base64");
    const [ok, blocked] = await Promise.all([
      hosted(`/api/files/${firstId}`, "user_alice", {
        method: "PUT",
        body: notesBlob(
          `![one](data:image/png;base64,${png})\n![two](data:image/png;base64,${png})`,
        ),
      }),
      hosted(`/api/files/${secondId}`, "user_alice", {
        method: "PUT",
        body: notesBlob(
          `![png](data:image/png;base64,${png})\n![gif](data:image/gif;base64,${gifBuf.toString("base64")})`,
        ),
      }),
    ]);
    expect(ok.status).toBe(200);
    expect(blocked.status).toBe(415);
  });

  it("blocks HTML sites, generic uploads, attachment copies and site assets for regular members", async () => {
    const site = await hosted("/api/files", "user_alice", {
      method: "POST",
      body: { name: "Site", kind: "static-site" },
    });
    expect(site.status).toBe(403);

    const upload = await hosted("/api/files/upload?name=notes.txt", "user_alice", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "hello",
    });
    expect(upload.status).toBe(403);

    const note = await hosted("/api/files", "user_alice", {
      method: "POST",
      body: { name: "Copy source", kind: "notes" },
    });
    const noteId = (note.json as { id: string }).id;
    const attachment = await hosted(`/api/files/${noteId}/attachments?name=dot.png`, "user_alice", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: pngBuf,
    });
    expect(attachment.status).toBe(200);
    const attachmentId = (attachment.json as { id: string }).id;
    const copy = await hosted(
      `/api/files/${noteId}/attachments/${attachmentId}/save`,
      "user_alice",
      { method: "POST", body: {} },
    );
    expect(copy.status).toBe(403);

    const listed = await hosted("/api/files", "user_alice");
    expect(
      ((listed.json as { files: Array<{ kind: string }> }).files ?? []).map((f) => f.kind),
    ).toEqual(["notes"]);

    const siteId = "seeded-member-site";
    const ts = Date.now();
    sql(
      `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES ('${siteId}', '${ids.alice}', NULL, 'Hidden site', 'static-site', 1, 20, NULL, 0, 0, ${ts}, ${ts}, NULL, NULL, NULL)`,
    );
    putR2(
      `scenes/${siteId}.json`,
      Buffer.from(
        JSON.stringify({
          kind: "static-site",
          entry: "index.html",
          assets: [{ path: "index.html", size: 20, contentType: "text/html" }],
        }),
      ),
    );
    putR2(`static-sites/${siteId}/index.html`, Buffer.from("<!doctype html><title>x</title>"));

    const asset = await hosted(`/api/files/${siteId}/assets`, "user_alice", {
      method: "POST",
      headers: { "content-type": "multipart/form-data; boundary=----files" },
      body: [
        "------files",
        'Content-Disposition: form-data; name="file"; filename="extra.html"',
        "Content-Type: text/html",
        "",
        "<p>nope</p>",
        "------files--",
        "",
      ].join("\r\n"),
    });
    expect(asset.status).toBe(403);
  });

  it("refuses folder copies that would recreate a generic file", async () => {
    const folder = await hosted("/api/folders", "user_alice", {
      method: "POST",
      body: { name: "Bypass" },
    });
    expect(folder.status).toBe(200);
    const folderId = (folder.json as { id: string }).id;
    const fileId = "seeded-generic-file";
    const ts = Date.now();
    sql(
      `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES ('${fileId}', '${ids.alice}', '${folderId}', 'secret.bin', 'file', 1, 4, 'application/octet-stream', 0, 0, ${ts}, ${ts}, NULL, NULL, NULL)`,
    );
    putR2(`scenes/${fileId}.json`, Buffer.from("data"));

    const copy = await hosted("/api/items/duplicate", "user_alice", {
      method: "POST",
      body: { items: [{ type: "folder", id: folderId }] },
    });
    expect(copy.status).toBe(403);

    const listed = await hosted("/api/files", "user_alice");
    expect((listed.json as { files: unknown[] }).files).toHaveLength(1);
  });

  it("duplicates a permitted note with a supported attachment", async () => {
    const created = await hosted("/api/files", "user_alice", {
      method: "POST",
      body: { name: "Keep", kind: "notes" },
    });
    const noteId = (created.json as { id: string }).id;
    const attachment = await hosted(`/api/files/${noteId}/attachments?name=dot.png`, "user_alice", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: pngBuf,
    });
    expect(attachment.status).toBe(200);

    const copy = await hosted("/api/items/duplicate", "user_alice", {
      method: "POST",
      body: { items: [{ type: "file", id: noteId }] },
    });
    expect(copy.status).toBe(200);
  });

  it("refuses copies of notes and diagrams whose stored content fails member checks", async () => {
    const ts = Date.now();
    const htmlNoteId = "seeded-html-note";
    const htmlSource = JSON.stringify({
      kind: "notes",
      format: "markdown-v1",
      source: "<!doctype html><html><body>site</body></html>",
    });
    sql(
      `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES ('${htmlNoteId}', '${ids.alice}', NULL, 'HTML note', 'notes', 1, ${htmlSource.length}, NULL, 0, 0, ${ts}, ${ts}, NULL, NULL, NULL)`,
    );
    putR2(`scenes/${htmlNoteId}.json`, Buffer.from(htmlSource));

    const htmlCopy = await hosted("/api/items/duplicate", "user_alice", {
      method: "POST",
      body: { items: [{ type: "file", id: htmlNoteId }] },
    });
    expect(htmlCopy.status).toBe(400);

    const wrappedId = "seeded-wrapped-diagram";
    const wrappedXml = JSON.stringify({ kind: "drawio", xml: "<rss><mxfile></mxfile></rss>" });
    sql(
      `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES ('${wrappedId}', '${ids.alice}', NULL, 'Wrapped', 'drawio', 1, ${wrappedXml.length}, NULL, 0, 0, ${ts}, ${ts}, NULL, NULL, NULL)`,
    );
    putR2(`scenes/${wrappedId}.json`, Buffer.from(wrappedXml));

    const wrappedCopy = await hosted("/api/items/duplicate", "user_alice", {
      method: "POST",
      body: { items: [{ type: "file", id: wrappedId }] },
    });
    expect(wrappedCopy.status).toBe(400);

    const incompleteId = "seeded-incomplete-diagram";
    const incompleteXml = JSON.stringify({
      kind: "drawio",
      xml: '<mxfile host="Notable"><diagram id="p"></diagram>',
    });
    sql(
      `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES ('${incompleteId}', '${ids.alice}', NULL, 'Incomplete', 'drawio', 1, ${incompleteXml.length}, NULL, 0, 0, ${ts}, ${ts}, NULL, NULL, NULL)`,
    );
    putR2(`scenes/${incompleteId}.json`, Buffer.from(incompleteXml));
    const incompleteCopy = await hosted("/api/items/duplicate", "user_alice", {
      method: "POST",
      body: { items: [{ type: "file", id: incompleteId }] },
    });
    expect(incompleteCopy.status).toBe(400);

    const compressedId = "seeded-compressed-diagram";
    const compressedXml = JSON.stringify({ kind: "drawio", xml: DRAWIO_COMPRESSED_XML });
    sql(
      `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES ('${compressedId}', '${ids.alice}', NULL, 'Compressed', 'drawio', 1, ${compressedXml.length}, NULL, 0, 0, ${ts}, ${ts}, NULL, NULL, NULL)`,
    );
    putR2(`scenes/${compressedId}.json`, Buffer.from(compressedXml));
    const compressedCopy = await hosted("/api/items/duplicate", "user_alice", {
      method: "POST",
      body: { items: [{ type: "file", id: compressedId }] },
    });
    expect(compressedCopy.status).toBe(200);

    const listed = await hosted("/api/files", "user_alice");
    expect(
      ((listed.json as { files: Array<{ id: string }> }).files ?? [])
        .map((file) => file.id)
        .filter((id) => id.startsWith("seeded-"))
        .sort(),
    ).toEqual([htmlNoteId, wrappedId, incompleteId, compressedId].sort());
  });

  it("refuses nested copies of unsupported attachments and HTML sites", async () => {
    const folder = await hosted("/api/folders", "user_alice", {
      method: "POST",
      body: { name: "Nested" },
    });
    expect(folder.status).toBe(200);
    const folderId = (folder.json as { id: string }).id;
    const note = await hosted("/api/files", "user_alice", {
      method: "POST",
      body: { name: "Gif note", kind: "notes", folderId },
    });
    expect(note.status).toBe(200);
    const noteId = (note.json as { id: string }).id;
    const attachmentId = "seeded-gif-attachment";
    const ts = Date.now();
    putR2(`note-attachments/${noteId}/${attachmentId}`, gifBuf);

    const gifCopy = await hosted("/api/items/duplicate", "user_alice", {
      method: "POST",
      body: { items: [{ type: "folder", id: folderId }] },
    });
    expect(gifCopy.status).toBe(415);

    const cutNote = await hosted("/api/files", "user_alice", {
      method: "POST",
      body: { name: "Cut note", kind: "notes", folderId },
    });
    putR2(
      `note-attachments/${(cutNote.json as { id: string }).id}/seeded-cut-attachment`,
      pngBuf.subarray(0, 8),
    );
    const cutCopy = await hosted("/api/items/duplicate", "user_alice", {
      method: "POST",
      body: { items: [{ type: "folder", id: folderId }] },
    });
    expect(cutCopy.status).toBe(415);

    const siteFolder = await hosted("/api/folders", "user_alice", {
      method: "POST",
      body: { name: "Sites" },
    });
    const siteFolderId = (siteFolder.json as { id: string }).id;
    const siteId = "seeded-nested-site";
    sql(
      `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES ('${siteId}', '${ids.alice}', '${siteFolderId}', 'Nested site', 'static-site', 1, 20, NULL, 0, 0, ${ts}, ${ts}, NULL, NULL, NULL)`,
    );
    putR2(
      `scenes/${siteId}.json`,
      Buffer.from(
        JSON.stringify({
          kind: "static-site",
          entry: "index.html",
          assets: [{ path: "index.html", size: 20, contentType: "text/html" }],
        }),
      ),
    );

    const siteCopy = await hosted("/api/items/duplicate", "user_alice", {
      method: "POST",
      body: { items: [{ type: "folder", id: siteFolderId }] },
    });
    expect(siteCopy.status).toBe(403);
  });
});

describe("hosted Owner and self-hosted file capabilities", () => {
  it("lets the hosted Owner create HTML sites, upload generic files and attach a GIF", async () => {
    const me = await hosted("/api/me", "user_owner");
    expect(me.json).toMatchObject({
      isAdmin: true,
      capabilities: { htmlSites: true, genericUploads: true },
    });

    const site = await hosted("/api/files", "user_owner", {
      method: "POST",
      body: { name: "Owner site", kind: "static-site" },
    });
    expect(site.status).toBe(200);
    const siteId = (site.json as { id: string }).id;
    const asset = await hosted(`/api/files/${siteId}/assets`, "user_owner", {
      method: "POST",
      headers: { "content-type": "multipart/form-data; boundary=----files" },
      body: [
        "------files",
        'Content-Disposition: form-data; name="file"; filename="extra.html"',
        "Content-Type: text/html",
        "",
        "<p>ok</p>",
        "------files--",
        "",
      ].join("\r\n"),
    });
    expect(asset.status).toBe(200);

    const upload = await hosted("/api/files/upload?name=archive.bin", "user_owner", {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: "owner-bytes",
    });
    expect(upload.status).toBe(200);

    const note = await hosted("/api/files", "user_owner", {
      method: "POST",
      body: { name: "Owner note", kind: "notes" },
    });
    const noteId = (note.json as { id: string }).id;
    const gif = await hosted(`/api/files/${noteId}/attachments?name=anim.gif`, "user_owner", {
      method: "POST",
      headers: { "content-type": "image/gif" },
      body: gifBuf,
    });
    expect(gif.status).toBe(200);

    const ownerMarkdown = await hosted(`/api/files/${noteId}`, "user_owner", {
      method: "PUT",
      body: notesBlob("<!doctype html><html><body>owner</body></html>"),
    });
    expect(ownerMarkdown.status).toBe(200);
  });

  it("keeps generic uploads and HTML sites for self-hosted users", async () => {
    const cookie = await loginSelfHosted();
    const me = await selfHosted("/api/me", cookie);
    expect(me.json).toMatchObject({
      isAdmin: true,
      capabilities: { htmlSites: true, genericUploads: true },
    });

    const site = await selfHosted("/api/files", cookie, {
      method: "POST",
      body: { name: "Local site", kind: "static-site" },
    });
    expect(site.status).toBe(200);

    const upload = await selfHosted("/api/files/upload?name=local.bin", cookie, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: "local-bytes",
    });
    expect(upload.status).toBe(200);

    const note = await selfHosted("/api/files", cookie, {
      method: "POST",
      body: { name: "Local note", kind: "notes" },
    });
    const noteId = (note.json as { id: string }).id;
    const gif = await selfHosted(`/api/files/${noteId}/attachments?name=anim.gif`, cookie, {
      method: "POST",
      headers: { "content-type": "image/gif" },
      body: gifBuf,
    });
    expect(gif.status).toBe(200);

    const localMarkdown = await selfHosted(`/api/files/${noteId}`, cookie, {
      method: "PUT",
      body: notesBlob("<!doctype html><html><body>local</body></html>"),
    });
    expect(localMarkdown.status).toBe(200);
  });
});
