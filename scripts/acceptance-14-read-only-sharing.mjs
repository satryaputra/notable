#!/usr/bin/env node
// biome-ignore-all lint/suspicious/noConsole: CLI script reports to stdout
// Issue #14 acceptance: read-only visitor links in both deployment modes.
//
// Drives a real local Worker (wrangler dev) over HTTP with disposable local
// D1 + R2 state, then exercises the browser flows with Playwright.
//
//   node scripts/acceptance-14-read-only-sharing.mjs
//   node scripts/acceptance-14-read-only-sharing.mjs --http-only
//
// Env:
//   ACCEPTANCE_14_PORT    Worker port (default 8814)
//   ACCEPTANCE_14_STATE   Persistence directory (default temp dir)
//   ACCEPTANCE_14_SHOTS   Screenshot directory (default temp dir)
//   ACCEPTANCE_14_SKIP_BUILD=1  Use the existing dist/ build.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WRANGLER_BIN = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const TSC_BIN = path.join(ROOT, "node_modules", "typescript", "bin", "tsc");
const VITE_BIN = path.join(ROOT, "node_modules", "vite", "bin", "vite.js");
const TEMP_BASE = process.env.TEMP || process.env.TMP || ROOT;
const PORT = Number(process.env.ACCEPTANCE_14_PORT || "8814");
const PERSIST_DIR =
  process.env.ACCEPTANCE_14_STATE ||
  path.join(TEMP_BASE, "opencode", "notable-14-acceptance-state");
const SHOTS_DIR =
  process.env.ACCEPTANCE_14_SHOTS || path.join(TEMP_BASE, "opencode", "notable-14-shots");
const HTTP_ONLY = process.argv.includes("--http-only");

const OWNER_EMAIL = "synthetic-owner-14@example.test";
const OWNER_PASSWORD = "synthetic-owner-password-14";
const SESSION_SECRET = "synthetic-session-secret-for-local-acceptance-14";
const DAY = 86_400_000;

function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function makePng(width, height, [r, g, b]) {
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      raw[row + 1 + x * 3] = r;
      raw[row + 2 + x * 3] = g;
      raw[row + 3 + x * 3] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const PNG_BYTES = makePng(96, 48, [240, 138, 75]);
const THUMB_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#f08a4b"/></svg>';

const results = [];
function check(name, pass, detail = "") {
  results.push({ name, pass: !!pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}
function checkStatus(name, res, expected) {
  check(name, res.status === expected, `status ${res.status}, expected ${expected}`);
}
function hasNoStore(res) {
  return /no-store/i.test(res.headers.get("cache-control") || "");
}

function run(command, args, opts = {}) {
  return execFileSync(command, args, {
    cwd: ROOT,
    env: { ...process.env, CLOUDFLARE_TELEMETRY_DISABLED: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    ...opts,
  });
}

function buildApp() {
  if (process.env.ACCEPTANCE_14_SKIP_BUILD === "1") return;
  console.log("Building SPA for local Worker assets…");
  run(process.execPath, [TSC_BIN, "-b"]);
  run(process.execPath, [VITE_BIN, "build"]);
}

function migrate() {
  run(process.execPath, [
    WRANGLER_BIN,
    "d1",
    "migrations",
    "apply",
    "DB",
    "--local",
    "--persist-to",
    PERSIST_DIR,
  ]);
}

function sql(command) {
  return run(process.execPath, [
    WRANGLER_BIN,
    "d1",
    "execute",
    "DB",
    "--local",
    "--persist-to",
    PERSIST_DIR,
    "--command",
    command,
    "--json",
  ]);
}

async function startWorker(mode) {
  const args = [
    WRANGLER_BIN,
    "dev",
    "--port",
    String(PORT),
    "--local",
    "--persist-to",
    PERSIST_DIR,
    "--var",
    `SUPER_ADMIN_EMAIL:${OWNER_EMAIL}`,
    "--var",
    `SUPER_ADMIN_PASSWORD:${OWNER_PASSWORD}`,
    "--var",
    `SESSION_SECRET:${SESSION_SECRET}`,
    "--var",
    `DEPLOYMENT_MODE:${mode}`,
    "--var",
    "HOSTED_DOMAIN:localhost",
    "--show-interactive-dev-session=false",
  ];
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    env: { ...process.env, CLOUDFLARE_TELEMETRY_DISABLED: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => {
    log += String(d);
  });
  child.stderr.on("data", (d) => {
    log += String(d);
  });

  const base = `http://localhost:${PORT}`;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`wrangler dev exited early (${mode}):\n${log}`);
    }
    try {
      const resp = await fetch(`${base}/api/me`);
      if (resp.status > 0) return { child, base, mode };
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  await stopWorker({ child });
  throw new Error(`wrangler dev did not start on port ${PORT} (${mode}):\n${log}`);
}

async function stopWorker(worker) {
  if (!worker?.child) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(worker.child.pid), "/T", "/F"], {
      stdio: "ignore",
    });
  } else {
    worker.child.kill("SIGTERM");
  }
  await new Promise((resolve) => setTimeout(resolve, 900));
}

async function request(base, pathname, opts = {}) {
  const headers = new Headers(opts.headers || {});
  if (opts.cookie) headers.set("cookie", opts.cookie);
  let body = opts.body;
  if (opts.json !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(opts.json);
  }
  const resp = await fetch(`${base}${pathname}`, {
    method: opts.method || "GET",
    headers,
    body,
    redirect: "manual",
  });
  const bytes = Buffer.from(await resp.arrayBuffer());
  const text = bytes.toString("utf8");
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // Non-JSON response.
  }
  return { status: resp.status, headers: resp.headers, text, bytes, json };
}

async function login(base) {
  const res = await request(base, "/api/auth/login", {
    method: "POST",
    json: { email: OWNER_EMAIL, password: OWNER_PASSWORD },
  });
  if (res.status !== 200) {
    throw new Error(`owner login failed: ${res.status} ${res.text}`);
  }
  const setCookies =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [res.headers.get("set-cookie")].filter(Boolean);
  const cookie = setCookies
    .map((c) => c.split(";")[0])
    .filter(Boolean)
    .join("; ");
  return { cookie, user: res.json };
}

