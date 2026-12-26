import { execFileSync } from "node:child_process";
import { createSign, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type Unstable_DevWorker, unstable_dev } from "wrangler";

// Worker HTTP acceptance for Owner HTML sites and generic files (T06, T07, T12–T15).
// Disposable D1/R2 and a local Clerk mock. Tokens are minted locally.

const ROOT = process.cwd();
const WRANGLER_BIN = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const WRANGLER_CONFIG = path.join(ROOT, "wrangler.toml");

const SESSION_SECRET = "hosted-owner-sites-session-secret-0123456789ab";
const CLERK_SECRET = "sk_test_hosted_owner_sites_fixture_not_a_real_secret";
const CLERK_PUBLISHABLE = "pk_test_hosted_owner_sites_fixture";
const ISSUER = "https://clerk.hosted-owner-sites.test";
const OWNER_GITHUB_ID = "9401";
const ADMIN_EMAIL = "admin@owner-sites-self-hosted.test";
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
  owner: "user-owner-sites",
  alice: "user-alice-sites",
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
  const args = [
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
  ];
  // Local Wrangler can contend with the running test Worker during D1 startup.
  for (let attempt = 0; ; attempt++) {
    try {
      runWrangler(args);
      return;
    } catch (error) {
      if (attempt >= 2 || !/SQLITE_BUSY|database is locked/.test(String(error))) throw error;
    }
  }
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

