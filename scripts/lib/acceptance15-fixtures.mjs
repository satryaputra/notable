// Synthetic fixtures for the #15 download-permission acceptance script.
// One share token is minted per target; later permission changes PATCH
// that same grant instead of posting a second token.

import { randomBytes } from "node:crypto";
import { deflateSync } from "node:zlib";
import { login, request } from "./harness.mjs";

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

export function makePng(width, height, [r, g, b]) {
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

export const PNG_BYTES = makePng(64, 32, [72, 148, 214]);

async function createNote(owner, { name, folderId, source }) {
  const created = await owner("/api/files", {
    method: "POST",
    json: { name, kind: "notes", folderId },
  });
  if (created.status !== 200 || typeof created.json?.id !== "string") {
    throw new Error(`note create failed: ${created.status}`);
  }
  const saved = await owner(`/api/files/${created.json.id}`, {
    method: "PUT",
    headers: { "if-match": '"1"' },
    json: { kind: "notes", format: "markdown-v1", source },
  });
  if (saved.status !== 200) {
    throw new Error(`note save failed: ${saved.status}`);
  }
  return created.json;
}

async function createShare(owner, path, body) {
  const created = await owner(path, { method: "POST", json: body });
  if (created.status !== 200 || typeof created.json?.token !== "string") {
    throw new Error(`share create failed: ${created.status}`);
  }
  return created.json;
}

function insertExistingGrant(sql, row) {
  const now = Date.now();
  sql(
    `INSERT INTO shares (token, owner, target_type, target_id, permission, allow_download, label, created_at, expires_at, revoked_at, last_accessed_at) VALUES ('${row.token}', '${row.owner}', '${row.targetType}', '${row.targetId}', 'read', ${row.allowDownload ? 1 : 0}, '${row.label}', ${now - 60_000}, NULL, NULL, NULL);`,
  );
  return { token: row.token, allowDownload: row.allowDownload };
}

export async function createFixture(base, ownerEmail, ownerPassword, sql) {
  const { cookie, user } = await login(base, ownerEmail, ownerPassword);
  const owner = (pathname, opts = {}) => request(base, pathname, { ...opts, cookie });
  const future = Date.now() + 7 * 86_400_000;

  const rootFolder = (
    await owner("/api/folders", {
      method: "POST",
      json: { name: "Synthetic Share 15" },
    })
  ).json;
  const nestedFolder = (
    await owner("/api/folders", {
      method: "POST",
      json: { name: "Nested Folder 15", parentId: rootFolder.id },
    })
  ).json;
  const deniedFolder = (
    await owner("/api/folders", {
      method: "POST",
      json: { name: "Denied Folder 15" },
    })
  ).json;

  const note = await createNote(owner, {
    name: "Shared Note 15",
    folderId: rootFolder.id,
    source: "# Synthetic shared note 15\n\nVisitor reading stays available.",
  });
  const nestedNote = await createNote(owner, {
    name: "Nested Note 15",
    folderId: nestedFolder.id,
    source: "# Nested note 15\n\nNested visitor reading stays available.",
  });
  const deniedNote = await createNote(owner, {
    name: "Denied Note 15",
    folderId: deniedFolder.id,
    source: "# Denied note 15\n\nDownloads are off for this grant.",
  });
  const existingOffNote = await createNote(owner, {
    name: "Existing Off Note 15",
    folderId: null,
    source: "# Existing off note 15\n\nLegacy grant keeps downloads off.",
  });
  const existingOnNote = await createNote(owner, {
    name: "Existing On Note 15",
    folderId: null,
    source: "# Existing on note 15\n\nLegacy grant keeps downloads on.",
  });
  const ownerNote = await createNote(owner, {
    name: "Owner Note 15",
    folderId: null,
    source: "# Owner note 15\n\nOwner downloads stay available.",
  });

  const uploaded = await owner("/api/files/upload?name=preview-image-15.png", {
    method: "POST",
    headers: { "content-type": "image/png" },
    body: PNG_BYTES,
  });
  if (uploaded.status !== 201 && uploaded.status !== 200) {
    throw new Error(`uploaded file create failed: ${uploaded.status}`);
  }
  const uploadedFile = uploaded.json;
  const moved = await owner(`/api/files/${uploadedFile.id}`, {
    method: "PATCH",
    json: { folderId: nestedFolder.id },
  });
  if (moved.status !== 200) {
    throw new Error(`move uploaded file failed: ${moved.status}`);
  }

  // Default grants omit allowDownload so the Worker default can be observed.
  const defaultFileShare = await createShare(owner, `/api/files/${note.id}/shares`, {
    expiresAt: future,
    label: "acceptance-15-default-file",
  });
  const defaultFolderShare = await createShare(owner, `/api/folders/${rootFolder.id}/shares`, {
    expiresAt: future,
    label: "acceptance-15-default-folder",
  });
  const deniedFileShare = await createShare(owner, `/api/files/${deniedNote.id}/shares`, {
    allowDownload: false,
    expiresAt: future,
    label: "acceptance-15-denied-file",
  });
  const deniedFolderShare = await createShare(owner, `/api/folders/${deniedFolder.id}/shares`, {
    allowDownload: false,
    expiresAt: future,
    label: "acceptance-15-denied-folder",
  });
  const previewShare = await createShare(owner, `/api/files/${uploadedFile.id}/shares`, {
    allowDownload: false,
    expiresAt: future,
    label: "acceptance-15-preview-file",
  });
  const ownerShare = await createShare(owner, `/api/files/${ownerNote.id}/shares`, {
    allowDownload: false,
    expiresAt: future,
    label: "acceptance-15-owner-file",
  });
  const toggleFileShare = await createShare(owner, `/api/files/${nestedNote.id}/shares`, {
    expiresAt: future,
    label: "acceptance-15-toggle-file",
  });

  const existingOff = insertExistingGrant(sql, {
    token: `existoff15${randomBytes(8).toString("hex")}`,
    owner: user.id,
    targetType: "file",
    targetId: existingOffNote.id,
    allowDownload: false,
    label: "acceptance-15-existing-off",
  });
  const existingOn = insertExistingGrant(sql, {
    token: `existon15${randomBytes(8).toString("hex")}`,
    owner: user.id,
    targetType: "file",
    targetId: existingOnNote.id,
    allowDownload: true,
    label: "acceptance-15-existing-on",
  });

  return {
    cookie,
    user,
    future,
    rootFolder,
    nestedFolder,
    deniedFolder,
    note,
    nestedNote,
    deniedNote,
    existingOffNote,
    existingOnNote,
    ownerNote,
    uploadedFile,
    defaultFileShare,
    defaultFolderShare,
    deniedFileShare,
    deniedFolderShare,
    previewShare,
    ownerShare,
    toggleFileShare,
    existingOff,
    existingOn,
  };
}

export async function setAllowDownload({ base, cookie, sql, mode, token, allowDownload }) {
  if (mode === "self-hosted") {
    const res = await request(base, `/api/shares/${token}`, {
      method: "PATCH",
      cookie,
      json: { allowDownload },
    });
    if (res.status !== 200) {
      throw new Error(`share permission update failed: ${res.status}`);
    }
    return;
  }
  sql(`UPDATE shares SET allow_download = ${allowDownload ? 1 : 0} WHERE token = '${token}'`);
}