async function createFixture(base) {
  const { cookie, user } = await login(base);
  const owner = (pathname, opts = {}) => request(base, pathname, { ...opts, cookie });
  const now = Date.now();
  const future = now + 7 * DAY;
  const stamp = now.toString(36);
  const tokenSuffix = `14_${stamp}`;

  const rootFolder = (
    await owner("/api/folders", {
      method: "POST",
      json: { name: "Synthetic Share 14" },
    })
  ).json;
  const nestedFolder = (
    await owner("/api/folders", {
      method: "POST",
      json: { name: "Nested Folder", parentId: rootFolder.id },
    })
  ).json;

  const note = (
    await owner("/api/files", {
      method: "POST",
      json: { name: "Shared Note 14", kind: "notes", folderId: rootFolder.id },
    })
  ).json;
  const uploadRes = await owner(`/api/files/${note.id}/attachments?name=synthetic-diagram.png`, {
    method: "POST",
    headers: { "content-type": "image/png", "content-length": String(PNG_BYTES.length) },
    body: PNG_BYTES,
  });
  if (uploadRes.status !== 200) {
    throw new Error(`attachment upload failed: ${uploadRes.status} ${uploadRes.text}`);
  }
  const attachment = uploadRes.json;
  const attachmentPath = `/api/files/${note.id}/attachments/${attachment.id}`;
  const noteSource = [
    "# Synthetic shared note 14",
    "",
    "Original reader content kept intact.",
    "",
    `![synthetic-diagram.png](${attachmentPath})`,
  ].join("\n");
  const notePut = await owner(`/api/files/${note.id}`, {
    method: "PUT",
    headers: { "if-match": '"1"' },
    json: { kind: "notes", format: "markdown-v1", source: noteSource },
  });
  if (notePut.status !== 200) {
    throw new Error(`note save failed: ${notePut.status} ${notePut.text}`);
  }
  await owner(`/api/files/${note.id}/thumb`, {
    method: "PUT",
    headers: { "content-type": "image/svg+xml" },
    body: THUMB_SVG,
  });

  const nestedNote = (
    await owner("/api/files", {
      method: "POST",
      json: { name: "Nested Note 14", kind: "notes", folderId: nestedFolder.id },
    })
  ).json;
  const nestedPut = await owner(`/api/files/${nestedNote.id}`, {
    method: "PUT",
    headers: { "if-match": '"1"' },
    json: {
      kind: "notes",
      format: "markdown-v1",
      source: "# Nested note 14\n\nNested original content.",
    },
  });
  if (nestedPut.status !== 200) {
    throw new Error(`nested note save failed: ${nestedPut.status}`);
  }

  const site = (
    await owner("/api/files", {
      method: "POST",
      json: { name: "Shared Site 14", kind: "static-site", folderId: rootFolder.id },
    })
  ).json;
  const siteForm = new FormData();
  siteForm.append(
    "file",
    new Blob(["<h1>Synthetic static site 14</h1>"], { type: "text/html" }),
    "index.html",
  );
  const siteUpload = await owner(`/api/files/${site.id}/assets`, {
    method: "POST",
    body: siteForm,
  });
  if (siteUpload.status !== 200) {
    throw new Error(`static site upload failed: ${siteUpload.status} ${siteUpload.text}`);
  }
  const siteManifest = (await owner(`/api/files/${site.id}/manifest`)).json;
  const siteHtml = "<h1>Synthetic static site 14</h1>";

  const uploaded = await owner("/api/files/upload?name=synthetic-image.png", {
    method: "POST",
    headers: { "content-type": "image/png" },
    body: PNG_BYTES,
  });
  if (uploaded.status !== 201 && uploaded.status !== 200) {
    throw new Error(`uploaded file create failed: ${uploaded.status} ${uploaded.text}`);
  }
  const uploadedFile = uploaded.json;
  const moveIn = await owner(`/api/files/${uploadedFile.id}`, {
    method: "PATCH",
    json: { folderId: nestedFolder.id },
  });
  if (moveIn.status !== 200) {
    throw new Error(`move uploaded file failed: ${moveIn.status} ${moveIn.text}`);
  }

  const outsideNote = (
    await owner("/api/files", {
      method: "POST",
      json: { name: "Outside Note 14", kind: "notes", folderId: null },
    })
  ).json;
  await owner(`/api/files/${outsideNote.id}`, {
    method: "PUT",
    headers: { "if-match": '"1"' },
    json: {
      kind: "notes",
      format: "markdown-v1",
      source: "# Outside note 14\n\nOutside private content.",
    },
  });
  await owner(`/api/files/${outsideNote.id}/thumb`, {
    method: "PUT",
    headers: { "content-type": "image/svg+xml" },
    body: THUMB_SVG,
  });

  const ownerEditNote = (
    await owner("/api/files", {
      method: "POST",
      json: { name: "Owner Edit Note 14", kind: "notes", folderId: null },
    })
  ).json;
  await owner(`/api/files/${ownerEditNote.id}`, {
    method: "PUT",
    headers: { "if-match": '"1"' },
    json: {
      kind: "notes",
      format: "markdown-v1",
      source: "# Owner edit note 14\n\nOwner can still edit this note.",
    },
  });
  await owner(`/api/files/${ownerEditNote.id}/thumb`, {
    method: "PUT",
    headers: { "content-type": "image/svg+xml" },
    body: THUMB_SVG,
  });

  // New visitor links, created through the owner API.
  const newFileShare = (
    await owner(`/api/files/${note.id}/shares`, {
      method: "POST",
      json: {
        allowDownload: true,
        expiresAt: future,
        label: "acceptance-new-file",
      },
    })
  ).json;
  const newFolderShare = (
    await owner(`/api/folders/${rootFolder.id}/shares`, {
      method: "POST",
      json: {
        allowDownload: true,
        expiresAt: future,
        label: "acceptance-new-folder",
      },
    })
  ).json;
  // The self-hosted pass revokes its folder link during revocation checks,
  // so hosted mode gets its own active folder link from the same fixture.
  const hostedFolderShare = (
    await owner(`/api/folders/${rootFolder.id}/shares`, {
      method: "POST",
      json: {
        allowDownload: true,
        expiresAt: future,
        label: "acceptance-hosted-folder",
      },
    })
  ).json;
  const noDownloadShare = (
    await owner(`/api/files/${note.id}/shares`, {
      method: "POST",
      json: {
        allowDownload: false,
        expiresAt: future,
        label: "acceptance-no-download",
      },
    })
  ).json;
  const staticFileShare = (
    await owner(`/api/files/${site.id}/shares`, {
      method: "POST",
      json: {
        allowDownload: true,
        expiresAt: future,
        label: "acceptance-static-file",
      },
    })
  ).json;
  const expiredReadShare = (
    await owner(`/api/files/${note.id}/shares`, {
      method: "POST",
      json: {
        allowDownload: true,
        expiresAt: now - 60_000,
        label: "acceptance-expired-read",
      },
    })
  ).json;
  const expiredFolderShare = (
    await owner(`/api/folders/${rootFolder.id}/shares`, {
      method: "POST",
      json: {
        allowDownload: true,
        expiresAt: now - 60_000,
        label: "acceptance-expired-folder",
      },
    })
  ).json;

  // Legacy rows stored directly with permission = 'write'. They model links
  // issued by the old write-share implementation and must remain read-only.
  const legacyFile = {
    token: `legacy_write_file_${tokenSuffix}`,
    expiresAt: future,
    label: "acceptance-legacy-write-file",
  };
  const legacyFolder = {
    token: `legacy_write_folder_${tokenSuffix}`,
    expiresAt: future,
    label: "acceptance-legacy-write-folder",
  };
  const legacyNoDownload = {
    token: `legacy_write_nodl_${tokenSuffix}`,
    expiresAt: future,
    label: "acceptance-legacy-write-nodownload",
  };
  const legacyExpired = {
    token: `legacy_write_expired_${tokenSuffix}`,
    expiresAt: now - 60_000,
    label: "acceptance-legacy-write-expired",
  };
  const legacyRevoked = {
    token: `legacy_write_revoked_${tokenSuffix}`,
    expiresAt: future,
    label: "acceptance-legacy-write-revoked",
  };
  const insertShare = (row) => {
    const revokedAt = row.revoked ? now - 30_000 : null;
    sql(
      `INSERT INTO shares (token, owner, target_type, target_id, permission, allow_download, label, created_at, expires_at, revoked_at, last_accessed_at) VALUES ('${row.token}', '${user.id}', '${row.targetType}', '${row.targetId}', 'write', ${row.allowDownload ? 1 : 0}, '${row.label}', ${now - 120_000}, ${row.expiresAt}, ${revokedAt ?? "NULL"}, NULL);`,
    );
  };
  insertShare({
    ...legacyFile,
    targetType: "file",
    targetId: note.id,
    allowDownload: true,
  });
  insertShare({
    ...legacyFolder,
    targetType: "folder",
    targetId: rootFolder.id,
    allowDownload: true,
  });
  insertShare({
    ...legacyNoDownload,
    targetType: "file",
    targetId: note.id,
    allowDownload: false,
  });
  insertShare({
    ...legacyExpired,
    targetType: "file",
    targetId: note.id,
    allowDownload: true,
  });
  insertShare({
    ...legacyRevoked,
    targetType: "file",
    targetId: note.id,
    allowDownload: true,
    revoked: true,
  });

  return {
    cookie,
    user,
    now,
    future,
    rootFolder,
    nestedFolder,
    note,
    attachment,
    attachmentPath,
    noteSource,
    nestedNote,
    site,
    siteManifest,
    siteHtml,
    uploadedFile,
    outsideNote,
    ownerEditNote,
    newFileShare,
    newFolderShare,
    hostedFolderShare,
    noDownloadShare,
    staticFileShare,
    expiredReadShare,
    expiredFolderShare,
    legacyFile,
    legacyFolder,
    legacyNoDownload,
    legacyExpired,
    legacyRevoked,
  };
}

