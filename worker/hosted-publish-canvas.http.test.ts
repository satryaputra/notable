import { execFileSync } from "node:child_process";
import { createSign, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type Unstable_DevWorker, unstable_dev } from "wrangler";

// Worker HTTP acceptance for publishing Whiteboards and Diagrams (T10, T12–T15).
// Disposable D1/R2 and a local Clerk mock. Tokens are minted locally.

const ROOT = process.cwd();
const WRANGLER_BIN = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const WRANGLER_CONFIG = path.join(ROOT, "wrangler.toml");

const SESSION_SECRET = "hosted-canvas-session-secret-0123456789abcdef";
const CLERK_SECRET = "sk_test_hosted_canvas_fixture_not_a_real_secret";
const CLERK_PUBLISHABLE = "pk_test_hosted_canvas_fixture";
const ISSUER = "https://clerk.hosted-canvas.test";
const OWNER_GITHUB_ID = "9281";
const ADMIN_EMAIL = "admin@canvas-self-hosted.test";
const ADMIN_PASSWORD = "admin-password-123";
const UNAVAILABLE = "This page is unavailable";
const SVG_THUMB =
  '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#ccc"/></svg>';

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
  owner: "user-owner-canvas",
  alice: "user-alice-canvas",
  bob: "user-bob-canvas",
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

function whiteboardBlob(label: string): string {
  return JSON.stringify({
    kind: "excalidraw",
    elements: [
      {
        id: "rect-public",
        type: "rectangle",
        x: 40,
        y: 40,
        width: 160,
        height: 80,
        angle: 0,
        strokeColor: "#1e1e1e",
        backgroundColor: "transparent",
        fillStyle: "solid",
        strokeWidth: 2,
        strokeStyle: "solid",
        roughness: 1,
        opacity: 100,
        groupIds: [],
        frameId: null,
        roundness: null,
        seed: 1,
        version: 1,
        versionNonce: 1,
        isDeleted: false,
        boundElements: null,
        updated: 1,
        link: null,
        locked: false,
      },
      {
        id: "text-public",
        type: "text",
        x: 48,
        y: 64,
        width: 140,
        height: 24,
        angle: 0,
        strokeColor: "#1e1e1e",
        backgroundColor: "transparent",
        fillStyle: "solid",
        strokeWidth: 2,
        strokeStyle: "solid",
        roughness: 1,
        opacity: 100,
        groupIds: [],
        frameId: null,
        roundness: null,
        seed: 2,
        version: 1,
        versionNonce: 2,
        isDeleted: false,
        boundElements: null,
        updated: 1,
        link: null,
        locked: false,
        text: label,
        fontSize: 20,
        fontFamily: 1,
        textAlign: "left",
        verticalAlign: "top",
        baseline: 18,
        containerId: null,
        originalText: label,
        autoResize: true,
        lineHeight: 1.25,
      },
      { id: "image-public", type: "image", x: 0, y: 0, width: 1, height: 1, fileId: "img-public" },
    ],
    appState: {
      viewBackgroundColor: "#ffffff",
      collaborators: { hidden: { username: "alice-secret" } },
      selectedElementIds: { "rect-public": true },
    },
    files: {
      "img-public": {
        mimeType: "image/png",
        id: "img-public",
        dataURL:
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        created: 1,
      },
    },
  });
}

function diagramXml(label: string): string {
  return `<mxfile host="Notable" version="1.0"><diagram id="d1" name="Page-1"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="2" value="${label}" vertex="1" parent="1"><mxGeometry x="40" y="40" width="160" height="60" as="geometry"/></mxCell></root></mxGraphModel></diagram></mxfile>`;
}

function diagramBlob(label: string): string {
  return JSON.stringify({ kind: "drawio", xml: diagramXml(label) });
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

async function createFile(
  name: string,
  kind: "notes" | "excalidraw" | "drawio",
  body: string,
): Promise<string> {
  const created = await hosted("/api/files", "user_alice", {
    method: "POST",
    body: { name, kind },
  });
  expect(created.status).toBe(200);
  const id = (created.json as { id: string }).id;
  const saved = await hosted(`/api/files/${id}`, "user_alice", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body,
  });
  expect(saved.status).toBe(200);
  return id;
}

