import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type Unstable_DevWorker, unstable_dev } from "wrangler";
import { legacyNotesBlob, legacyPasswordHash, seedLegacyWorkspace } from "./test/legacy-seed";

// Upgrade rehearsal for self-hosted data created before migration 0005:
// existing users/files and legacy share links (including write grants,
// expiry, revocation and download settings) must survive the migration and
// continue to read with the same settings, without ever restoring write
// access. All data lives in disposable temp D1/R2 state.
//
// Historical rows are seeded directly against a copy of migrations 0000-0004
// (the current Worker cannot write to that old schema), then 0005 is applied
// to verify the real share-permission migration, followed by the remaining
// migrations before the current Worker reads the upgraded state.

const ROOT = process.cwd();
const WRANGLER_BIN = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const DRIZZLE_DIR = path.join(ROOT, "drizzle");

const ADMIN_EMAIL = "upgrade-owner@http-test.local";
const ADMIN_PASSWORD = "upgrade-owner-password-123";
const SESSION_SECRET = "upgrade-test-session-secret-0123456789abcdef";
const DAY = 86_400_000;

vi.setConfig({ testTimeout: 90_000 });

let tempRoot = "";
let persistDir = "";
let assetsDir = "";
let emptyEnvFile = "";
let tempConfig = "";
let migrationsDir = "";
let worker: Unstable_DevWorker | null = null;
let cookie = "";
let ownerId = "";
let fileId = "";
let folderId = "";
let nestedFolderId = "";
let nestedFileId = "";
let content = "";
let now = 0;

const tokens = {
  readFile: "upgrade_read_file_token",
  noDownloadFile: "upgrade_no_download_token",
  legacyWriteFile: "upgrade_legacy_write_file",
  legacyWriteFolder: "upgrade_legacy_write_folder",
  legacyWriteNoDownload: "upgrade_legacy_write_nodl",
  expired: "upgrade_expired_token",
  revoked: "upgrade_revoked_token",
};
const expires = { active: 0, expired: 0, revoked: 0 };

function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

function wranglerEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CI: "1",
    WRANGLER_SEND_METRICS: "false",
    NO_UPDATE_NOTIFIER: "1",
    CLOUDFLARE_TELEMETRY_DISABLED: "1",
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