async function verifyOwnerApiWritesRejected(base, fx) {
  const owner = (pathname, opts = {}) => request(base, pathname, { ...opts, cookie: fx.cookie });
  const createWrite = await owner(`/api/files/${fx.note.id}/shares`, {
    method: "POST",
    json: { permission: "write", label: "should-not-exist-create" },
  });
  check(
    "owner API rejects creating a write share",
    createWrite.status === 400,
    `status ${createWrite.status}`,
  );

  const patchWrite = await owner(`/api/shares/${fx.newFileShare.token}`, {
    method: "PATCH",
    json: { permission: "write" },
  });
  check(
    "owner API rejects patching a share to write",
    patchWrite.status === 400,
    `status ${patchWrite.status}`,
  );

  const list = await owner(`/api/files/${fx.note.id}/shares`);
  const tokens = list.json?.tokens ?? [];
  check(
    "owner share list exposes only read access",
    tokens.every((s) => s.permission === "read"),
    tokens.map((s) => s.permission).join(","),
  );
  check(
    "rejected write-share request created nothing",
    !tokens.some((s) => s.label === "should-not-exist-create"),
  );
}

async function verifyActiveReads(base, fx, mode) {
  const prefix = `[${mode}]`;
  const anon = (pathname, opts = {}) => request(base, pathname, opts);

  // New file link: content, headers, expiry, download.
  const fileRead = await anon(`/api/share/${fx.newFileShare.token}`);
  checkStatus(`${prefix} new file link reads note`, fileRead, 200);
  check(
    `${prefix} new file link is read-only and uncached`,
    fileRead.headers.get("x-share-permission") === "read" && hasNoStore(fileRead),
    `permission=${fileRead.headers.get("x-share-permission")} cache=${fileRead.headers.get("cache-control")}`,
  );
  check(
    `${prefix} new file link returns original markdown`,
    fileRead.json?.kind === "notes" && fileRead.json?.source === fx.noteSource,
  );
  check(
    `${prefix} new file link preserves expiry`,
    fileRead.headers.get("x-share-expires-at") === String(fx.future),
  );

  // Legacy write file link opens read-only.
  const legacyRead = await anon(`/api/share/${fx.legacyFile.token}`);
  checkStatus(`${prefix} legacy write file link reads note`, legacyRead, 200);
  check(
    `${prefix} legacy write file link reports read-only`,
    legacyRead.headers.get("x-share-permission") === "read" &&
      legacyRead.json?.source === fx.noteSource &&
      hasNoStore(legacyRead),
    `permission=${legacyRead.headers.get("x-share-permission")}`,
  );
  check(
    `${prefix} legacy write file link preserves expiry`,
    legacyRead.headers.get("x-share-expires-at") === String(fx.legacyFile.expiresAt),
  );

  // Download settings.
  const noDownload = await anon(`/api/share/${fx.noDownloadShare.token}`);
  const noDownloadFile = await anon(`/api/share/${fx.noDownloadShare.token}/download`);
  check(
    `${prefix} new link keeps downloads disabled`,
    noDownload.status === 200 &&
      noDownload.headers.get("x-share-allow-download") === "0" &&
      noDownloadFile.status === 403,
    `header=${noDownload.headers.get("x-share-allow-download")} download=${noDownloadFile.status}`,
  );
  const legacyNoDownload = await anon(`/api/share/${fx.legacyNoDownload.token}`);
  const legacyNoDownloadFile = await anon(`/api/share/${fx.legacyNoDownload.token}/download`);
  check(
    `${prefix} legacy write link keeps downloads disabled`,
    legacyNoDownload.status === 200 &&
      legacyNoDownload.headers.get("x-share-allow-download") === "0" &&
      legacyNoDownloadFile.status === 403,
    `header=${legacyNoDownload.headers.get("x-share-allow-download")} download=${legacyNoDownloadFile.status}`,
  );

  // Attachment (inline preview) and thumbnail secondary reads.
  const attachment = await anon(
    `/api/share/${fx.newFileShare.token}/files/${fx.note.id}/attachments/${fx.attachment.id}`,
  );
  check(
    `${prefix} file link serves note attachment with original bytes`,
    attachment.status === 200 &&
      Buffer.compare(attachment.bytes, PNG_BYTES) === 0 &&
      hasNoStore(attachment),
    `status=${attachment.status} cache=${attachment.headers.get("cache-control")}`,
  );
  const thumb = await anon(`/api/share/${fx.newFileShare.token}/thumb`);
  check(
    `${prefix} file link thumbnail is readable without stale caching`,
    thumb.status === 200 && hasNoStore(thumb),
    `status=${thumb.status} cache=${thumb.headers.get("cache-control")}`,
  );

  // Folder link: listing, nested membership, child file, attachment, thumb, raw.
  const folder = await anon(`/api/share/${fx.newFolderShare.token}`);
  checkStatus(`${prefix} new folder link reads folder`, folder, 200);
  check(
    `${prefix} new folder link reports read-only and original root`,
    folder.json?.share?.permission === "read" &&
      folder.json?.share?.allowDownload === true &&
      folder.json?.share?.expiresAt === fx.future &&
      folder.json?.root?.id === fx.rootFolder.id &&
      hasNoStore(folder),
    `permission=${folder.json?.share?.permission} cache=${folder.headers.get("cache-control")}`,
  );
  const listedIds = new Set((folder.json?.files ?? []).map((f) => f.id));
  check(
    `${prefix} folder listing includes only subtree files`,
    listedIds.has(fx.note.id) &&
      listedIds.has(fx.nestedNote.id) &&
      listedIds.has(fx.uploadedFile.id) &&
      !listedIds.has(fx.outsideNote.id),
  );

  const nestedRead = await anon(`/api/share/${fx.newFolderShare.token}/files/${fx.nestedNote.id}`);
  check(
    `${prefix} folder link reads nested file read-only`,
    nestedRead.status === 200 &&
      nestedRead.headers.get("x-share-permission") === "read" &&
      nestedRead.json?.source === "# Nested note 14\n\nNested original content." &&
      hasNoStore(nestedRead),
    `status=${nestedRead.status}`,
  );
  const folderAtt = await anon(
    `/api/share/${fx.newFolderShare.token}/files/${fx.note.id}/attachments/${fx.attachment.id}`,
  );
  check(
    `${prefix} folder link serves in-subtree attachment`,
    folderAtt.status === 200 && hasNoStore(folderAtt),
    `status=${folderAtt.status}`,
  );
  const folderThumb = await anon(`/api/share/${fx.newFolderShare.token}/files/${fx.note.id}/thumb`);
  check(
    `${prefix} folder link thumbnail is readable without stale caching`,
    folderThumb.status === 200 && hasNoStore(folderThumb),
    `status=${folderThumb.status} cache=${folderThumb.headers.get("cache-control")}`,
  );
  const folderRaw = await anon(
    `/api/share/${fx.newFolderShare.token}/files/${fx.uploadedFile.id}/raw`,
  );
  check(
    `${prefix} folder link serves in-subtree raw file`,
    folderRaw.status === 200 &&
      Buffer.compare(folderRaw.bytes, PNG_BYTES) === 0 &&
      hasNoStore(folderRaw),
    `status=${folderRaw.status}`,
  );
  const folderDownload = await anon(
    `/api/share/${fx.newFolderShare.token}/files/${fx.uploadedFile.id}/download`,
  );
  check(
    `${prefix} folder link download honors allow-download`,
    folderDownload.status === 200,
    `status=${folderDownload.status}`,
  );

  // Legacy write folder link opens read-only and has the same subtree rules.
  const legacyFolder = await anon(`/api/share/${fx.legacyFolder.token}`);
  check(
    `${prefix} legacy write folder link opens read-only`,
    legacyFolder.status === 200 &&
      legacyFolder.json?.share?.permission === "read" &&
      legacyFolder.json?.share?.expiresAt === fx.legacyFolder.expiresAt &&
      hasNoStore(legacyFolder),
    `status=${legacyFolder.status} permission=${legacyFolder.json?.share?.permission}`,
  );
  const legacyFolderChild = await anon(`/api/share/${fx.legacyFolder.token}/files/${fx.note.id}`);
  check(
    `${prefix} legacy write folder link reads child read-only`,
    legacyFolderChild.status === 200 &&
      legacyFolderChild.headers.get("x-share-permission") === "read" &&
      legacyFolderChild.json?.source === fx.noteSource,
    `status=${legacyFolderChild.status}`,
  );

  // Subtree containment checks on every read path.
  const outsideViaFolder = await anon(
    `/api/share/${fx.newFolderShare.token}/files/${fx.outsideNote.id}`,
  );
  const outsideThumbViaFolder = await anon(
    `/api/share/${fx.newFolderShare.token}/files/${fx.outsideNote.id}/thumb`,
  );
  const outsideDownloadViaFolder = await anon(
    `/api/share/${fx.newFolderShare.token}/files/${fx.outsideNote.id}/download`,
  );
  const outsideRenderViaFolder = await anon(
    `/api/share/${fx.newFolderShare.token}/files/${fx.outsideNote.id}/render-session`,
    { method: "POST", json: {} },
  );
  const outsideAttachmentViaFolder = await anon(
    `/api/share/${fx.newFolderShare.token}/files/${fx.outsideNote.id}/attachments/${fx.attachment.id}`,
  );
  check(
    `${prefix} folder link rejects out-of-subtree reads`,
    outsideViaFolder.status === 404 &&
      outsideThumbViaFolder.status === 404 &&
      outsideDownloadViaFolder.status === 404 &&
      outsideRenderViaFolder.status === 404 &&
      outsideAttachmentViaFolder.status === 404,
    `${outsideViaFolder.status}/${outsideThumbViaFolder.status}/${outsideDownloadViaFolder.status}/${outsideRenderViaFolder.status}/${outsideAttachmentViaFolder.status}`,
  );
  const fileTokenOtherFile = await anon(
    `/api/share/${fx.newFileShare.token}/files/${fx.nestedNote.id}`,
  );
  check(
    `${prefix} file link cannot read another file`,
    fileTokenOtherFile.status === 404,
    `status ${fileTokenOtherFile.status}`,
  );

  // Moving a file out of the shared subtree immediately stops reads, and
  // moving it back restores them. Owner workspace sessions exist in
  // self-hosted mode; hosted mode verifies membership with the outside note.
  if (mode === "self-hosted") {
    const owner = (pathname, opts = {}) => request(base, pathname, { ...opts, cookie: fx.cookie });
    await owner(`/api/files/${fx.uploadedFile.id}`, { method: "PATCH", json: { folderId: null } });
    const afterMoveOut = await anon(
      `/api/share/${fx.newFolderShare.token}/files/${fx.uploadedFile.id}/raw`,
    );
    check(
      `${prefix} folder link stops reading after item leaves subtree`,
      afterMoveOut.status === 404,
      `status ${afterMoveOut.status}`,
    );
    await owner(`/api/files/${fx.uploadedFile.id}`, {
      method: "PATCH",
      json: { folderId: fx.nestedFolder.id },
    });
    const afterMoveBack = await anon(
      `/api/share/${fx.newFolderShare.token}/files/${fx.uploadedFile.id}/raw`,
    );
    check(
      `${prefix} folder link resumes reading after item returns to subtree`,
      afterMoveBack.status === 200,
      `status ${afterMoveBack.status}`,
    );
  }

  // Static-site render session + signed secondary asset.
  const staticRead = await anon(`/api/share/${fx.staticFileShare.token}`);
  const staticSession = await anon(`/api/share/${fx.staticFileShare.token}/render-session`, {
    method: "POST",
    json: {},
  });
  const staticAssetUrl =
    staticSession.status === 200
      ? `${staticSession.json.prefix}${fx.siteManifest.entry}`
      : "/missing";
  const staticAsset = await anon(staticAssetUrl);
  check(
    `${prefix} static-site file link reads manifest and signed asset`,
    staticRead.status === 200 &&
      staticRead.json?.kind === "static-site" &&
      staticSession.status === 200 &&
      staticAsset.status === 200 &&
      staticAsset.text === fx.siteHtml &&
      hasNoStore(staticAsset),
    `read=${staticRead.status} session=${staticSession.status} asset=${staticAsset.status} cache=${staticAsset.headers.get("cache-control")}`,
  );
  const folderStaticSession = await anon(
    `/api/share/${fx.newFolderShare.token}/files/${fx.site.id}/render-session`,
    { method: "POST", json: {} },
  );
  const folderStaticAsset = await anon(
    folderStaticSession.status === 200
      ? `${folderStaticSession.json.prefix}${fx.siteManifest.entry}`
      : "/missing",
  );
  check(
    `${prefix} folder link reads static-site child signed asset`,
    folderStaticSession.status === 200 &&
      folderStaticAsset.status === 200 &&
      folderStaticAsset.text === fx.siteHtml &&
      hasNoStore(folderStaticAsset),
    `session=${folderStaticSession.status} asset=${folderStaticAsset.status}`,
  );
}