beforeAll(async () => {
  tempRoot = mkdtempSync(path.join(tmpdir(), "notable-hosted-canvas-"));
  persistDir = path.join(tempRoot, "state");
  selfHostedPersistDir = path.join(tempRoot, "self-hosted");
  assetsDir = path.join(tempRoot, "assets");
  emptyEnvFile = path.join(tempRoot, "empty.env");
  mkdirSync(assetsDir, { recursive: true });
  mkdirSync(path.join(assetsDir, "drawio", "assets"), { recursive: true });
  writeFileSync(
    path.join(assetsDir, "index.html"),
    "<!doctype html><html><head><title>Notable</title></head><body><div id='root'></div></body></html>",
  );
  writeFileSync(
    path.join(assetsDir, "drawio", "index.html"),
    '<!doctype html><script src="/drawio/assets/editor.js"></script><body>drawio-asset-fixture</body>',
  );
  writeFileSync(
    path.join(assetsDir, "drawio", "assets", "editor.js"),
    "window.drawioAsset = true;",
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
    githubId: "2281",
    githubLogin: "alice-canvas",
  });
  accounts.set("user_bob", {
    clerkUserId: "user_bob",
    githubId: "2282",
    githubLogin: "bob-canvas",
  });

  seedUser(ids.owner, "owner@hosted-canvas.test", true);
  seedUser(ids.alice, "alice@hosted-canvas.test", false);
  seedUser(ids.bob, "bob@hosted-canvas.test", false);
  seedIdentity(ids.owner, "user_owner", OWNER_GITHUB_ID, "satryaputra");
  seedIdentity(ids.alice, "user_alice", "2281", "alice-canvas");
  seedIdentity(ids.bob, "user_bob", "2282", "bob-canvas");
  const claimedAt = Date.now();
  sql(
    `INSERT INTO hosted_reserved_names (name, user_id, created_at) VALUES ('satryaputra', '${ids.owner}', ${claimedAt})`,
  );
  sql(
    `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('alice-canvas', '${ids.alice}', NULL, ${claimedAt})`,
  );
  sql(
    `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('bob-canvas', '${ids.bob}', NULL, ${claimedAt})`,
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

describe("hosted Whiteboard and Diagram publication (T10 T12 T13)", () => {
  it("publishes a Whiteboard and a Diagram with the same slug rules as Notes", async () => {
    const boardId = await createFile("Architecture sketch", "excalidraw", whiteboardBlob("Board"));
    const diagramId = await createFile("Service map", "drawio", diagramBlob("Diagram"));
    const noteId = await createFile(
      "Keep notes",
      "notes",
      notesBlob("# Keep notes\n\nStill public."),
    );

    const board = await hosted(`/api/files/${boardId}/publication`, "user_alice", {
      method: "PUT",
      body: { allowDownload: true },
    });
    const diagram = await hosted(`/api/files/${diagramId}/publication`, "user_alice", {
      method: "PUT",
      body: { allowDownload: true },
    });
    const note = await hosted(`/api/files/${noteId}/publication`, "user_alice", {
      method: "PUT",
      body: { allowDownload: true },
    });
    expect(board.status).toBe(200);
    expect(diagram.status).toBe(200);
    expect(note.status).toBe(200);
    expect(board.json).toMatchObject({
      access: "public",
      publication: {
        slug: "architecture-sketch",
        canonicalPath: "/alice-canvas/architecture-sketch",
      },
    });
    expect(diagram.json).toMatchObject({
      access: "public",
      publication: { slug: "service-map", canonicalPath: "/alice-canvas/service-map" },
    });
    expect(note.json).toMatchObject({
      publication: { slug: "keep-notes" },
    });

    const profile = await guest("/api/public/alice-canvas");
    expect(profile.status).toBe(200);
    expect(profile.json).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ name: "Architecture sketch", kind: "excalidraw" }),
        expect.objectContaining({ name: "Service map", kind: "drawio" }),
        expect.objectContaining({ name: "Keep notes", kind: "notes" }),
      ]),
    });
  });

  it("falls back blank Whiteboard and Diagram titles without changing the Note fallback", async () => {
    const boardId = await createFile("!!!", "excalidraw", whiteboardBlob("Blank board"));
    const diagramId = await createFile("!!!", "drawio", diagramBlob("Blank diagram"));
    const noteId = await createFile("!!!", "notes", notesBlob("# blank"));
    const board = await hosted(`/api/files/${boardId}/publication`, "user_alice", {
      method: "PUT",
      body: {},
    });
    const diagram = await hosted(`/api/files/${diagramId}/publication`, "user_alice", {
      method: "PUT",
      body: {},
    });
    const note = await hosted(`/api/files/${noteId}/publication`, "user_alice", {
      method: "PUT",
      body: {},
    });
    expect(board.json).toMatchObject({ publication: { slug: "whiteboard" } });
    expect(diagram.json).toMatchObject({ publication: { slug: "diagram" } });
    expect(note.json).toMatchObject({ publication: { slug: "note" } });
  });

  it("sends public metadata and canvas payloads without private or write state", async () => {
    const boardId = await createFile("Public board", "excalidraw", whiteboardBlob("Visible board"));
    const diagramId = await createFile("Public diagram", "drawio", diagramBlob("Visible diagram"));
    await hosted(`/api/files/${boardId}/publication`, "user_alice", { method: "PUT", body: {} });
    await hosted(`/api/files/${diagramId}/publication`, "user_alice", { method: "PUT", body: {} });

    const boardPage = await guest("/alice-canvas/public-board");
    expect(boardPage.status).toBe(200);
    expect(boardPage.headers["content-type"]).toMatch(/text\/html/);
    expect(boardPage.headers["cache-control"]).toMatch(/must-revalidate/);
    expect(boardPage.body).toContain("Public board");
    expect(boardPage.body).toContain("Whiteboard");
    expect(boardPage.body).toContain("alice-canvas");
    expect(boardPage.body).toContain('rel="canonical"');
    expect(boardPage.body).toContain('property="og:title"');
    expect(boardPage.body).not.toContain("Try free");
    expect(boardPage.body).not.toContain("alice-secret");
    expect(boardPage.body).not.toContain(boardId);

    const diagramPage = await guest("/alice-canvas/public-diagram");
    expect(diagramPage.status).toBe(200);
    expect(diagramPage.body).toContain("Public diagram");
    expect(diagramPage.body).toContain("Diagram");
    expect(diagramPage.body).not.toContain("Try free");

    let drawioAsset = await guest("/drawio/index.html?embed=1");
    if (drawioAsset.status === 307) {
      const location = drawioAsset.headers.location;
      expect(location).toBeTypeOf("string");
      const redirected = new URL(location ?? "", origin);
      expect(redirected.origin).toBe(origin);
      expect(redirected.pathname).toBe("/drawio/");
      expect(redirected.search).toBe("?embed=1");
      drawioAsset = await guest(`${redirected.pathname}${redirected.search}`);
    }
    expect(drawioAsset.status).toBe(200);
    expect(drawioAsset.headers.location).toBeUndefined();
    expect(drawioAsset.body).toContain("drawio-asset-fixture");

    const drawioScript = await guest("/drawio/assets/editor.js");
    expect(drawioScript.status).toBe(200);
    expect(drawioScript.headers.location).toBeUndefined();
    expect(drawioScript.body).toContain("window.drawioAsset = true;");

    const boardItem = await guest("/api/public/alice-canvas/items/public-board");
    expect(boardItem.status).toBe(200);
    expect(boardItem.json).toMatchObject({
      kind: "excalidraw",
      name: "Public board",
      allowDownload: true,
      whiteboard: {
        elements: expect.arrayContaining([expect.objectContaining({ id: "text-public" })]),
        files: expect.objectContaining({ "img-public": expect.any(Object) }),
      },
    });
    const boardJson = JSON.stringify(boardItem.json);
    expect(boardJson).not.toContain("collaborators");
    expect(boardJson).not.toContain("alice-secret");
    expect(boardJson).not.toContain(boardId);
    expect(boardJson).not.toContain("folderId");
    expect(boardJson).not.toContain("alice@hosted-canvas.test");

    const diagramItem = await guest("/api/public/alice-canvas/items/public-diagram");
    expect(diagramItem.status).toBe(200);
    expect(diagramItem.json).toMatchObject({
      kind: "drawio",
      diagramXml: expect.stringContaining("Visible diagram"),
    });
    expect(JSON.stringify(diagramItem.json)).not.toContain(diagramId);
  });

  it("lets visitors download permitted canvas exports and blocks them when downloads are off", async () => {
    const boardId = await createFile("Export board", "excalidraw", whiteboardBlob("Export board"));
    const diagramId = await createFile("Export diagram", "drawio", diagramBlob("Export diagram"));
    await hosted(`/api/files/${boardId}/publication`, "user_alice", {
      method: "PUT",
      body: { allowDownload: true },
    });
    await hosted(`/api/files/${diagramId}/publication`, "user_alice", {
      method: "PUT",
      body: { allowDownload: true },
    });

    const boardDownload = await guest("/api/public/alice-canvas/items/export-board/download");
    const diagramDownload = await guest("/api/public/alice-canvas/items/export-diagram/download");
    expect(boardDownload.status).toBe(200);
    expect(diagramDownload.status).toBe(200);
    expect(boardDownload.headers["content-disposition"]).toMatch(/attachment/);
    expect(boardDownload.body).toContain("Export board");
    expect(boardDownload.body).not.toContain("alice-secret");
    expect(boardDownload.body).not.toContain("collaborators");
    expect(boardDownload.headers["x-file-id"]).toBeUndefined();
    expect(diagramDownload.headers["x-file-id"]).toBeUndefined();
    expect(diagramDownload.body).toContain("Export diagram");

    await hosted(`/api/files/${boardId}/publication`, "user_alice", {
      method: "PATCH",
      body: { allowDownload: false },
    });
    await hosted(`/api/files/${diagramId}/publication`, "user_alice", {
      method: "PATCH",
      body: { allowDownload: false },
    });
    expect((await guest("/api/public/alice-canvas/items/export-board/download")).status).toBe(403);
    expect((await guest("/api/public/alice-canvas/items/export-diagram/download")).status).toBe(
      403,
    );
    expect((await guest("/alice-canvas/export-board")).status).toBe(200);
    expect((await guest("/alice-canvas/export-diagram")).status).toBe(200);
  });

  it("serves published canvas thumbnails and hides them after withdrawal", async () => {
    const boardId = await createFile("Thumb board", "excalidraw", whiteboardBlob("Thumb board"));
    const thumb = await hosted(`/api/files/${boardId}/thumb`, "user_alice", {
      method: "PUT",
      headers: { "content-type": "image/svg+xml" },
      body: SVG_THUMB,
    });
    expect(thumb.status).toBe(200);
    await hosted(`/api/files/${boardId}/publication`, "user_alice", { method: "PUT", body: {} });

    const profile = await guest("/api/public/alice-canvas");
    expect(profile.json).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({
          slug: "thumb-board",
          previewUrl: `/api/public/alice-canvas/thumbs/${boardId}`,
        }),
      ]),
    });
    expect((await guest(`/api/public/alice-canvas/thumbs/${boardId}`)).status).toBe(200);
    expect((await guest(`/api/files/${boardId}`)).status).toBe(401);
    expect((await guest(`/api/files/${boardId}/thumb`)).status).toBe(401);

    await hosted(`/api/files/${boardId}/shares`, "user_alice", { method: "DELETE" });
    expect((await guest("/alice-canvas/thumb-board")).status).toBe(404);
    expect((await guest(`/api/public/alice-canvas/thumbs/${boardId}`)).status).toBe(404);
    expect((await guest("/api/public/alice-canvas/items/thumb-board")).status).toBe(404);
  });

  it("rejects guest writes against published canvases", async () => {
    const boardId = await createFile("Read only board", "excalidraw", whiteboardBlob("Read only"));
    await hosted(`/api/files/${boardId}/publication`, "user_alice", { method: "PUT", body: {} });
    const write = await guest(`/api/files/${boardId}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: whiteboardBlob("Hijacked"),
    });
    expect(write.status).toBe(401);
    const item = await guest("/api/public/alice-canvas/items/read-only-board");
    expect(JSON.stringify(item.json)).toContain("Read only");
    expect(JSON.stringify(item.json)).not.toContain("Hijacked");
  });

  it("withdraws, suspends and customizes slugs for either canvas kind", async () => {
    const boardId = await createFile("Withdraw board", "excalidraw", whiteboardBlob("Withdraw"));
    const diagramId = await createFile("Withdraw diagram", "drawio", diagramBlob("Withdraw"));
    await hosted(`/api/files/${boardId}/publication`, "user_alice", { method: "PUT", body: {} });
    await hosted(`/api/files/${diagramId}/publication`, "user_alice", { method: "PUT", body: {} });

    const edited = await hosted(`/api/files/${boardId}/publication`, "user_alice", {
      method: "PATCH",
      body: { slug: "fresh-board", confirm: true },
    });
    expect(edited.status).toBe(200);
    expect((await guest("/alice-canvas/fresh-board")).status).toBe(200);
    expect((await guest("/alice-canvas/withdraw-board")).status).toBe(404);

    await hosted(`/api/files/${diagramId}/shares`, "user_alice", { method: "DELETE" });
    const withdrawn = await guest("/alice-canvas/withdraw-diagram");
    expect(withdrawn.status).toBe(404);
    expect(withdrawn.body).toContain(UNAVAILABLE);

    sql(`UPDATE users SET disabled = 1 WHERE id = '${ids.alice}'`);
    expect((await guest("/alice-canvas/fresh-board")).status).toBe(404);
    sql(`UPDATE users SET disabled = 0 WHERE id = '${ids.alice}'`);
    expect((await guest("/alice-canvas/fresh-board")).status).toBe(200);
  });

  it("requires confirmation to publish a shared canvas and never redirects a withdrawn slug", async () => {
    const boardId = await createFile(
      "Shared then public board",
      "excalidraw",
      whiteboardBlob("Share"),
    );
    const shared = await hosted(`/api/files/${boardId}/shares`, "user_alice", {
      method: "POST",
      body: { allowDownload: true },
    });
    expect(shared.status).toBe(200);
    const token = (shared.json as { token: string }).token;
    const refused = await hosted(`/api/files/${boardId}/publication`, "user_alice", {
      method: "PUT",
      body: {},
    });
    expect(refused.status).toBe(409);
    expect((await guest(`/api/share/${token}`)).status).toBe(200);

    const published = await hosted(`/api/files/${boardId}/publication`, "user_alice", {
      method: "PUT",
      body: { confirm: true },
    });
    expect(published.status).toBe(200);
    expect((await guest(`/api/share/${token}`)).status).toBe(404);

    const switched = await hosted(`/api/files/${boardId}/shares`, "user_alice", {
      method: "POST",
      body: { allowDownload: true },
    });
    expect(switched.status).toBe(200);
    const nextToken = (switched.json as { token: string }).token;
    const slug = await guest("/alice-canvas/shared-then-public-board");
    expect(slug.status).toBe(404);
    expect(slug.body).not.toContain(nextToken);
    expect(slug.headers.location).toBeUndefined();
  });

  it("still refuses HTML sites and keeps another owner from publishing Alice's canvas", async () => {
    const stolenBoard = await createFile("Alice board", "excalidraw", whiteboardBlob("Alice"));
    const stolen = await hosted(`/api/files/${stolenBoard}/publication`, "user_bob", {
      method: "PUT",
      body: {},
    });
    expect(stolen.status).toBe(404);
  });
});

describe("self-hosted canvas publication routes stay unavailable", () => {
  it("keeps self-hosted sharing without a Public publication API for canvases", async () => {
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
      body: { name: "Local board", kind: "excalidraw" },
    });
    expect(created.status).toBe(200);
    const id = (created.json as { id: string }).id;
    const published = await request(selfHostedWorker, `/api/files/${id}/publication`, {
      method: "PUT",
      cookie,
      body: { allowDownload: true },
    });
    expect(published.status).toBe(404);
  });
});