function sqlRows<T>(command: string): T[] {
  const output = runWrangler([
    "d1",
    "execute",
    "DB",
    "--config",
    tempConfig,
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

async function startWorker(): Promise<Unstable_DevWorker> {
  const port = await getFreePort();
  return await unstable_dev(path.join(ROOT, "worker", "index.ts"), {
    config: tempConfig,
    envFiles: [emptyEnvFile],
    persistTo: persistDir,
    assets: assetsDir,
    port,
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
}

interface HttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: unknown;
}

function activeWorker(): Unstable_DevWorker {
  if (!worker) throw new Error("Worker is not running");
  return worker;
}

function request(
  target: Unstable_DevWorker,
  pathname: string,
  options: { method?: string; body?: unknown; cookie?: string } = {},
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (options.cookie) headers.cookie = options.cookie;
    let payload: string | undefined;
    if (options.body !== undefined) {
      payload = typeof options.body === "string" ? options.body : JSON.stringify(options.body);
      headers["content-type"] = "application/json";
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

function copyMigrations(upTo: number) {
  for (const file of readdirSync(DRIZZLE_DIR).sort()) {
    const match = /^(\d{4})_.*\.sql$/.exec(file);
    if (!match) continue;
    if (Number(match[1]) <= upTo) {
      cpSync(path.join(DRIZZLE_DIR, file), path.join(migrationsDir, file));
    }
  }
}

function applyMigrations() {
  runWrangler([
    "d1",
    "migrations",
    "apply",
    "DB",
    "--config",
    tempConfig,
    "--local",
    "--persist-to",
    persistDir,
  ]);
}

beforeAll(async () => {
  tempRoot = mkdtempSync(path.join(tmpdir(), "notable-upgrade-test-"));
  persistDir = path.join(tempRoot, "state");
  assetsDir = path.join(tempRoot, "assets");
  emptyEnvFile = path.join(tempRoot, "empty.env");
  migrationsDir = path.join(tempRoot, "migrations");
  tempConfig = path.join(tempRoot, "wrangler.toml");
  mkdirSync(assetsDir, { recursive: true });
  mkdirSync(migrationsDir, { recursive: true });
  writeFileSync(path.join(assetsDir, "index.html"), "<!doctype html><title>Notable</title>");
  writeFileSync(emptyEnvFile, "");
  copyMigrations(4);

  writeFileSync(
    tempConfig,
    [
      'name = "notable-upgrade-test"',
      'main = "worker/index.ts"',
      'compatibility_date = "2024-09-23"',
      'compatibility_flags = ["nodejs_compat"]',
      "workers_dev = true",
      "preview_urls = false",
      "",
      "[assets]",
      `directory = "${toPosix(assetsDir)}"`,
      'binding = "ASSETS"',
      'not_found_handling = "single-page-application"',
      "run_worker_first = true",
      "",
      "[[r2_buckets]]",
      'binding = "R2"',
      'bucket_name = "notable-upgrade-test"',
      'preview_bucket_name = "notable-upgrade-test"',
      "",
      "[[d1_databases]]",
      'binding = "DB"',
      'database_name = "notable-upgrade-test"',
      'database_id = "00000000-0000-0000-0000-000000000001"',
      `migrations_dir = "${toPosix(migrationsDir)}"`,
      "",
      "[vars]",
      'ALLOWED_ORIGINS = ""',
      "",
    ].join("\n"),
  );

  // Rehearse the pre-0005 self-hosted schema with faithful historical rows.
  // Seeding uses only columns from migrations 0000-0004; the current Worker
  // starts only once the full migration chain has been applied.
  applyMigrations();
  ownerId = "upgrade-legacy-owner";
  folderId = "upgrade-existing-folder";
  nestedFolderId = "upgrade-nested-folder";
  fileId = "upgrade-existing-note";
  nestedFileId = "upgrade-nested-note";
  content = "# Existing note\n\nContent written before migration 0005.";
  const nestedContent = "# Nested note\n\nChild written before migration 0005.";

  now = Date.now();
  expires.active = now + 7 * DAY;
  expires.expired = now - 60_000;
  expires.revoked = now + 7 * DAY;

  // Two independently seeded read links (a repeated Share action after #17
  // reuses an active token) alongside five legacy write grants.
  seedLegacyWorkspace(
    sqlRows,
    {
      users: [
        {
          id: ownerId,
          email: ADMIN_EMAIL,
          passwordHash: legacyPasswordHash(ADMIN_PASSWORD),
          isAdmin: true,
        },
      ],
      folders: [
        { id: folderId, owner: ownerId, parentId: null, name: "Existing Project" },
        { id: nestedFolderId, owner: ownerId, parentId: folderId, name: "Nested" },
      ],
      files: [
        {
          id: fileId,
          owner: ownerId,
          folderId,
          name: "Existing Note",
          kind: "notes",
          sizeBytes: Buffer.byteLength(legacyNotesBlob(content)),
        },
        {
          id: nestedFileId,
          owner: ownerId,
          folderId: nestedFolderId,
          name: "Nested Note",
          kind: "notes",
          sizeBytes: Buffer.byteLength(legacyNotesBlob(nestedContent)),
        },
      ],
      shares: [
        {
          token: tokens.readFile,
          owner: ownerId,
          targetType: "file",
          targetId: fileId,
          permission: "read",
          allowDownload: true,
          label: "read-file",
          expiresAt: expires.active,
          revokedAt: null,
        },
        {
          token: tokens.noDownloadFile,
          owner: ownerId,
          targetType: "file",
          targetId: fileId,
          permission: "read",
          allowDownload: false,
          label: "no-download",
          expiresAt: expires.active,
          revokedAt: null,
        },
        {
          token: tokens.legacyWriteFile,
          owner: ownerId,
          targetType: "file",
          targetId: fileId,
          permission: "write",
          allowDownload: true,
          label: "legacy-write-file",
          expiresAt: expires.active,
          revokedAt: null,
        },
        {
          token: tokens.legacyWriteFolder,
          owner: ownerId,
          targetType: "folder",
          targetId: folderId,
          permission: "write",
          allowDownload: true,
          label: "legacy-write-folder",
          expiresAt: expires.active,
          revokedAt: null,
        },
        {
          token: tokens.legacyWriteNoDownload,
          owner: ownerId,
          targetType: "file",
          targetId: fileId,
          permission: "write",
          allowDownload: false,
          label: "legacy-write-no-download",
          expiresAt: expires.active,
          revokedAt: null,
        },
        {
          token: tokens.expired,
          owner: ownerId,
          targetType: "file",
          targetId: fileId,
          permission: "write",
          allowDownload: true,
          label: "legacy-expired",
          expiresAt: expires.expired,
          revokedAt: null,
        },
        {
          token: tokens.revoked,
          owner: ownerId,
          targetType: "file",
          targetId: fileId,
          permission: "write",
          allowDownload: true,
          label: "legacy-revoked",
          expiresAt: expires.revoked,
          revokedAt: now - 30_000,
        },
      ],
    },
    now,
  );

  const beforePermissions = sqlRows<{ permission: string; count: number }>(
    "SELECT permission, COUNT(*) AS count FROM shares GROUP BY permission ORDER BY permission",
  );
  expect(beforePermissions).toEqual([
    { permission: "read", count: 2 },
    { permission: "write", count: 5 },
  ]);

  // Apply only the new 0005 data migration on the same bindings/state.
  copyMigrations(5);
  applyMigrations();

  const afterPermissions = sqlRows<{ permission: string; count: number }>(
    "SELECT permission, COUNT(*) AS count FROM shares GROUP BY permission",
  );
  expect(afterPermissions).toEqual([{ permission: "read", count: 7 }]);

  const users = sqlRows<{ id: string; email: string }>("SELECT id, email FROM users");
  expect(users).toHaveLength(1);
  expect(users[0]?.email).toBe(ADMIN_EMAIL);
  expect(users[0]?.id).toBe(ownerId);
  const files = sqlRows<{ id: string; name: string }>("SELECT id, name FROM files ORDER BY name");
  expect(files.map((f) => f.name)).toEqual(["Existing Note", "Nested Note"]);

  // The current Worker reads every column in its schema, so finish the
  // additive migrations (including 0020 `files.committed_key`) before boot.
  copyMigrations(Number.MAX_SAFE_INTEGER);
  applyMigrations();

  worker = await startWorker();
  const login = await request(worker, "/api/auth/login", {
    method: "POST",
    body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  expect(login.status).toBe(200);
  const setCookie = login.headers["set-cookie"];
  const first = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  cookie = (first ?? "").split(";")[0];

  // Restore the historical canonical R2 blobs through the upgraded Worker.
  for (const [id, source] of [
    [fileId, content],
    [nestedFileId, nestedContent],
  ]) {
    const saved = await request(worker, `/api/files/${id}`, {
      method: "PUT",
      cookie,
      body: { kind: "notes", format: "markdown-v1", source },
    });
    expect(saved.status).toBe(200);
  }
}, 180_000);

afterAll(async () => {
  await worker?.stop();
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

describe("upgrade from pre-0005 self-hosted data", () => {
  it("preserves active read and legacy write file links with expiry and download settings", async () => {
    for (const token of [tokens.readFile, tokens.legacyWriteFile]) {
      const res = await request(activeWorker(), `/api/share/${token}`);
      expect(res.status).toBe(200);
      expect(res.headers["x-share-permission"]).toBe("read");
      expect(res.headers["x-share-expires-at"]).toBe(String(expires.active));
      expect(res.headers["x-share-allow-download"]).toBe("1");
      expect((res.json as { source: string }).source).toBe(content);
    }
  });

  it("preserves download-disabled settings on both read and legacy write links", async () => {
    for (const token of [tokens.noDownloadFile, tokens.legacyWriteNoDownload]) {
      const res = await request(activeWorker(), `/api/share/${token}`);
      expect(res.status).toBe(200);
      expect(res.headers["x-share-permission"]).toBe("read");
      expect(res.headers["x-share-allow-download"]).toBe("0");
      const download = await request(activeWorker(), `/api/share/${token}/download`);
      expect(download.status).toBe(403);
    }
  });

  it("preserves folder share subtree and child file reads", async () => {
    const folder = await request(activeWorker(), `/api/share/${tokens.legacyWriteFolder}`);
    expect(folder.status).toBe(200);
    expect(folder.json).toMatchObject({
      share: {
        permission: "read",
        allowDownload: true,
        expiresAt: expires.active,
      },
      root: { id: folderId },
    });
    const listing = folder.json as {
      files: Array<{ id: string }>;
      folders: Array<{ id: string }>;
    };
    expect(listing.files.map((f) => f.id)).toContain(fileId);
    expect(listing.folders.map((f) => f.id)).toContain(folderId);
    const child = await request(
      activeWorker(),
      `/api/share/${tokens.legacyWriteFolder}/files/${nestedFileId}`,
    );
    expect(child.status).toBe(200);
    expect(child.headers["x-share-permission"]).toBe("read");
  });

  it("never revives expired or revoked links and still rejects token writes", async () => {
    for (const token of [tokens.expired, tokens.revoked]) {
      const res = await request(activeWorker(), `/api/share/${token}`);
      expect(res.status).toBe(404);
    }
    const write = await request(activeWorker(), `/api/share/${tokens.legacyWriteFile}`, {
      method: "PUT",
      body: { kind: "notes", format: "markdown-v1", source: "# tampered" },
    });
    expect(write.status).toBe(403);
    const after = await request(activeWorker(), `/api/share/${tokens.readFile}`);
    expect((after.json as { source: string }).source).toBe(content);
  });

  it("retains the original rows and settings exactly", () => {
    const rows = sqlRows<{
      token: string;
      target_type: string;
      target_id: string;
      permission: string;
      allow_download: number;
      expires_at: number | null;
      revoked_at: number | null;
      label: string;
    }>(
      "SELECT token, target_type, target_id, permission, allow_download, expires_at, revoked_at, label FROM shares ORDER BY token",
    );
    expect(rows).toHaveLength(7);
    const byToken = new Map(rows.map((r) => [r.token, r]));
    expect(byToken.get(tokens.readFile)).toMatchObject({
      label: "read-file",
      allow_download: 1,
      expires_at: expires.active,
    });
    expect(byToken.get(tokens.noDownloadFile)).toMatchObject({
      label: "no-download",
      allow_download: 0,
      expires_at: expires.active,
    });
    expect(byToken.get(tokens.legacyWriteFile)).toMatchObject({
      target_type: "file",
      target_id: fileId,
      permission: "read",
      allow_download: 1,
      expires_at: expires.active,
      revoked_at: null,
      label: "legacy-write-file",
    });
    expect(byToken.get(tokens.legacyWriteFolder)).toMatchObject({
      target_type: "folder",
      target_id: folderId,
      permission: "read",
      allow_download: 1,
      expires_at: expires.active,
      label: "legacy-write-folder",
    });
    expect(byToken.get(tokens.legacyWriteNoDownload)).toMatchObject({
      permission: "read",
      allow_download: 0,
      expires_at: expires.active,
    });
    expect(byToken.get(tokens.expired)).toMatchObject({
      permission: "read",
      expires_at: expires.expired,
      revoked_at: null,
    });
    expect(byToken.get(tokens.revoked)).toMatchObject({
      permission: "read",
      expires_at: expires.revoked,
      revoked_at: now - 30_000,
    });
    for (const row of rows) expect(row.permission).toBe("read");
  });
});