async function verifyInactiveTokens(base, fx, mode) {
  const prefix = `[${mode}]`;
  const anon = (pathname, opts = {}) => request(base, pathname, opts);
  const expiredTokens = [
    ["expired read file", fx.expiredReadShare.token],
    ["expired read folder", fx.expiredFolderShare.token],
    ["expired legacy write", fx.legacyExpired.token],
  ];
  for (const [label, token] of expiredTokens) {
    const read = await anon(`/api/share/${token}`);
    const thumb = await anon(`/api/share/${token}/thumb`);
    const attachment = await anon(
      `/api/share/${token}/files/${fx.note.id}/attachments/${fx.attachment.id}`,
    );
    const session = await anon(`/api/share/${token}/render-session`, {
      method: "POST",
      json: {},
    });
    check(
      `${prefix} ${label} link stays unavailable`,
      read.status === 404 &&
        thumb.status === 404 &&
        attachment.status === 404 &&
        session.status === 404,
      `${read.status}/${thumb.status}/${attachment.status}/${session.status}`,
    );
  }
  const revokedChecks = [
    await anon(`/api/share/${fx.legacyRevoked.token}`),
    await anon(`/api/share/${fx.legacyRevoked.token}/thumb`),
    await anon(
      `/api/share/${fx.legacyRevoked.token}/files/${fx.note.id}/attachments/${fx.attachment.id}`,
    ),
    await anon(`/api/share/${fx.legacyRevoked.token}/files/${fx.note.id}`),
    await anon(`/api/share/${fx.legacyRevoked.token}/render-session`, {
      method: "POST",
      json: {},
    }),
  ];
  check(
    `${prefix} revoked legacy write link stays unavailable on every read path`,
    revokedChecks.every((r) => r.status === 404),
    revokedChecks.map((r) => r.status).join("/"),
  );
}

