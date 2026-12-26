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
  home: "user-home-profile",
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
  seedUser(ids.home, "home@hosted-profile.test", false);
  seedIdentity(ids.owner, "user_owner", OWNER_GITHUB_ID, "satryaputra");
  seedIdentity(ids.alice, "user_alice", "2001", "alice-notes");
  seedIdentity(ids.hidden, "user_hidden", "2002", "hidden-notes");
  seedIdentity(ids.empty, "user_empty", "2003", "empty-notes");
  seedIdentity(ids.home, "user_home", "2004", "home");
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
    `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('home', '${ids.home}', NULL, ${claimedAt})`,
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
  hasThumb = false,
): void {
  const ts = Date.now();
  sql(
    `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES ('${id}', '${owner}', ${folderId ? `'${folderId}'` : "NULL"}, '${name}', '${kind}', 1, ${size}, NULL, ${hasThumb ? 1 : 0}, ${hasThumb ? ts : 0}, ${ts}, ${ts}, NULL, NULL, NULL)`,
  );
}

function putThumb(fileId: string, svg: string): void {
  const file = path.join(tempRoot, `${fileId}.svg`);
  writeFileSync(file, svg);
  runWrangler([
    "r2",
    "object",
    "put",
    `notable-self-hosted/thumbs/${fileId}.svg`,
    "--file",
    file,
    "--content-type",
    "image/svg+xml",
    "--local",
    "--persist-to",
    persistDir,
    "--config",
    WRANGLER_CONFIG,
  ]);
}