function multipart(files: Array<{ name: string; type: string; body: string | Buffer }>): {
  headers: Record<string, string>;
  body: Buffer;
} {
  const boundary = "----notable29assets";
  const chunks: Buffer[] = [];
  for (const file of files) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`,
      ),
    );
    chunks.push(Buffer.isBuffer(file.body) ? file.body : Buffer.from(file.body));
    chunks.push(Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    body: Buffer.concat(chunks),
  };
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

async function createOwnerSite(name: string): Promise<string> {
  const created = await hosted("/api/files", "user_owner", {
    method: "POST",
    body: { name, kind: "static-site" },
  });
  expect(created.status).toBe(200);
  const id = (created.json as { id: string }).id;
  const assets = multipart([
    {
      name: "index.html",
      type: "text/html",
      body: `<!doctype html><html><head><link rel="stylesheet" href="css/site.css"><title>${name}</title></head><body><h1>${name}</h1><img src="img/dot.png" alt="dot"><script src="js/app.js"></script></body></html>`,
    },
    { name: "css/site.css", type: "text/css", body: "h1{color:#123456}" },
    { name: "js/app.js", type: "text/javascript", body: "window.siteReady=true;" },
    { name: "img/dot.png", type: "image/png", body: PNG },
  ]);
  const uploaded = await hosted(`/api/files/${id}/assets`, "user_owner", {
    method: "POST",
    headers: assets.headers,
    body: assets.body,
  });
  expect(uploaded.status).toBe(200);
  return id;
}

async function createOwnerFile(
  name: string,
  mime: string,
  bytes: Buffer | string,
): Promise<string> {
  const uploaded = await hosted(
    `/api/files/upload?name=${encodeURIComponent(name)}`,
    "user_owner",
    {
      method: "POST",
      headers: { "content-type": mime },
      body: bytes,
    },
  );
  expect(uploaded.status).toBe(200);
  return (uploaded.json as { id: string }).id;
}

function seedMemberSite(fileId: string): void {
  const ts = Date.now();
  sql(
    `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES ('${fileId}', '${ids.alice}', NULL, 'Member site', 'static-site', 1, 20, NULL, 0, 0, ${ts}, ${ts}, NULL, NULL, NULL)`,
  );
  putR2(
    `scenes/${fileId}.json`,
    Buffer.from(
      JSON.stringify({
        kind: "static-site",
        entry: "index.html",
        assets: [{ path: "index.html", size: 20, contentType: "text/html" }],
      }),
    ),
  );
  putR2(`static-sites/${fileId}/index.html`, Buffer.from("<!doctype html><title>x</title>"));
}

function seedMemberFile(fileId: string): void {
  const ts = Date.now();
  sql(
    `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES ('${fileId}', '${ids.alice}', NULL, 'Member file', 'file', 1, 5, 'text/plain', 0, 0, ${ts}, ${ts}, NULL, NULL, NULL)`,
  );
  putR2(`scenes/${fileId}.json`, Buffer.from("hello"));
}

function renderLocation(result: HttpResult): string {
  const location = String(result.headers.location ?? "");
  expect(result.status).toBe(302);
  expect(location).toMatch(/^\/public-sites\//);
  return location;
}

beforeAll(async () => {
  tempRoot = mkdtempSync(path.join(tmpdir(), "notable-hosted-owner-sites-"));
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
    githubLogin: "alice-sites",
  });

  seedUser(ids.owner, "owner@hosted-owner-sites.test", true);
  seedUser(ids.alice, "alice@hosted-owner-sites.test", false);
  seedIdentity(ids.owner, "user_owner", OWNER_GITHUB_ID, "satryaputra");
  seedIdentity(ids.alice, "user_alice", "2401", "alice-sites");
  const claimedAt = Date.now();
  sql(
    `INSERT INTO hosted_reserved_names (name, user_id, created_at) VALUES ('satryaputra', '${ids.owner}', ${claimedAt})`,
  );
  sql(
    `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('alice-sites', '${ids.alice}', NULL, ${claimedAt})`,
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

describe("Owner HTML site and generic file publication", () => {
  it("lets the verified Owner publish an HTML site and a generic file with the same slug rules", async () => {
    const siteId = await createOwnerSite("Launch Site");
    const published = await hosted(`/api/files/${siteId}/publication`, "user_owner", {
      method: "PUT",
      body: { allowDownload: true },
    });
    expect(published.status).toBe(200);
    expect(published.json).toMatchObject({
      access: "public",
      publication: { slug: "launch-site", canonicalPath: "/satryaputra/launch-site" },
    });

    const fileId = await createOwnerFile("notes.txt", "text/plain", "hello public file");
    const publishedFile = await hosted(`/api/files/${fileId}/publication`, "user_owner", {
      method: "PUT",
      body: {},
    });
    expect(publishedFile.status).toBe(200);
    expect(publishedFile.json).toMatchObject({
      access: "public",
      publication: { slug: "notes-txt", canonicalPath: "/satryaputra/notes-txt" },
    });

    const listed = await hosted("/api/publications", "user_owner");
    expect(listed.status).toBe(200);
    expect(listed.json).toMatchObject({
      publications: expect.arrayContaining([
        expect.objectContaining({ id: siteId, slug: "launch-site", kind: "static-site" }),
        expect.objectContaining({ id: fileId, slug: "notes-txt", kind: "file" }),
      ]),
    });

    const profile = await guest("/api/public/satryaputra");
    expect(profile.status).toBe(200);
    expect(profile.json).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ slug: "launch-site", kind: "static-site" }),
        expect.objectContaining({ slug: "notes-txt", kind: "file" }),
      ]),
    });
  });

  it("lists many Owner HTML sites and generic files on one public profile", async () => {
    const before = await guest("/api/public/satryaputra");
    expect(before.status).toBe(200);
    const existing = (before.json as { items: Array<{ slug: string; kind: string }> }).items;
    const ts = Date.now();
    const countPerKind = 20;
    const fileRows: string[] = [];
    const publicationRows: string[] = [];
    const expectedSlugs = existing.map((item) => item.slug);

    for (let index = 0; index < countPerKind; index += 1) {
      const siteId = `owner-profile-site-${index}`;
      const fileId = `owner-profile-file-${index}`;
      const siteSlug = `owner-profile-site-${index}`;
      const fileSlug = `owner-profile-file-${index}`;
      fileRows.push(
        `('${siteId}', '${ids.owner}', NULL, 'Owner site ${index}', 'static-site', 1, 0, NULL, 0, 0, ${ts}, ${ts}, NULL, NULL, NULL)`,
        `('${fileId}', '${ids.owner}', NULL, 'Owner file ${index}', 'file', 1, 0, 'text/plain', 0, 0, ${ts}, ${ts}, NULL, NULL, NULL)`,
      );
      publicationRows.push(
        `('pub-${siteId}', '${ids.owner}', 'file', '${siteId}', '${siteSlug}', 1, 'direct', NULL, NULL, ${ts}, ${ts})`,
        `('pub-${fileId}', '${ids.owner}', 'file', '${fileId}', '${fileSlug}', 1, 'direct', NULL, NULL, ${ts}, ${ts})`,
      );
      expectedSlugs.push(siteSlug, fileSlug);
    }

    sql(
      `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES ${fileRows.join(",")}`,
    );
    sql(
      `INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, allow_download, source, public_pin, public_position, created_at, updated_at) VALUES ${publicationRows.join(",")}`,
    );

    const profile = await guest("/api/public/satryaputra");
    expect(profile.status).toBe(200);
    const items = (profile.json as { items: Array<{ slug: string; kind: string }> }).items;
    expect(items).toHaveLength(existing.length + countPerKind * 2);
    expect(items.map((item) => item.slug).sort()).toEqual(expectedSlugs.sort());
    for (const kind of ["static-site", "file"]) {
      expect(items.filter((item) => item.kind === kind)).toHaveLength(
        existing.filter((item) => item.kind === kind).length + countPerKind,
      );
    }
  });

  it("rejects regular members publishing HTML sites or generic files directly", async () => {
    seedMemberSite("member-site-direct");
    seedMemberFile("member-file-direct");
    const site = await hosted("/api/files/member-site-direct/publication", "user_alice", {
      method: "PUT",
      body: {},
    });
    expect(site.status).toBe(403);
    const file = await hosted("/api/files/member-file-direct/publication", "user_alice", {
      method: "PUT",
      body: {},
    });
    expect(file.status).toBe(403);

    const note = await hosted("/api/files", "user_alice", {
      method: "POST",
      body: { name: "Alice note", kind: "notes" },
    });
    expect(note.status).toBe(200);
    const noteId = (note.json as { id: string }).id;
    const publishedNote = await hosted(`/api/files/${noteId}/publication`, "user_alice", {
      method: "PUT",
      body: {},
    });
    expect(publishedNote.status).toBe(200);

    for (const kind of ["excalidraw", "drawio"] as const) {
      const canvas = await hosted("/api/files", "user_alice", {
        method: "POST",
        body: { name: `Alice ${kind}`, kind },
      });
      expect(canvas.status).toBe(200);
      const canvasId = (canvas.json as { id: string }).id;
      const publication = await hosted(`/api/files/${canvasId}/publication`, "user_alice", {
        method: "PUT",
        body: {},
      });
      expect(publication.status).toBe(200);
    }
    const profile = await guest("/api/public/alice-sites");
    expect(profile.status).toBe(200);
    const canvasKinds = (profile.json as { items: Array<{ kind: string }> }).items.map(
      (item) => item.kind,
    );
    expect(canvasKinds).toContain("excalidraw");
    expect(canvasKinds).toContain("drawio");
  });

  it("hides a member HTML site or generic file even if a publication row exists", async () => {
    seedMemberSite("member-site-listed");
    seedMemberFile("member-file-listed");
    const ts = Date.now();
    sql(
      `INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, allow_download, source, public_pin, public_position, created_at, updated_at) VALUES ('pub-member-site', '${ids.alice}', 'file', 'member-site-listed', 'member-site', 1, 'direct', NULL, NULL, ${ts}, ${ts})`,
    );
    sql(
      `INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, allow_download, source, public_pin, public_position, created_at, updated_at) VALUES ('pub-member-file', '${ids.alice}', 'file', 'member-file-listed', 'member-file', 1, 'direct', NULL, NULL, ${ts}, ${ts})`,
    );
    expect((await guest("/alice-sites/member-site")).status).toBe(404);
    expect((await guest("/alice-sites/member-file")).status).toBe(404);
    expect((await guest("/api/public/alice-sites/items/member-site")).status).toBe(404);
    expect((await guest("/api/public/alice-sites/items/member-file")).status).toBe(404);
    const profile = await guest("/api/public/alice-sites");
    const items = ((profile.json as { items?: Array<{ slug: string }> }).items ?? []).map(
      (item) => item.slug,
    );
    expect(items).not.toContain("member-site");
    expect(items).not.toContain("member-file");
  });

  it("refuses a collection publication that would expose a member HTML site", async () => {
    seedMemberSite("member-site-folder");
    const ts = Date.now();
    sql(
      `INSERT INTO folders (id, owner, parent_id, name, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES ('member-folder-sites', '${ids.alice}', NULL, 'Member folder', ${ts}, ${ts}, NULL, NULL, NULL)`,
    );
    sql(`UPDATE files SET folder_id = 'member-folder-sites' WHERE id = 'member-site-folder'`);
    sql(
      `INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, allow_download, source, public_pin, public_position, created_at, updated_at) VALUES ('pub-member-folder', '${ids.alice}', 'folder', 'member-folder-sites', 'member-folder', 1, 'direct', NULL, NULL, ${ts}, ${ts})`,
    );
    sql(
      `INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, allow_download, source, public_pin, public_position, created_at, updated_at) VALUES ('pub-member-folder-site', '${ids.alice}', 'file', 'member-site-folder', 'member-folder-site', 1, 'inherited', NULL, NULL, ${ts}, ${ts})`,
    );
    expect((await guest("/alice-sites/member-folder-site")).status).toBe(404);
    expect((await guest("/api/public/alice-sites/items/member-folder-site")).status).toBe(404);
  });
});

describe("Published HTML site isolated rendering", () => {
  it("opens the site itself with nested relative assets and no workspace chrome", async () => {
    const siteId = await createOwnerSite("Nested Assets");
    await hosted(`/api/files/${siteId}/publication`, "user_owner", { method: "PUT", body: {} });

    const opened = await guest("/satryaputra/nested-assets");
    const location = renderLocation(opened);
    const html = await guest(location);
    expect(html.status).toBe(200);
    expect(html.body).toContain("<h1>Nested Assets</h1>");
    expect(html.body).not.toContain("Try free");
    expect(html.body).not.toContain("Copy link");
    expect(html.body).not.toContain("Dashboard");
    expect(String(html.headers["cache-control"] ?? "")).toContain("no-store");
    expect(String(html.headers["content-security-policy"] ?? "")).toContain("sandbox");
    expect(String(html.headers["content-security-policy"] ?? "")).not.toContain(
      "allow-same-origin",
    );

    const prefix = location.replace(/index\.html$/, "");
    const css = await guest(`${prefix}css/site.css`);
    expect(css.status).toBe(200);
    expect(css.body).toContain("h1{color:#123456}");
    const js = await guest(`${prefix}js/app.js`);
    expect(js.status).toBe(200);
    expect(js.body).toContain("window.siteReady");
    const img = await guest(`${prefix}img/dot.png`);
    expect(img.status).toBe(200);

    const json = await guest("/api/public/satryaputra/items/nested-assets");
    expect(json.status).toBe(200);
    expect(json.json).toMatchObject({ kind: "static-site", slug: "nested-assets" });
    expect(JSON.stringify(json.json)).not.toContain(siteId);
  });

  it("stops serving saved site asset addresses after withdrawal, trash, or suspension", async () => {
    const siteId = await createOwnerSite("Withdraw Site");
    await hosted(`/api/files/${siteId}/publication`, "user_owner", { method: "PUT", body: {} });
    const opened = await guest("/satryaputra/withdraw-site");
    const location = renderLocation(opened);
    expect((await guest(location)).status).toBe(200);

    const withdrawn = await hosted(`/api/files/${siteId}/publication`, "user_owner", {
      method: "DELETE",
    });
    expect(withdrawn.status).toBe(200);
    const afterWithdraw = await guest("/satryaputra/withdraw-site");
    expect(afterWithdraw.status).toBe(404);
    expect(afterWithdraw.body).toContain(UNAVAILABLE);
    expect(afterWithdraw.headers.location).toBeUndefined();
    expect((await guest(location)).status).toBe(404);

    await hosted(`/api/files/${siteId}/publication`, "user_owner", { method: "PUT", body: {} });
    const live = renderLocation(await guest("/satryaputra/withdraw-site"));
    expect((await guest(live)).status).toBe(200);
    sql(`UPDATE files SET deleted_at = ${Date.now()} WHERE id = '${siteId}'`);
    expect((await guest("/satryaputra/withdraw-site")).status).toBe(404);
    expect((await guest(live)).status).toBe(404);
    sql(`UPDATE files SET deleted_at = NULL WHERE id = '${siteId}'`);

    const restored = renderLocation(await guest("/satryaputra/withdraw-site"));
    expect((await guest(restored)).status).toBe(200);
    sql(`UPDATE users SET disabled = 1 WHERE id = '${ids.owner}'`);
    expect((await guest("/satryaputra/withdraw-site")).status).toBe(404);
    expect((await guest(restored)).status).toBe(404);
    sql(`UPDATE users SET disabled = 0 WHERE id = '${ids.owner}'`);
  });
});

describe("Published generic file preview and downloads", () => {
  it("keeps a supported preview usable and rechecks download permission", async () => {
    const fileId = await createOwnerFile("diagram.png", "image/png", PNG);
    await hosted(`/api/files/${fileId}/publication`, "user_owner", {
      method: "PUT",
      body: { allowDownload: true },
    });

    const page = await guest("/satryaputra/diagram-png");
    expect(page.status).toBe(200);
    expect(page.body).toContain("diagram.png");
    expect(page.body).not.toContain("Try free");
    expect(page.body).toContain("/api/public/satryaputra/files/diagram-png/raw");

    const json = await guest("/api/public/satryaputra/items/diagram-png");
    expect(json.status).toBe(200);
    expect(json.json).toMatchObject({
      kind: "file",
      mime: "image/png",
      allowDownload: true,
    });

    const raw = await guest("/api/public/satryaputra/files/diagram-png/raw");
    expect(raw.status).toBe(200);
    expect(String(raw.headers["cache-control"] ?? "")).toMatch(/no-store|no-cache|must-revalidate/);

    const download = await guest("/api/public/satryaputra/files/diagram-png/download");
    expect(download.status).toBe(200);

    await hosted(`/api/files/${fileId}/publication`, "user_owner", {
      method: "PATCH",
      body: { allowDownload: false },
    });
    expect((await guest("/api/public/satryaputra/files/diagram-png/raw")).status).toBe(200);
    expect((await guest("/api/public/satryaputra/files/diagram-png/download")).status).toBe(403);
    expect((await guest("/satryaputra/diagram-png")).status).toBe(200);

    await hosted(`/api/files/${fileId}/shares`, "user_owner", { method: "DELETE" });
    expect((await guest("/satryaputra/diagram-png")).status).toBe(404);
    expect((await guest("/api/public/satryaputra/files/diagram-png/raw")).status).toBe(404);
  });
});

describe("Published site and file asset lifecycle", () => {
  async function signedPath(fileId: string, slug: string, expiresAt: number, asset: string) {
    const { createHmac } = await import("node:crypto");
    const mac = createHmac("sha256", SESSION_SECRET)
      .update(`public|satryaputra|${slug}|${fileId}|${expiresAt}`)
      .digest("base64url");
    return `/public-sites/satryaputra/${slug}/${mac}.${expiresAt}/${asset}`;
  }

  it("serves module assets to the isolated site and rejects expired or mismatched signatures", async () => {
    const siteId = await createOwnerSite("Signed Lifecycle");
    const otherId = await createOwnerSite("Other Lifecycle");
    for (const id of [siteId, otherId]) {
      expect(
        (await hosted(`/api/files/${id}/publication`, "user_owner", { method: "PUT", body: {} }))
          .status,
      ).toBe(200);
    }
    const location = renderLocation(await guest("/satryaputra/signed-lifecycle"));
    const prefix = location.replace(/index\.html$/, "");
    const moduleAsset = await guest(`${prefix}js/app.js`, { headers: { origin: "null" } });
    expect(moduleAsset.status).toBe(200);
    expect(moduleAsset.headers["access-control-allow-origin"]).toBe("*");
    expect(moduleAsset.headers["access-control-allow-credentials"]).toBeUndefined();
    expect(moduleAsset.headers["set-cookie"]).toBeUndefined();

    const expired = await signedPath(siteId, "signed-lifecycle", Date.now() - 1000, "css/site.css");
    const expiredResponse = await guest(expired);
    expect(expiredResponse.status).toBe(404);
    expect(expiredResponse.headers["cache-control"]).toContain("no-store");
    expect(expiredResponse.body).not.toContain("#123456");

    const other = renderLocation(await guest("/satryaputra/other-lifecycle"));
    const otherPrefix = other.replace(/index\.html$/, "");
    const signature = prefix.split("/")[4];
    const crossed = otherPrefix.split("/");
    crossed[4] = signature ?? "";
    expect((await guest(`${crossed.join("/")}css/site.css`)).status).toBe(404);

    const fresh = renderLocation(await guest("/satryaputra/signed-lifecycle"));
    expect((await guest(fresh)).status).toBe(200);
  });

  it("invalidates saved site and file addresses after slug changes and permanent deletion", async () => {
    const siteId = await createOwnerSite("Changing Lifecycle");
    const fileId = await createOwnerFile("lifecycle.txt", "text/plain", "lifecycle file bytes");
    for (const id of [siteId, fileId]) {
      expect(
        (
          await hosted(`/api/files/${id}/publication`, "user_owner", {
            method: "PUT",
            body: { allowDownload: true },
          })
        ).status,
      ).toBe(200);
    }
    const original = renderLocation(await guest("/satryaputra/changing-lifecycle"));
    const originalAssets = [
      original,
      original.replace(/index\.html$/, "css/site.css"),
      original.replace(/index\.html$/, "img/dot.png"),
    ];
    const initial = await guest(originalAssets[1] ?? "");
    expect(initial.status).toBe(200);
    const conditional = {
      headers: { "if-none-match": String(initial.headers.etag ?? "*") },
    };

    const renamed = await hosted(`/api/files/${siteId}/publication`, "user_owner", {
      method: "PATCH",
      body: { slug: "renamed-lifecycle", confirm: true },
    });
    expect(renamed.status).toBe(200);
    expect((await guest("/satryaputra/changing-lifecycle")).status).toBe(404);
    for (const asset of originalAssets) {
      const response = await guest(asset, conditional);
      expect(response.status).toBe(404);
      expect(response.headers["cache-control"]).toContain("no-store");
    }

    const current = renderLocation(await guest("/satryaputra/renamed-lifecycle"));
    const currentAssets = [
      current,
      current.replace(/index\.html$/, "css/site.css"),
      current.replace(/index\.html$/, "js/app.js"),
      current.replace(/index\.html$/, "img/dot.png"),
    ];
    for (const asset of currentAssets) expect((await guest(asset)).status).toBe(200);

    const fileAssets = [
      "/api/public/satryaputra/files/lifecycle-txt/raw",
      "/api/public/satryaputra/files/lifecycle-txt/download",
    ];
    for (const asset of fileAssets) {
      const response = await guest(asset);
      expect(response.status).toBe(200);
      expect(response.body).toBe("lifecycle file bytes");
      expect(response.headers["x-file-id"]).toBeUndefined();
    }

    try {
      sql(`UPDATE users SET disabled = 1 WHERE id = '${ids.owner}'`);
      for (const asset of [...currentAssets, ...fileAssets]) {
        const response = await guest(asset, { headers: { range: "bytes=0-3" } });
        expect(response.status).toBe(404);
        expect(response.body).not.toContain("lifecycle file bytes");
      }
    } finally {
      sql(`UPDATE users SET disabled = 0 WHERE id = '${ids.owner}'`);
    }

    sql(`UPDATE files SET deleted_at = ${Date.now()} WHERE id = '${fileId}'`);
    for (const asset of fileAssets) expect((await guest(asset)).status).toBe(404);
    sql(`UPDATE files SET deleted_at = NULL WHERE id = '${fileId}'`);
    for (const asset of fileAssets) expect((await guest(asset)).status).toBe(200);

    sql(`DELETE FROM files WHERE id IN ('${siteId}', '${fileId}')`);
    for (const asset of [...currentAssets, ...fileAssets]) {
      const response = await guest(asset, conditional);
      expect(response.status).toBe(404);
      expect(response.body).not.toContain("Changing Lifecycle");
      expect(response.body).not.toContain("lifecycle file bytes");
    }
    expect((await guest("/satryaputra/renamed-lifecycle")).status).toBe(404);
    expect((await guest("/satryaputra/lifecycle-txt")).status).toBe(404);
  });

  it("publishes and withdraws an Owner folder over HTTP with nested site and file assets", async () => {
    const siteId = await createOwnerSite("Collection Lifecycle");
    const fileId = await createOwnerFile("collection-file.txt", "text/plain", "collection bytes");
    const folder = await hosted("/api/folders", "user_owner", {
      method: "POST",
      body: { name: "Owner folder" },
    });
    expect(folder.status).toBe(200);
    const folderId = (folder.json as { id: string }).id;

    const moved = await hosted("/api/items/move", "user_owner", {
      method: "POST",
      body: {
        items: [
          { type: "file", id: siteId },
          { type: "file", id: fileId },
        ],
        targetFolderId: folderId,
      },
    });
    expect(moved.status).toBe(200);

    const preview = await hosted(`/api/folders/${folderId}/publication`, "user_owner");
    expect(preview.status).toBe(200);
    expect(preview.json).toMatchObject({ confirmRequired: true, descendantFiles: 2 });

    const published = await hosted(`/api/folders/${folderId}/publication`, "user_owner", {
      method: "PUT",
      body: { confirm: true, allowDownload: true, slug: "owner-folder-lifecycle" },
    });
    expect(published.status).toBe(200);
    expect(published.json).toMatchObject({
      access: "public",
      publication: { slug: "owner-folder-lifecycle" },
    });

    const folderPage = await guest("/api/public/satryaputra/items/owner-folder-lifecycle");
    expect(folderPage.status).toBe(200);
    const folderJson = folderPage.json as {
      type: string;
      items: Array<{ kind: string; slug: string; itemCount: number | null }>;
    };
    expect(folderJson.type).toBe("folder");
    expect(folderJson.items).toHaveLength(2);
    const siteChild = folderJson.items.find((item) => item.kind === "static-site");
    const fileChild = folderJson.items.find((item) => item.kind === "file");
    expect(siteChild).toBeTruthy();
    expect(fileChild).toBeTruthy();

    const location = renderLocation(await guest(`/satryaputra/${siteChild?.slug}`));
    const assets = [
      location,
      location.replace(/index\.html$/, "css/site.css"),
      location.replace(/index\.html$/, "js/app.js"),
      location.replace(/index\.html$/, "img/dot.png"),
      `/api/public/satryaputra/files/${fileChild?.slug}/raw`,
      `/api/public/satryaputra/files/${fileChild?.slug}/download`,
    ];
    for (const asset of assets) {
      const response = await guest(asset);
      expect(response.status).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
    }

    const folderHtml = await guest("/satryaputra/owner-folder-lifecycle");
    expect(folderHtml.status).toBe(200);
    expect(folderHtml.body).toContain("Collection Lifecycle");
    expect(folderHtml.body).toContain("collection-file.txt");
    expect(folderHtml.body).toContain('aria-label="List view"');
    expect(folderHtml.body).not.toContain('aria-label="Try Notable"');
    expect((await guest("/satryaputra/owner-folder-lifecycle?view=list")).body).toContain(
      '<table class="list">',
    );

    const withdrawn = await hosted(`/api/folders/${folderId}/publication`, "user_owner", {
      method: "DELETE",
    });
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.json).toMatchObject({ ok: true, access: "private" });

    for (const asset of [
      "/satryaputra/owner-folder-lifecycle",
      `/satryaputra/${siteChild?.slug}`,
      `/api/public/satryaputra/items/${siteChild?.slug}`,
      `/api/public/satryaputra/files/${fileChild?.slug}/raw`,
      location,
      location.replace(/index\.html$/, "css/site.css"),
    ]) {
      const response = await guest(asset, { headers: { "if-none-match": 'W/"old"' } });
      expect(response.status).toBe(404);
      expect(response.body).not.toContain("Collection Lifecycle");
      expect(response.body).not.toContain("collection bytes");
    }
  });
});

describe("self-hosted site and file sharing stay available", () => {
  it("keeps self-hosted HTML site and generic file share rendering without Public publication", async () => {
    if (!selfHostedWorker) throw new Error("self-hosted worker missing");
    const login = await request(selfHostedWorker, "/api/auth/login", {
      method: "POST",
      body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    expect(login.status).toBe(200);
    const cookie = String(login.headers["set-cookie"] ?? "").split(";")[0] ?? "";

    const site = await request(selfHostedWorker, "/api/files", {
      method: "POST",
      cookie,
      body: { name: "Local site", kind: "static-site" },
    });
    expect(site.status).toBe(200);
    const siteId = (site.json as { id: string }).id;
    const assets = multipart([
      {
        name: "index.html",
        type: "text/html",
        body: "<!doctype html><title>Local site</title><p>self-hosted site</p>",
      },
    ]);
    const uploadedAssets = await request(selfHostedWorker, `/api/files/${siteId}/assets`, {
      method: "POST",
      cookie,
      headers: assets.headers,
      body: assets.body,
    });
    expect(uploadedAssets.status).toBe(200);

    const published = await request(selfHostedWorker, `/api/files/${siteId}/publication`, {
      method: "PUT",
      cookie,
      body: {},
    });
    expect(published.status).toBe(404);

    const shared = await request(selfHostedWorker, `/api/files/${siteId}/shares`, {
      method: "POST",
      cookie,
      body: { allowDownload: true },
    });
    expect(shared.status).toBe(200);
    const token = (shared.json as { token: string }).token;
    const session = await request(selfHostedWorker, `/api/share/${token}/render-session`, {
      method: "POST",
      body: {},
    });
    expect(session.status).toBe(200);
    const prefix = (session.json as { prefix: string }).prefix;
    const rendered = await request(selfHostedWorker, `${prefix}index.html`);
    expect(rendered.status).toBe(200);
    expect(rendered.body).toContain("self-hosted site");

    const file = await request(selfHostedWorker, "/api/files/upload?name=local.txt", {
      method: "POST",
      cookie,
      headers: { "content-type": "text/plain" },
      body: "local-bytes",
    });
    expect(file.status).toBe(200);
    const fileId = (file.json as { id: string }).id;
    const fileShare = await request(selfHostedWorker, `/api/files/${fileId}/shares`, {
      method: "POST",
      cookie,
      body: { allowDownload: true },
    });
    expect(fileShare.status).toBe(200);
    const fileToken = (fileShare.json as { token: string }).token;
    const raw = await request(selfHostedWorker, `/api/share/${fileToken}/raw`);
    expect(raw.status).toBe(200);
    expect(raw.body).toContain("local-bytes");
  });
});