async function verifyDirectWritesRejected(base, fx, mode) {
  const prefix = `[${mode}]`;
  const owner = (pathname, opts = {}) => request(base, pathname, { ...opts, cookie: fx.cookie });

  const activeCases = [
    ["new file", fx.newFileShare.token, 403],
    ["legacy write file", fx.legacyFile.token, 403],
    ["new folder", fx.newFolderShare.token, 403],
    ["legacy write folder", fx.legacyFolder.token, 403],
    ["expired read", fx.expiredReadShare.token, 404],
    ["expired legacy write", fx.legacyExpired.token, 404],
    ["revoked legacy write", fx.legacyRevoked.token, 404],
  ];

  const writeBody = {
    kind: "notes",
    format: "markdown-v1",
    source: "# Tampered by visitor\n\nThis must never persist.",
  };
  const evilPng = Buffer.from(PNG_BYTES);

  for (const [label, token, expected] of activeCases) {
    const attempts = [
      ["save file share", `/api/share/${token}`, "PUT", { json: writeBody }],
      [
        "create folder child",
        `/api/share/${token}/files`,
        "POST",
        {
          json: { name: "Evil File", kind: "notes", folderId: fx.rootFolder.id },
        },
      ],
      [
        "create folder",
        `/api/share/${token}/folders`,
        "POST",
        {
          json: { name: "Evil Folder", parentId: fx.rootFolder.id },
        },
      ],
      [
        "upload attachment",
        `/api/share/${token}/files/${fx.note.id}/attachments?name=evil.png`,
        "POST",
        {
          headers: { "content-type": "image/png", "content-length": String(evilPng.length) },
          body: evilPng,
        },
      ],
      ["save folder child", `/api/share/${token}/files/${fx.note.id}`, "PUT", { json: writeBody }],
      ["trash folder child", `/api/share/${token}/files/${fx.note.id}`, "DELETE", {}],
      ["patch token", `/api/share/${token}`, "PATCH", { json: { name: "Evil" } }],
    ];

    let allRejected = true;
    let sawExpected = true;
    for (const [name, pathname, method, opts] of attempts) {
      const res = await request(base, pathname, { ...opts, method });
      if (res.status < 400) allRejected = false;
      if (res.status !== expected) {
        sawExpected = false;
        console.log(`  detail: ${label} ${name} status ${res.status}, expected ${expected}`);
      }
    }
    check(
      `${prefix} token writes rejected for ${label} link`,
      allRejected && sawExpected,
      `expected every attempt ${expected}`,
    );

    // A stale owner cookie must not upgrade a token request into an owner write.
    if (expected === 403) {
      const res = await request(base, `/api/share/${token}`, {
        method: "PUT",
        cookie: fx.cookie,
        json: writeBody,
      });
      check(
        `${prefix} token write with session cookie still rejected for ${label} link`,
        res.status === 403,
        `status ${res.status}`,
      );
    }
  }

  // Unknown tokens stay opaque 404 on writes.
  const unknown = await request(base, "/api/share/not-a-real-token-14", {
    method: "PUT",
    json: writeBody,
  });
  check(
    `${prefix} unknown token writes return 404`,
    unknown.status === 404,
    `status ${unknown.status}`,
  );

  // Owner workspace writes still work where local sessions are enabled
  // (hosted mode deliberately closes local password sessions).
  if (mode === "self-hosted") {
    const beforeOwnerWrite = await owner(`/api/files/${fx.ownerEditNote.id}`);
    const beforeVersion = Number(beforeOwnerWrite.headers.get("x-file-version") || "2");
    const ownerWrite = await owner(`/api/files/${fx.ownerEditNote.id}`, {
      method: "PUT",
      headers: { "if-match": `"${beforeVersion}"` },
      json: {
        kind: "notes",
        format: "markdown-v1",
        source: "# Owner edit note 14\n\nOwner can still edit this note. Server owner write works.",
      },
    });
    check(
      `${prefix} authenticated owner can still save workspace files`,
      ownerWrite.status === 200,
      `status ${ownerWrite.status}`,
    );
    // Restore owner edit fixture for deterministic browser assertions.
    if (ownerWrite.status === 200) {
      await owner(`/api/files/${fx.ownerEditNote.id}`, {
        method: "PUT",
        headers: { "if-match": `"${ownerWrite.json?.version ?? 3}"` },
        json: {
          kind: "notes",
          format: "markdown-v1",
          source: "# Owner edit note 14\n\nOwner can still edit this note.",
        },
      });
    }
  }
}

