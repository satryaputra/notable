import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type Unstable_DevWorker, unstable_dev } from "wrangler";

// Isolated Worker HTTP coverage for #17: Private/Share transitions, stable
// tokens, inherited access, expiry, regeneration, legacy siblings and token
// page discovery rules. Disposable D1/R2 only; no production data.

const ROOT = process.cwd();
const WRANGLER_BIN = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const WRANGLER_CONFIG = path.join(ROOT, "wrangler.toml");

const ADMIN_EMAIL = "share-dialog-owner@http-test.local";
const ADMIN_PASSWORD = "share-dialog-owner-password-123";
const SESSION_SECRET = "share-dialog-session-secret-0123456789ab";
const DAY = 86_400_000;

vi.setConfig({ testTimeout: 90_000 });

let tempRoot = "";
let persistDir = "";
let assetsDir = "";
let emptyEnvFile = "";
let worker: Unstable_DevWorker | null = null;
let cookie = "";
let ownerId = "";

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
    config: WRANGLER_CONFIG,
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
  pathname: string,
  options: { method?: string; body?: unknown; cookie?: string } = {},
): Promise<HttpResult> {
  const target = activeWorker();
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

function owner(pathname: string, options: { method?: string; body?: unknown } = {}) {
  return request(pathname, { ...options, cookie });
}

async function createNote(name: string, folderId: string | null = null): Promise<string> {
  const created = await owner("/api/files", {
    method: "POST",
    body: { name, kind: "notes", folderId },
  });
  expect(created.status).toBe(200);
  return (created.json as { id: string }).id;
}

async function createFolder(name: string, parentId: string | null = null): Promise<string> {
  const created = await owner("/api/folders", {
    method: "POST",
    body: { name, parentId },
  });
  expect(created.status).toBe(200);
  return (created.json as { id: string }).id;
}

function insertShare(row: {
  token: string;
  targetType: "file" | "folder";
  targetId: string;
  allowDownload?: boolean;
  expiresAt?: number | null;
  label: string;
}) {
  sqlRows(
    `INSERT INTO shares (token, owner, target_type, target_id, permission, allow_download, label, created_at, expires_at, revoked_at, last_accessed_at) VALUES ('${row.token}', '${ownerId}', '${row.targetType}', '${row.targetId}', 'read', ${row.allowDownload === false ? 0 : 1}, '${row.label}', ${Date.now() - 60_000}, ${row.expiresAt ?? "NULL"}, NULL, NULL)`,
  );
}

beforeAll(async () => {
  tempRoot = mkdtempSync(path.join(tmpdir(), "notable-share-dialog-"));
  persistDir = path.join(tempRoot, "state");
  assetsDir = path.join(tempRoot, "assets");
  emptyEnvFile = path.join(tempRoot, "empty.env");
  mkdirSync(assetsDir, { recursive: true });
  writeFileSync(
    path.join(assetsDir, "index.html"),
    "<!doctype html><html><head><title>Notable</title></head><body>share shell</body></html>",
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

  worker = await startWorker();
  const login = await request("/api/auth/login", {
    method: "POST",
    body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  expect(login.status).toBe(200);
  const setCookie = login.headers["set-cookie"];
  const first = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  cookie = (first ?? "").split(";")[0];
  const me = await owner("/api/me");
  expect(me.status).toBe(200);
  ownerId = (me.json as { id: string }).id;
}, 180_000);

afterAll(async () => {
  await worker?.stop();
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

describe("share dialog owner API", () => {
  it("starts new work Private outside shared folders", async () => {
    const fileId = await createNote("Private draft");
    const listed = await owner(`/api/files/${fileId}/shares`);
    expect(listed.status).toBe(200);
    expect(listed.json).toMatchObject({
      tokens: [],
      access: "private",
      inherited: [],
      canMakePrivate: true,
    });
    const anon = await request(`/api/files/${fileId}`);
    expect(anon.status).toBe(401);
  });

  it("reuses one active direct token for repeated and concurrent Share actions", async () => {
    const fileId = await createNote("Stable link note");
    const first = await owner(`/api/files/${fileId}/shares`, {
      method: "POST",
      body: { allowDownload: true, expiresAt: null, label: "primary" },
    });
    expect(first.status).toBe(200);
    const token = (first.json as { token: string; allowDownload: boolean }).token;
    expect((first.json as { allowDownload: boolean }).allowDownload).toBe(true);

    const second = await owner(`/api/files/${fileId}/shares`, {
      method: "POST",
      body: { allowDownload: true, expiresAt: null, label: "repeat" },
    });
    expect(second.status).toBe(200);
    expect((second.json as { token: string }).token).toBe(token);

    const concurrent = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        owner(`/api/files/${fileId}/shares`, {
          method: "POST",
          body: { label: `concurrent-${i}` },
        }),
      ),
    );
    for (const res of concurrent) {
      expect(res.status).toBe(200);
      expect((res.json as { token: string }).token).toBe(token);
    }

    const rows = sqlRows<{ token: string }>(
      `SELECT token FROM shares WHERE target_id = '${fileId}' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ${Date.now()})`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.token).toBe(token);

    const listed = await owner("/api/shares");
    expect(listed.status).toBe(200);
    const shares = (listed.json as { shares: Array<{ token: string; targetId: string }> }).shares;
    expect(shares.some((s) => s.token === token && s.targetId === fileId)).toBe(true);
  });

  it("preserves the URL when settings change and regenerates only the selected token", async () => {
    const fileId = await createNote("Settings note");
    const created = await owner(`/api/files/${fileId}/shares`, {
      method: "POST",
      body: { allowDownload: true, expiresAt: Date.now() + 7 * DAY },
    });
    const token = (created.json as { token: string }).token;
    const sibling = `legacy_sibling_${fileId.slice(0, 8)}`;
    insertShare({
      token: sibling,
      targetType: "file",
      targetId: fileId,
      label: "legacy-sibling",
      expiresAt: Date.now() + 7 * DAY,
    });

    const patched = await owner(`/api/shares/${token}`, {
      method: "PATCH",
      body: { allowDownload: false, expiresAt: Date.now() + 2 * DAY, label: "kept-url" },
    });
    expect(patched.status).toBe(200);
    expect((patched.json as { token: string }).token).toBe(token);
    const stillLive = await request(`/api/share/${token}`);
    expect(stillLive.status).toBe(200);
    expect(stillLive.headers["x-share-allow-download"]).toBe("0");

    const rotated = await owner(`/api/shares/${token}/rotate`, { method: "POST", body: {} });
    expect(rotated.status).toBe(200);
    const next = (rotated.json as { new: { token: string } }).new.token;
    expect(next).not.toBe(token);
    expect((await request(`/api/share/${token}`)).status).toBe(404);
    expect((await request(`/api/share/${next}`)).status).toBe(200);
    expect((await request(`/api/share/${sibling}`)).status).toBe(200);

    const listed = await owner(`/api/files/${fileId}/shares`);
    const tokens = (listed.json as { tokens: Array<{ token: string }> }).tokens.map((t) => t.token);
    expect(tokens).toContain(next);
    expect(tokens).toContain(sibling);
    expect(tokens).not.toContain(token);
  });

  it("making an item Private revokes every direct grant", async () => {
    const fileId = await createNote("Revoke all note");
    const created = await owner(`/api/files/${fileId}/shares`, { method: "POST", body: {} });
    const token = (created.json as { token: string }).token;
    const sibling = `legacy_private_${fileId.slice(0, 8)}`;
    insertShare({
      token: sibling,
      targetType: "file",
      targetId: fileId,
      label: "legacy-private-sibling",
    });

    const cancelled = await owner(`/api/files/${fileId}/shares`);
    expect((cancelled.json as { tokens: unknown[] }).tokens.length).toBeGreaterThan(1);

    const priv = await owner(`/api/files/${fileId}/shares`, { method: "DELETE" });
    expect(priv.status).toBe(200);
    expect((await request(`/api/share/${token}`)).status).toBe(404);
    expect((await request(`/api/share/${sibling}`)).status).toBe(404);
    const listed = await owner(`/api/files/${fileId}/shares`);
    expect(listed.json).toMatchObject({ tokens: [], access: "private", inherited: [] });
  });

  it("reuses the newest active grant after history and still lists legacy siblings", async () => {
    const fileId = await createNote("History reuse note");
    const history = Array.from({ length: 8 }, (_, i) => {
      const revoked = `('revoked_hist_${fileId.slice(0, 6)}_${i}', '${ownerId}', 'file', '${fileId}', 'read', 1, 'revoked-hist', ${Date.now() - 200_000 - i}, NULL, ${Date.now() - 100_000}, NULL)`;
      const expired = `('expired_hist_${fileId.slice(0, 6)}_${i}', '${ownerId}', 'file', '${fileId}', 'read', 1, 'expired-hist', ${Date.now() - 180_000 - i}, ${Date.now() - 60_000}, NULL, NULL)`;
      return `${revoked}, ${expired}`;
    }).join(", ");
    sqlRows(
      `INSERT INTO shares (token, owner, target_type, target_id, permission, allow_download, label, created_at, expires_at, revoked_at, last_accessed_at) VALUES ${history}`,
    );

    const created = await owner(`/api/files/${fileId}/shares`, {
      method: "POST",
      body: { allowDownload: true, expiresAt: Date.now() + 7 * DAY, label: "newest-active" },
    });
    expect(created.status).toBe(200);
    const newest = (created.json as { token: string }).token;

    const olderSibling = `legacy_older_${fileId.slice(0, 8)}`;
    insertShare({
      token: olderSibling,
      targetType: "file",
      targetId: fileId,
      label: "legacy-older-sibling",
      expiresAt: Date.now() + 7 * DAY,
    });

    const repeated = await owner(`/api/files/${fileId}/shares`, {
      method: "POST",
      body: { allowDownload: true, label: "repeat-after-history" },
    });
    expect(repeated.status).toBe(200);
    expect((repeated.json as { token: string }).token).toBe(newest);

    const listed = await owner(`/api/files/${fileId}/shares`);
    const tokens = (listed.json as { tokens: Array<{ token: string }> }).tokens.map((t) => t.token);
    expect(tokens).toContain(newest);
    expect(tokens).toContain(olderSibling);
    expect(tokens.some((token) => token.startsWith("revoked_hist_"))).toBe(false);
    expect((await request(`/api/share/${newest}`)).status).toBe(200);
    expect((await request(`/api/share/${olderSibling}`)).status).toBe(200);
  });

  it("explains inherited access and blocks a false Private state", async () => {
    const folderId = await createFolder("Shared parent");
    const nestedId = await createFolder("Nested child", folderId);
    const fileId = await createNote("Inherited note", nestedId);
    const folderShare = await owner(`/api/folders/${folderId}/shares`, {
      method: "POST",
      body: { allowDownload: true },
    });
    expect(folderShare.status).toBe(200);
    const folderToken = (folderShare.json as { token: string }).token;

    const listed = await owner(`/api/files/${fileId}/shares`);
    expect(listed.status).toBe(200);
    const body = listed.json as {
      access: string;
      canMakePrivate: boolean;
      inherited: Array<{ folderId: string; folderName: string }>;
      tokens: unknown[];
    };
    expect(body.tokens).toEqual([]);
    expect(body.access).toBe("share");
    expect(body.canMakePrivate).toBe(false);
    expect(body.inherited).toEqual(
      expect.arrayContaining([expect.objectContaining({ folderId, folderName: "Shared parent" })]),
    );

    const blocked = await owner(`/api/files/${fileId}/shares`, { method: "DELETE" });
    expect(blocked.status).toBe(409);
    expect(JSON.stringify(blocked.json)).toMatch(/Shared parent/);
    const nestedListed = await owner(`/api/files/${fileId}/shares`);
    expect((nestedListed.json as { access: string }).access).toBe("share");

    const childRead = await request(`/api/share/${folderToken}/files/${fileId}`);
    expect(childRead.status).toBe(200);

    const folderListed = await owner(`/api/folders/${nestedId}/shares`);
    expect((folderListed.json as { canMakePrivate: boolean }).canMakePrivate).toBe(false);
  });

  it("reports inherited grants from every shared ancestor in one access read", async () => {
    const parentId = await createFolder("Shared grandparent");
    const nestedId = await createFolder("Shared parent", parentId);
    const fileId = await createNote("Deep inherited note", nestedId);
    expect(
      (
        await owner(`/api/folders/${parentId}/shares`, {
          method: "POST",
          body: { allowDownload: true },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await owner(`/api/folders/${nestedId}/shares`, {
          method: "POST",
          body: { allowDownload: true },
        })
      ).status,
    ).toBe(200);

    const listed = await owner(`/api/files/${fileId}/shares`);
    expect(listed.status).toBe(200);
    const inherited = (
      listed.json as { inherited: Array<{ folderId: string; folderName: string }> }
    ).inherited;
    expect(inherited.map((g) => g.folderId)).toEqual([nestedId, parentId]);
    expect(inherited.map((g) => g.folderName)).toEqual(["Shared parent", "Shared grandparent"]);
    expect((listed.json as { canMakePrivate: boolean }).canMakePrivate).toBe(false);
  });

  it("expires links, keeps older sibling links, and issues a fresh token after expiry", async () => {
    const fileId = await createNote("Expiry note");
    const alreadyExpired = await owner(`/api/files/${fileId}/shares`, {
      method: "POST",
      body: { expiresAt: Date.now() - 60_000, label: "created-expired" },
    });
    expect(alreadyExpired.status).toBe(200);
    const expiredPosted = (alreadyExpired.json as { token: string }).token;
    expect(expiredPosted).toBeTruthy();
    expect((await request(`/api/share/${expiredPosted}`)).status).toBe(404);

    const live = await owner(`/api/files/${fileId}/shares`, {
      method: "POST",
      body: { expiresAt: Date.now() + 7 * DAY },
    });
    expect(live.status).toBe(200);
    const liveToken = (live.json as { token: string }).token;
    expect(liveToken).not.toBe(expiredPosted);
    const expired = `expired_direct_${fileId.slice(0, 8)}`;
    insertShare({
      token: expired,
      targetType: "file",
      targetId: fileId,
      label: "already-expired",
      expiresAt: Date.now() - 60_000,
    });
    expect((await request(`/api/share/${expired}`)).status).toBe(404);
    expect((await request(`/api/share/${liveToken}`)).status).toBe(200);

    await owner(`/api/shares/${liveToken}`, {
      method: "PATCH",
      body: { expiresAt: Date.now() - 1_000 },
    });
    expect((await request(`/api/share/${liveToken}`)).status).toBe(404);

    const fresh = await owner(`/api/files/${fileId}/shares`, { method: "POST", body: {} });
    expect(fresh.status).toBe(200);
    const freshToken = (fresh.json as { token: string }).token;
    expect(freshToken).not.toBe(liveToken);
    expect((await request(`/api/share/${freshToken}`)).status).toBe(200);
  });

  it("serves token pages with noindex and without rich previews", async () => {
    const fileId = await createNote("Noindex note");
    const created = await owner(`/api/files/${fileId}/shares`, { method: "POST", body: {} });
    const token = (created.json as { token: string }).token;
    for (const pathname of [`/share/${token}`, `/share/${token}/files/${fileId}`]) {
      const page = await request(pathname);
      expect(page.status).toBe(200);
      const robots = String(page.headers["x-robots-tag"] ?? "");
      expect(robots.toLowerCase()).toContain("noindex");
      expect(page.body.toLowerCase()).toContain("noindex");
      expect(page.body.toLowerCase()).not.toContain("og:title");
      expect(page.body.toLowerCase()).not.toContain("og:description");
      expect(page.body).not.toMatch(/href=["']\/[a-z0-9-]+["']/i);
    }
    const api = await request(`/api/share/${token}`);
    expect(api.status).toBe(200);
    expect(String(api.headers["x-robots-tag"] ?? "").toLowerCase()).toContain("noindex");
    expect(api.headers["cache-control"]).toMatch(/no-store/i);
  });
});