function seedPublication(
  id: string,
  owner: string,
  targetType: "file" | "folder",
  targetId: string,
  slug: string,
  source: "direct" | "inherited" = "direct",
): void {
  const ts = Date.now();
  sql(
    `INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, allow_download, source, public_pin, public_position, created_at, updated_at) VALUES ('${id}', '${owner}', '${targetType}', '${targetId}', '${slug}', 1, '${source}', NULL, NULL, ${ts}, ${ts})`,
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
    expect(home.body).toContain("M84 102H144");
    expect(home.body).toContain("Cloudflare");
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

  it("keeps curated mixed-type nested order in Grid, List and server-rendered output", async () => {
    if (!worker) throw new Error("worker missing");
    seedFolder("folder-curated-parent", ids.alice, "Curated parent");
    seedFolder("folder-curated-child", ids.alice, "Curated folder", "folder-curated-parent");
    seedFile("file-curated-child", ids.alice, "Curated note", "notes", "folder-curated-parent");
    seedPublication(
      "pub-curated-parent",
      ids.alice,
      "folder",
      "folder-curated-parent",
      "curated-parent",
    );
    seedPublication(
      "pub-curated-folder",
      ids.alice,
      "folder",
      "folder-curated-child",
      "curated-folder",
      "inherited",
    );
    seedPublication(
      "pub-curated-note",
      ids.alice,
      "file",
      "file-curated-child",
      "curated-note",
      "inherited",
    );
    sql(
      "UPDATE hosted_publications SET public_pin = 1, public_position = 0 WHERE id = 'pub-curated-note'",
    );
    sql(
      "UPDATE hosted_publications SET public_position = 1 WHERE id = 'pub-curated-folder'",
    );

    const listing = await request(worker, "/api/public/alice-notes/items/curated-parent", { host });
    expect(listing.status).toBe(200);
    expect(
      (JSON.parse(listing.body) as { items: Array<{ slug: string }> }).items.map((item) => item.slug),
    ).toEqual(["curated-note", "curated-folder"]);

    for (const view of ["grid", "list"]) {
      const html = await request(worker, `/alice-notes/curated-parent?view=${view}`, { host });
      expect(html.status).toBe(200);
      expect(html.body.indexOf("/alice-notes/curated-note")).toBeLessThan(
        html.body.indexOf("/alice-notes/curated-folder"),
      );
    }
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

  it("serves the Owner landing from a distinct API root and keeps username home", async () => {
    if (!worker) throw new Error("worker missing");
    seedFile("file-home", ids.home, "Home sketch", "excalidraw", null, 64);
    seedPublication("pub-home", ids.home, "file", "file-home", "home-sketch");

    const landing = await request(worker, "/api/public", { host });
    expect(landing.status).toBe(200);
    expect(JSON.parse(landing.body)).toMatchObject({
      username: "satryaputra",
      canonicalPath: "/satryaputra",
    });

    const named = await request(worker, "/api/public/home", { host });
    expect(named.status).toBe(200);
    expect(JSON.parse(named.body)).toMatchObject({
      username: "home",
      canonicalPath: "/home",
    });
    expect(named.body).toContain("Home sketch");
    expect(named.body).not.toContain("satryaputra");

    const page = await request(worker, "/home", { host });
    expect(page.status).toBe(200);
    expect(page.body).toContain("home");
    expect(page.body).toContain("Home sketch");
    expect(page.body).toContain('id="root"');
    const canonical =
      /rel=["']canonical["'][^>]*href=["']([^"']+)["']|href=["']([^"']+)["'][^>]*rel=["']canonical["']/;
    expect(canonical.exec(page.body)?.[1] ?? canonical.exec(page.body)?.[2]).toBe(`${origin}/home`);
  });

  it("keeps hosted root SPA assets and SSR profile routing distinct", async () => {
    if (!worker) throw new Error("worker missing");
    const root = await request(worker, "/", { host });
    expect(root.status).toBe(200);
    expect(root.body).toContain("No public files yet.");
    expect(root.body).toContain('id="root"');
    expect(root.body).toContain("/src/main.tsx");

    const owner = await request(worker, "/satryaputra", { host });
    expect(owner.status).toBe(200);
    expect(owner.body).toContain("satryaputra");

    const login = await request(worker, "/login", { host });
    expect(login.status).toBe(200);
    expect(login.body).toContain('id="root"');
    expect(login.body).not.toContain("No public files yet.");

    const dashboard = await request(worker, "/dashboard", { host });
    expect(dashboard.body).toContain('id="root"');
    expect(dashboard.body).not.toContain("Try free");
  });
});

describe("hosted public profile thumbnails (T14)", () => {
  const thumbSvg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="8" height="8"/></svg>';

  it("serves a live published thumbnail for the resolved profile owner", async () => {
    if (!worker) throw new Error("worker missing");
    seedFile("file-thumb-ok", ids.alice, "Thumb note", "notes", null, 90, true);
    seedPublication("pub-thumb-ok", ids.alice, "file", "file-thumb-ok", "thumb-note");
    putThumb("file-thumb-ok", thumbSvg);

    const thumb = await request(worker, "/api/public/alice-notes/thumbs/file-thumb-ok", { host });
    expect(thumb.status).toBe(200);
    expect(thumb.headers["content-type"] ?? "").toMatch(/image\/svg\+xml/);
    expect(thumb.body).toContain("<svg");
    expect(thumb.headers["cache-control"] ?? "").toMatch(/no-store/);
  });

  it("refuses a thumbnail requested through an unrelated public profile", async () => {
    if (!worker) throw new Error("worker missing");
    const leaked = await request(worker, "/api/public/empty-notes/thumbs/file-thumb-ok", { host });
    expect(leaked.status).toBe(404);
    expect(leaked.body).toContain(UNAVAILABLE);
    expect(leaked.body).not.toContain("<svg");
  });

  it("refuses a thumbnail when the profile owner is hidden", async () => {
    if (!worker) throw new Error("worker missing");
    seedFile("file-thumb-hidden", ids.hidden, "Hidden thumb", "notes", null, 40, true);
    seedPublication("pub-thumb-hidden", ids.hidden, "file", "file-thumb-hidden", "hidden-thumb");
    putThumb("file-thumb-hidden", thumbSvg);

    const hidden = await request(worker, "/api/public/hidden-notes/thumbs/file-thumb-hidden", {
      host,
    });
    expect(hidden.status).toBe(404);
    expect(hidden.body).toContain(UNAVAILABLE);
    expect(hidden.body).not.toContain("<svg");
  });

  it("stops serving a warmed thumbnail after trash or withdrawal", async () => {
    if (!worker) throw new Error("worker missing");
    seedFile("file-thumb-trash", ids.alice, "Trash thumb", "notes", null, 40, true);
    seedPublication("pub-thumb-trash", ids.alice, "file", "file-thumb-trash", "trash-thumb");
    putThumb("file-thumb-trash", thumbSvg);
    seedFile("file-thumb-withdraw", ids.alice, "Withdraw thumb", "notes", null, 40, true);
    seedPublication(
      "pub-thumb-withdraw",
      ids.alice,
      "file",
      "file-thumb-withdraw",
      "withdraw-thumb",
    );
    putThumb("file-thumb-withdraw", thumbSvg);

    const warmedTrash = await request(worker, "/api/public/alice-notes/thumbs/file-thumb-trash", {
      host,
    });
    const warmedWithdraw = await request(
      worker,
      "/api/public/alice-notes/thumbs/file-thumb-withdraw",
      { host },
    );
    expect(warmedTrash.status).toBe(200);
    expect(warmedWithdraw.status).toBe(200);

    sql(`UPDATE files SET deleted_at = ${Date.now()} WHERE id = 'file-thumb-trash'`);
    sql(`DELETE FROM hosted_publications WHERE id = 'pub-thumb-withdraw'`);

    const trashed = await request(worker, "/api/public/alice-notes/thumbs/file-thumb-trash", {
      host,
    });
    const withdrawn = await request(worker, "/api/public/alice-notes/thumbs/file-thumb-withdraw", {
      host,
    });
    expect(trashed.status).toBe(404);
    expect(withdrawn.status).toBe(404);
    expect(trashed.body).toContain(UNAVAILABLE);
    expect(withdrawn.body).toBe(trashed.body);
    expect(trashed.body).not.toContain("<svg");
  });

  it("serves an inherited live thumbnail and hides it when the ancestor is withdrawn", async () => {
    if (!worker) throw new Error("worker missing");
    seedFolder("folder-thumb-parent", ids.alice, "Thumb folder");
    seedFile(
      "file-thumb-nested",
      ids.alice,
      "Nested thumb",
      "notes",
      "folder-thumb-parent",
      40,
      true,
    );
    seedPublication("pub-thumb-parent", ids.alice, "folder", "folder-thumb-parent", "thumb-folder");
    putThumb("file-thumb-nested", thumbSvg);

    const nested = await request(worker, "/api/public/alice-notes/thumbs/file-thumb-nested", {
      host,
    });
    expect(nested.status).toBe(200);
    expect(nested.body).toContain("<svg");

    sql(`DELETE FROM hosted_publications WHERE id = 'pub-thumb-parent'`);
    const withdrawn = await request(worker, "/api/public/alice-notes/thumbs/file-thumb-nested", {
      host,
    });
    expect(withdrawn.status).toBe(404);
    expect(withdrawn.body).toContain(UNAVAILABLE);
  });
});

describe("hosted public profile inherited publications", () => {
  const thumbSvg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="8" height="8"/></svg>';

  async function listedSlugs(): Promise<string[]> {
    if (!worker) throw new Error("worker missing");
    const profile = await request(worker, "/api/public/alice-notes", { host });
    expect(profile.status).toBe(200);
    return (JSON.parse(profile.body) as { items: Array<{ slug: string }> }).items.map(
      (item) => item.slug,
    );
  }

  it("keeps live inherited children reachable while the ancestor stays published", async () => {
    if (!worker) throw new Error("worker missing");
    seedFolder("folder-inherit-live", ids.alice, "Live inherited folder");
    seedFile(
      "file-inherit-live",
      ids.alice,
      "Live inherited note",
      "notes",
      "folder-inherit-live",
      40,
      true,
    );
    seedPublication(
      "pub-inherit-live-folder",
      ids.alice,
      "folder",
      "folder-inherit-live",
      "live-inherited-folder",
    );
    seedPublication(
      "pub-inherit-live-file",
      ids.alice,
      "file",
      "file-inherit-live",
      "live-inherited-note",
      "inherited",
    );
    putThumb("file-inherit-live", thumbSvg);

    const slugs = await listedSlugs();
    expect(slugs).toContain("live-inherited-folder");
    expect(slugs).not.toContain("live-inherited-note");

    const item = await request(worker, "/api/public/alice-notes/items/live-inherited-note", {
      host,
    });
    expect(item.status).toBe(200);
    expect(JSON.parse(item.body)).toMatchObject({
      slug: "live-inherited-note",
      name: "Live inherited note",
    });

    const page = await request(worker, "/alice-notes/live-inherited-note", { host });
    expect(page.status).toBe(200);
    expect(page.body).toContain("Live inherited note");

    const thumb = await request(worker, "/api/public/alice-notes/thumbs/file-inherit-live", {
      host,
    });
    expect(thumb.status).toBe(200);
    expect(thumb.body).toContain("<svg");
  });

  it("stops stale inherited rows from authorizing listing, slug or thumbnail after ancestor withdrawal", async () => {
    if (!worker) throw new Error("worker missing");
    seedFolder("folder-inherit-stale", ids.alice, "Stale inherited folder");
    seedFile(
      "file-inherit-stale",
      ids.alice,
      "Stale inherited note",
      "notes",
      "folder-inherit-stale",
      40,
      true,
    );
    seedPublication(
      "pub-inherit-stale-folder",
      ids.alice,
      "folder",
      "folder-inherit-stale",
      "stale-inherited-folder",
    );
    seedPublication(
      "pub-inherit-stale-file",
      ids.alice,
      "file",
      "file-inherit-stale",
      "stale-inherited-note",
      "inherited",
    );
    putThumb("file-inherit-stale", thumbSvg);

    const liveThumb = await request(worker, "/api/public/alice-notes/thumbs/file-inherit-stale", {
      host,
    });
    expect(liveThumb.status).toBe(200);

    sql(`DELETE FROM hosted_publications WHERE id = 'pub-inherit-stale-folder'`);

    const slugs = await listedSlugs();
    expect(slugs).not.toContain("stale-inherited-folder");
    expect(slugs).not.toContain("stale-inherited-note");

    const html = await request(worker, "/alice-notes", { host });
    expect(html.status).toBe(200);
    expect(html.body).not.toContain("Stale inherited note");
    expect(html.body).not.toContain("Stale inherited folder");

    const item = await request(worker, "/api/public/alice-notes/items/stale-inherited-note", {
      host,
    });
    const page = await request(worker, "/alice-notes/stale-inherited-note", { host });
    const thumb = await request(worker, "/api/public/alice-notes/thumbs/file-inherit-stale", {
      host,
    });
    expect(item.status).toBe(404);
    expect(page.status).toBe(404);
    expect(thumb.status).toBe(404);
    expect(item.body).toContain(UNAVAILABLE);
    expect(page.body).toContain(UNAVAILABLE);
    expect(thumb.body).toContain(UNAVAILABLE);
    expect(thumb.body).not.toContain("<svg");
  });

  it("rejects nested inherited folders and files after the ancestor is withdrawn", async () => {
    if (!worker) throw new Error("worker missing");
    seedFolder("folder-inherit-root", ids.alice, "Nested inherit root");
    seedFolder("folder-inherit-child", ids.alice, "Nested inherit child", "folder-inherit-root");
    seedFile(
      "file-inherit-deep",
      ids.alice,
      "Deep inherited note",
      "notes",
      "folder-inherit-child",
      40,
      true,
    );
    seedPublication(
      "pub-inherit-root",
      ids.alice,
      "folder",
      "folder-inherit-root",
      "nested-inherit-root",
    );
    seedPublication(
      "pub-inherit-child",
      ids.alice,
      "folder",
      "folder-inherit-child",
      "nested-inherit-child",
      "inherited",
    );
    seedPublication(
      "pub-inherit-deep",
      ids.alice,
      "file",
      "file-inherit-deep",
      "deep-inherited-note",
      "inherited",
    );
    putThumb("file-inherit-deep", thumbSvg);

    const liveChild = await request(worker, "/api/public/alice-notes/items/nested-inherit-child", {
      host,
    });
    const liveDeep = await request(worker, "/api/public/alice-notes/items/deep-inherited-note", {
      host,
    });
    expect(liveChild.status).toBe(200);
    expect(liveDeep.status).toBe(200);

    sql(`DELETE FROM hosted_publications WHERE id = 'pub-inherit-root'`);

    const slugs = await listedSlugs();
    expect(slugs).not.toContain("nested-inherit-root");
    expect(slugs).not.toContain("nested-inherit-child");
    expect(slugs).not.toContain("deep-inherited-note");

    const childItem = await request(worker, "/api/public/alice-notes/items/nested-inherit-child", {
      host,
    });
    const deepItem = await request(worker, "/api/public/alice-notes/items/deep-inherited-note", {
      host,
    });
    const childPage = await request(worker, "/alice-notes/nested-inherit-child", { host });
    const deepPage = await request(worker, "/alice-notes/deep-inherited-note", { host });
    const thumb = await request(worker, "/api/public/alice-notes/thumbs/file-inherit-deep", {
      host,
    });
    expect(childItem.status).toBe(404);
    expect(deepItem.status).toBe(404);
    expect(childPage.status).toBe(404);
    expect(deepPage.status).toBe(404);
    expect(thumb.status).toBe(404);
    expect(childItem.body).toContain(UNAVAILABLE);
    expect(thumb.body).not.toContain("<svg");
  });

  it("keeps a live direct grant after the ancestor folder is withdrawn", async () => {
    if (!worker) throw new Error("worker missing");
    seedFolder("folder-direct-keep", ids.alice, "Direct keep folder");
    seedFile(
      "file-direct-keep",
      ids.alice,
      "Direct keep note",
      "notes",
      "folder-direct-keep",
      40,
      true,
    );
    seedPublication(
      "pub-direct-keep-folder",
      ids.alice,
      "folder",
      "folder-direct-keep",
      "direct-keep-folder",
    );
    seedPublication(
      "pub-direct-keep-file",
      ids.alice,
      "file",
      "file-direct-keep",
      "direct-keep-note",
    );
    putThumb("file-direct-keep", thumbSvg);

    sql(`DELETE FROM hosted_publications WHERE id = 'pub-direct-keep-folder'`);

    const slugs = await listedSlugs();
    expect(slugs).not.toContain("direct-keep-folder");
    expect(slugs).toContain("direct-keep-note");

    const html = await request(worker, "/alice-notes", { host });
    expect(html.body).toContain("Direct keep note");
    expect(html.body).not.toContain("Direct keep folder");

    const item = await request(worker, "/api/public/alice-notes/items/direct-keep-note", { host });
    const page = await request(worker, "/alice-notes/direct-keep-note", { host });
    const thumb = await request(worker, "/api/public/alice-notes/thumbs/file-direct-keep", {
      host,
    });
    expect(item.status).toBe(200);
    expect(page.status).toBe(200);
    expect(thumb.status).toBe(200);
    expect(JSON.parse(item.body)).toMatchObject({
      slug: "direct-keep-note",
      name: "Direct keep note",
    });
    expect(thumb.body).toContain("<svg");
  });
});

describe("hosted public profile listing scale", () => {
  it("lists a large profile with public root visibility and live counts", async () => {
    if (!worker) throw new Error("worker missing");
    seedFolder("folder-scale-root", ids.alice, "Scale folder");
    seedFolder("folder-scale-nested", ids.alice, "Nested scale", "folder-scale-root");
    seedFile(
      "file-scale-nested",
      ids.alice,
      "Nested scale note",
      "notes",
      "folder-scale-nested",
      32,
    );
    seedFile("file-scale-trashed", ids.alice, "Trashed child", "notes", "folder-scale-root", 16);
    seedPublication("pub-scale-root", ids.alice, "folder", "folder-scale-root", "scale-folder");
    seedPublication(
      "pub-scale-nested-folder",
      ids.alice,
      "folder",
      "folder-scale-nested",
      "nested-scale",
      "inherited",
    );
    seedPublication(
      "pub-scale-nested-file",
      ids.alice,
      "file",
      "file-scale-nested",
      "nested-scale-note",
    );
    sql(`UPDATE files SET deleted_at = ${Date.now()} WHERE id = 'file-scale-trashed'`);

    const values: string[] = [];
    const pubs: string[] = [];
    const ts = Date.now();
    for (let i = 0; i < 120; i += 1) {
      const id = `file-scale-${i}`;
      values.push(
        `('${id}', '${ids.alice}', NULL, 'Scale note ${i}', 'notes', 1, ${40 + i}, NULL, 0, 0, ${ts}, ${ts}, NULL, NULL, NULL)`,
      );
      pubs.push(
        `('pub-scale-${i}', '${ids.alice}', 'file', '${id}', 'scale-note-${i}', 1, 'direct', NULL, NULL, ${ts}, ${ts})`,
      );
    }
    sql(
      `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES ${values.join(",")}`,
    );
    sql(
      `INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, allow_download, source, public_pin, public_position, created_at, updated_at) VALUES ${pubs.join(",")}`,
    );

    const started = Date.now();
    const profile = await request(worker, "/api/public/alice-notes", { host });
    const elapsed = Date.now() - started;
    expect(profile.status).toBe(200);
    const payload = JSON.parse(profile.body) as {
      items: Array<{ slug: string; itemCount: number | null; name: string }>;
    };
    const slugs = payload.items.map((item) => item.slug);
    expect(slugs).toContain("scale-folder");
    expect(slugs).toContain("scale-note-0");
    expect(slugs).toContain("scale-note-119");
    expect(slugs).not.toContain("nested-scale-note");
    expect(payload.items.find((item) => item.slug === "scale-folder")?.itemCount).toBe(1);
    expect(payload.items.some((item) => item.name === "Trashed child")).toBe(false);
    expect(payload.items.length).toBeGreaterThanOrEqual(122);
    expect(elapsed).toBeLessThan(8_000);

    const item = await request(worker, "/api/public/alice-notes/items/scale-note-119", { host });
    expect(item.status).toBe(200);
    expect(JSON.parse(item.body)).toMatchObject({ slug: "scale-note-119", name: "Scale note 119" });

    const html = await request(worker, "/alice-notes", { host });
    expect(html.status).toBe(200);
    expect(html.body).toContain("Scale folder");
    expect(html.body).toContain("1 item");
    expect(html.body).not.toContain("Nested scale note");
  });
});