async function verifyOriginalUnchanged(base, fx, mode) {
  const prefix = `[${mode}]`;
  if (mode !== "self-hosted") {
    // Hosted mode closes local password sessions; verify through live read links.
    const note = await request(base, `/api/share/${fx.newFileShare.token}`);
    check(
      `${prefix} original note content is unchanged`,
      note.status === 200 && note.json?.source === fx.noteSource && note.json?.kind === "notes",
      `status=${note.status}`,
    );
    const att = await request(
      base,
      `/api/share/${fx.newFileShare.token}/files/${fx.note.id}/attachments/${fx.attachment.id}`,
    );
    check(
      `${prefix} original attachment is still present`,
      att.status === 200 && Buffer.compare(att.bytes, PNG_BYTES) === 0,
      `status=${att.status}`,
    );
    const nested = await request(
      base,
      `/api/share/${fx.newFolderShare.token}/files/${fx.nestedNote.id}`,
    );
    check(
      `${prefix} nested note content is unchanged`,
      nested.status === 200 &&
        nested.json?.source === "# Nested note 14\n\nNested original content.",
      `status=${nested.status}`,
    );
    const folder = await request(base, `/api/share/${fx.newFolderShare.token}`);
    const names = (folder.json?.files ?? []).map((f) => f.name).sort();
    check(
      `${prefix} shared folder has no visitor-created files`,
      folder.status === 200 &&
        names.join(",") ===
          ["Nested Note 14", "Shared Note 14", "Shared Site 14", "synthetic-image.png"].join(","),
      names.join(","),
    );
    return;
  }

  const owner = (pathname, opts = {}) => request(base, pathname, { ...opts, cookie: fx.cookie });
  const note = await owner(`/api/files/${fx.note.id}`);
  check(
    `${prefix} original note content is unchanged`,
    note.status === 200 && note.json?.source === fx.noteSource && note.json?.kind === "notes",
    `status=${note.status}`,
  );
  const att = await owner(`/api/files/${fx.note.id}/attachments/${fx.attachment.id}`);
  check(
    `${prefix} original attachment is still present`,
    att.status === 200 && Buffer.compare(att.bytes, PNG_BYTES) === 0,
    `status=${att.status}`,
  );
  const attList = await owner(`/api/files/${fx.note.id}/attachments`);
  check(
    `${prefix} original note has exactly the original attachment`,
    attList.status === 200 &&
      attList.json?.attachments?.length === 1 &&
      attList.json.attachments[0].id === fx.attachment.id,
    `count=${attList.json?.attachments?.length}`,
  );
  const nested = await owner(`/api/files/${fx.nestedNote.id}`);
  check(
    `${prefix} nested note content is unchanged`,
    nested.status === 200 && nested.json?.source === "# Nested note 14\n\nNested original content.",
  );
  const children = await owner(`/api/files?folderId=${fx.rootFolder.id}`);
  const names = (children.json?.files ?? []).map((f) => f.name).sort();
  check(
    `${prefix} shared folder has no visitor-created files`,
    children.status === 200 && names.join(",") === ["Shared Note 14", "Shared Site 14"].join(","),
    names.join(","),
  );
  const rootFiles = await owner("/api/files?folderId=root");
  check(
    `${prefix} root has no visitor-created files`,
    !(rootFiles.json?.files ?? []).some((f) => f.name === "Evil File"),
  );
  const folders = await owner("/api/folders");
  check(
    `${prefix} no visitor-created folders exist`,
    !(folders.json?.folders ?? []).some((f) => f.name === "Evil Folder"),
  );
  const trash = await owner("/api/trash");
  check(
    `${prefix} visitor attempts did not trash anything`,
    (trash.json?.items ?? []).length === 0,
    `items=${trash.json?.items?.length}`,
  );
}

async function verifyRevocationAndCache(base, fx, mode) {
  const prefix = `[${mode}]`;
  const anon = (pathname, opts = {}) => request(base, pathname, opts);
  const owner = (pathname, opts = {}) => request(base, pathname, { ...opts, cookie: fx.cookie });

  // Mint disposable links for this mode so revocation is tested from a live state.
  const revocableFile = (
    await owner(`/api/files/${fx.note.id}/shares`, {
      method: "POST",
      json: {
        allowDownload: true,
        expiresAt: fx.future,
        label: `acceptance-revocable-file-${mode}`,
      },
    })
  ).json;
  const revocableStatic = (
    await owner(`/api/files/${fx.site.id}/shares`, {
      method: "POST",
      json: {
        allowDownload: true,
        expiresAt: fx.future,
        label: `acceptance-revocable-static-${mode}`,
      },
    })
  ).json;

  // Warm the caches for the revocable file share, then revoke it.
  const warmRead = await anon(`/api/share/${revocableFile.token}`);
  const warmThumb = await anon(`/api/share/${revocableFile.token}/thumb`);
  const warmAtt = await anon(
    `/api/share/${revocableFile.token}/files/${fx.note.id}/attachments/${fx.attachment.id}`,
  );
  const revoke = await owner(`/api/shares/${revocableFile.token}`, {
    method: "DELETE",
  });
  const afterRead = await anon(`/api/share/${revocableFile.token}`);
  const afterThumb = await anon(`/api/share/${revocableFile.token}/thumb`);
  const afterAtt = await anon(
    `/api/share/${revocableFile.token}/files/${fx.note.id}/attachments/${fx.attachment.id}`,
  );
  check(
    `${prefix} revoking a file link stops every read path`,
    warmRead.status === 200 &&
      warmThumb.status === 200 &&
      warmAtt.status === 200 &&
      revoke.status === 200 &&
      afterRead.status === 404 &&
      afterThumb.status === 404 &&
      afterAtt.status === 404,
    `warm=${warmRead.status}/${warmThumb.status}/${warmAtt.status} after=${afterRead.status}/${afterThumb.status}/${afterAtt.status}`,
  );

  // Warm the signed static-site asset, then revoke its share.
  const warmSession = await anon(`/api/share/${revocableStatic.token}/render-session`, {
    method: "POST",
    json: {},
  });
  const signedAssetUrl =
    warmSession.status === 200 ? `${warmSession.json.prefix}${fx.siteManifest.entry}` : "/missing";
  const warmAsset = await anon(signedAssetUrl);
  const revokeStatic = await owner(`/api/shares/${revocableStatic.token}`, {
    method: "DELETE",
  });
  const afterAsset = await anon(signedAssetUrl);
  const afterSession = await anon(`/api/share/${revocableStatic.token}/render-session`, {
    method: "POST",
    json: {},
  });
  check(
    `${prefix} revoking a static-site link kills signed assets and sessions`,
    warmAsset.status === 200 &&
      revokeStatic.status === 200 &&
      afterAsset.status === 403 &&
      afterSession.status === 404,
    `warm=${warmAsset.status} afterAsset=${afterAsset.status} afterSession=${afterSession.status}`,
  );

  // Revoking the shared folder stops descendants and attachments too.
  const warmFolder = await anon(`/api/share/${fx.newFolderShare.token}`);
  const sweepSession = await anon(
    `/api/share/${fx.newFolderShare.token}/files/${fx.site.id}/render-session`,
    { method: "POST", json: {} },
  );
  const sweepAssetUrl =
    sweepSession.status === 200
      ? `${sweepSession.json.prefix}${fx.siteManifest.entry}`
      : "/missing";
  const warmSweepAsset = await anon(sweepAssetUrl);
  const revokeFolder = await owner(`/api/shares/${fx.newFolderShare.token}`, {
    method: "DELETE",
  });
  const afterFolder = await anon(`/api/share/${fx.newFolderShare.token}`);
  const afterFolderChild = await anon(`/api/share/${fx.newFolderShare.token}/files/${fx.note.id}`);
  const afterFolderAtt = await anon(
    `/api/share/${fx.newFolderShare.token}/files/${fx.note.id}/attachments/${fx.attachment.id}`,
  );
  const afterFolderAsset = await anon(sweepAssetUrl);
  check(
    `${prefix} revoking a folder link stops listing, children, attachments and signed assets`,
    warmFolder.status === 200 &&
      warmSweepAsset.status === 200 &&
      revokeFolder.status === 200 &&
      afterFolder.status === 404 &&
      afterFolderChild.status === 404 &&
      afterFolderAtt.status === 404 &&
      afterFolderAsset.status === 403,
    `warm=${warmFolder.status}/${warmSweepAsset.status} after=${afterFolder.status}/${afterFolderChild.status}/${afterFolderAtt.status}/${afterFolderAsset.status}`,
  );
}

async function browserJourney(base, fx, mode) {
  const { chromium } = await import("playwright");
  const prefix = `[${mode}]`;
  mkdirSync(SHOTS_DIR, { recursive: true });
  const browser = await chromium.launch({
    headless: true,
    args: ["--disable-dev-shm-usage"],
  });
  try {
    // ── Anonymous visitor: new & legacy write links ──────────────────
    const anonContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await anonContext.newPage();
    page.setDefaultTimeout(20_000);
    const mutationRequests = [];
    page.on("request", (req) => {
      const url = new URL(req.url());
      const writeMethod =
        req.method() === "PUT" ||
        req.method() === "POST" ||
        req.method() === "PATCH" ||
        req.method() === "DELETE";
      if (!writeMethod) return;
      if (!url.pathname.startsWith("/api/share/") && !url.pathname.startsWith("/api/files")) {
        return;
      }
      // render-session is a read action that mints a signed preview prefix.
      if (url.pathname.endsWith("/render-session")) return;
      // Never print share tokens in test output.
      const safePath = url.pathname.replace(/^\/api\/share\/[^/]+/, "/api/share/:token");
      mutationRequests.push(`${req.method()} ${safePath}`);
    });

    const openSharedNote = async (token, label) => {
      await page.goto(`${base}/share/${token}`);
      await page.locator(".inkwell-crepe[data-ready='true']").waitFor();
      await page.getByText("Original reader content kept intact.").waitFor();
      const chip = await page.getByTestId("editor-visitor-chip").textContent();
      const readOnly = await page.locator(".inkwell-crepe").first().getAttribute("data-readonly");
      const bodyText = await page.locator("body").innerText();
      check(
        `${prefix} browser ${label} note renders read-only`,
        chip?.includes("View only") &&
          !bodyText.includes("Can edit") &&
          readOnly === "true" &&
          (await page.getByTestId("editor-save-state").count()) === 0,
        `chip=${chip?.trim()} readonly=${readOnly}`,
      );
      // The embedded note image resolves through the share-token attachment
      // route and loads successfully.
      await page.locator(".inkwell-crepe img").first().waitFor();
      const imgOk = await page
        .waitForFunction(
          () => {
            const img = document.querySelector(".inkwell-crepe img");
            return !!img && img.complete && img.naturalWidth > 0;
          },
          null,
          { timeout: 20_000 },
        )
        .then(
          () => true,
          () => false,
        );
      check(`${prefix} browser ${label} note attachment renders`, imgOk);
      await page.screenshot({
        path: path.join(SHOTS_DIR, `${mode}-${label}-note.png`),
        fullPage: true,
      });
    };

    await openSharedNote(fx.newFileShare.token, "new-link");
    await openSharedNote(fx.legacyFile.token, "legacy-write-link");

    // Folder visit with new and legacy write folder links.
    const openSharedFolder = async (token, label) => {
      await page.goto(`${base}/share/${token}`);
      await page.getByText("Synthetic Share 14").first().waitFor();
      await page.getByText("Shared Note 14").first().waitFor();
      const banner = await page.getByTestId("share-banner").innerText();
      const bodyText = await page.locator("body").innerText();
      check(
        `${prefix} browser ${label} folder renders read-only`,
        banner.includes("View only") &&
          !banner.includes("Can edit") &&
          !bodyText.includes("open a file to edit it"),
        banner.replace(/\s+/g, " ").trim(),
      );
      await page.screenshot({
        path: path.join(SHOTS_DIR, `${mode}-${label}-folder.png`),
        fullPage: true,
      });
    };
    await openSharedFolder(fx.newFolderShare.token, "new-link");
    await openSharedFolder(fx.legacyFolder.token, "legacy-write-link");

    // Active static-site share redirects to the isolated signed site.
    await page.goto(`${base}/share/${fx.staticFileShare.token}`);
    await page.getByRole("heading", { name: "Synthetic static site 14" }).waitFor();
    check(
      `${prefix} browser static-site share renders the site directly`,
      page.url().includes("/shared/") &&
        !(await page.locator("body").innerText()).includes("Can edit"),
    );
    await page.screenshot({
      path: path.join(SHOTS_DIR, `${mode}-static-site-link.png`),
      fullPage: true,
    });

    // Expired and revoked links fail closed in the browser.
    for (const [label, token] of [
      ["expired-link", fx.expiredReadShare.token],
      ["revoked-link", fx.legacyRevoked.token],
    ]) {
      await page.goto(`${base}/share/${token}`);
      await page.getByText("Couldn't open this link").waitFor();
      const bodyText = await page.locator("body").innerText();
      check(
        `${prefix} browser ${label} shows unavailable state`,
        !bodyText.includes("Original reader content kept intact."),
      );
      await page.screenshot({
        path: path.join(SHOTS_DIR, `${mode}-${label}.png`),
        fullPage: true,
      });
    }

    check(
      `${prefix} browser visitor visits issue no write requests`,
      mutationRequests.length === 0,
      mutationRequests.join(", "),
    );
    await anonContext.close();

    // Hosted mode closes local password sessions (#13), so the authenticated
    // workspace journey below runs in self-hosted mode.
    if (mode !== "self-hosted") return;

    // ── Owner workspace: editing, share dialog, original reopen ──────
    const ownerContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const ownerPage = await ownerContext.newPage();
    ownerPage.setDefaultTimeout(20_000);
    await ownerPage.goto(`${base}/login`);
    await ownerPage.locator("input[type=email]").waitFor();
    await ownerPage.fill("input[type=email]", OWNER_EMAIL);
    await ownerPage.fill("input[type=password]", OWNER_PASSWORD);
    await ownerPage.locator("input[type=password]").press("Enter");
    const loginOk = await ownerPage
      .waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 20_000 })
      .then(
        () => true,
        () => false,
      );
    check(`${prefix} browser owner can sign in`, loginOk);
    if (loginOk) {
      // Owner edit remains functional.
      await ownerPage.goto(`${base}/f/${fx.ownerEditNote.id}`);
      await ownerPage.locator(".inkwell-crepe[data-ready='true']").waitFor();
      const editor = ownerPage.locator(".inkwell-crepe .ProseMirror").first();
      await editor.click();
      const saving = ownerPage.waitForResponse(
        (r) =>
          new URL(r.url()).pathname === `/api/files/${fx.ownerEditNote.id}` &&
          r.request().method() === "PUT",
      );
      await ownerPage.keyboard.type(" Owner browser edit works.");
      const savedResp = await saving;
      check(
        `${prefix} browser owner can edit and save a note`,
        savedResp.status() === 200,
        `status ${savedResp.status()}`,
      );
      const afterEdit = await request(base, `/api/files/${fx.ownerEditNote.id}`, {
        cookie: fx.cookie,
      });
      check(
        `${prefix} browser owner edit persisted`,
        (afterEdit.json?.source ?? "").includes("Owner browser edit works."),
      );

      // Share dialog has no permission-to-edit choice.
      const shareButton = ownerPage.getByRole("button", { name: "Share", exact: true });
      await shareButton.click();
      await ownerPage.getByText("Share “Owner Edit Note 14”").waitFor();
      const dialogText = await ownerPage.getByRole("dialog").innerText();
      check(
        `${prefix} browser share dialog has no edit-permission choice`,
        !dialogText.includes("Can edit") &&
          !dialogText.includes("View only") &&
          !dialogText.includes("Access"),
        dialogText.replace(/\s+/g, " ").slice(0, 120),
      );
      await ownerPage.screenshot({
        path: path.join(SHOTS_DIR, `${mode}-owner-share-dialog.png`),
        fullPage: true,
      });
      await ownerPage.keyboard.press("Escape");

      // Shared links page displays legacy write links as view-only.
      await ownerPage.goto(`${base}/files/shared`);
      await ownerPage.getByText("acceptance-legacy-write-file").waitFor();
      const legacyRow = ownerPage.locator("li", { hasText: "acceptance-legacy-write-file" });
      const legacyRowText = await legacyRow.innerText();
      check(
        `${prefix} browser shared links shows legacy write link as View only`,
        legacyRowText.includes("View only") && !legacyRowText.includes("Edit"),
        legacyRowText.replace(/\s+/g, " ").trim(),
      );
      await ownerPage.screenshot({
        path: path.join(SHOTS_DIR, `${mode}-owner-shared-links.png`),
        fullPage: true,
      });

      // Reopen the original to prove content + attachment stayed intact.
      await ownerPage.goto(`${base}/f/${fx.note.id}`);
      await ownerPage.locator(".inkwell-crepe[data-ready='true']").waitFor();
      await ownerPage.getByText("Original reader content kept intact.").waitFor();
      await ownerPage.locator(".inkwell-crepe img").first().waitFor();
      const ownerImgOk = await ownerPage
        .waitForFunction(
          () => {
            const img = document.querySelector(".inkwell-crepe img");
            return !!img && img.complete && img.naturalWidth > 0;
          },
          null,
          { timeout: 20_000 },
        )
        .then(
          () => true,
          () => false,
        );
      const ownerBodyText = await ownerPage.locator("body").innerText();
      check(
        `${prefix} browser reopening original shows unchanged content and attachment`,
        ownerBodyText.includes("Original reader content kept intact.") && ownerImgOk,
      );
      await ownerPage.screenshot({
        path: path.join(SHOTS_DIR, `${mode}-owner-original-reopened.png`),
        fullPage: true,
      });
    }
    await ownerContext.close();
  } finally {
    await browser.close();
  }
}

async function main() {
  rmSync(PERSIST_DIR, { recursive: true, force: true });
  if (!HTTP_ONLY) rmSync(SHOTS_DIR, { recursive: true, force: true });
  mkdirSync(PERSIST_DIR, { recursive: true });
  mkdirSync(SHOTS_DIR, { recursive: true });

  buildApp();
  migrate();

  let worker = null;
  try {
    // Seed through the default self-hosted Worker.
    worker = await startWorker("self-hosted");
    const fx = await createFixture(worker.base);

    for (const mode of ["self-hosted", "hosted"]) {
      if (!worker || worker.mode !== mode) {
        await stopWorker(worker);
        worker = await startWorker(mode);
      }
      const base = worker.base;
      if (mode === "hosted") fx.newFolderShare = fx.hostedFolderShare;
      if (mode === "self-hosted") await verifyOwnerApiWritesRejected(base, fx);
      await verifyActiveReads(base, fx, mode);
      await verifyInactiveTokens(base, fx, mode);
      await verifyDirectWritesRejected(base, fx, mode);
      await verifyOriginalUnchanged(base, fx, mode);
      if (!HTTP_ONLY) await browserJourney(base, fx, mode);
      await verifyOriginalUnchanged(base, fx, mode);
      if (mode === "self-hosted") {
        await verifyRevocationAndCache(base, fx, mode);
        await verifyOriginalUnchanged(base, fx, mode);
      }
    }
  } finally {
    await stopWorker(worker);
  }

  const failed = results.filter((r) => !r.pass);
  console.log("");
  console.log(`Acceptance 14 checks: ${results.length - failed.length}/${results.length} passed`);
  if (failed.length) {
    console.log("Failures:");
    for (const f of failed) console.log(`- ${f.name} (${f.detail})`);
    process.exitCode = 1;
  }
}

await main();
