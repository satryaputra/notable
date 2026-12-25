// Fixtures and binary helpers for the #14 read-only sharing acceptance script.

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

export const PNG_BYTES = makePng(96, 48, [240, 138, 75]);
export const THUMB_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#f08a4b"/></svg>';

export const DRAWIO_XML =
  '<mxfile host="Notable" version="1.0"><diagram id="page-1" name="Page-1"><mxGraphModel dx="800" dy="600" grid="0" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="850" pageHeight="1100" math="0" shadow="0"><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="2" value="Visitor Read Only" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1"><mxGeometry x="120" y="120" width="240" height="80" as="geometry"/></mxCell></root></mxGraphModel></diagram></mxfile>';

export const EXCALIDRAW_BLOB = {
  elements: [
    {
      type: "rectangle",
      id: "visitor-read-only-rect",
      x: 120,
      y: 120,
      width: 220,
      height: 110,
      angle: 0,
      strokeColor: "#1e1e1e",
      backgroundColor: "#a5d8ff",
      fillStyle: "solid",
      strokeWidth: 2,
      strokeStyle: "solid",
      roughness: 1,
      opacity: 100,
      groupIds: [],
      frameId: null,
      roundness: { type: 3 },
      seed: 1,
      version: 1,
      versionNonce: 1,
      isDeleted: false,
      boundElements: [],
      updated: 1,
      link: null,
      locked: false,
    },
  ],
  appState: { name: "Shared Board 14", viewBackgroundColor: "#ffffff" },
  files: {},
};

export async function createFixture(base, ownerEmail, ownerPassword, sql) {
  const { cookie, user } = await login(base, ownerEmail, ownerPassword);
  const owner = (pathname, opts = {}) => request(base, pathname, { ...opts, cookie });
  const now = Date.now();
  const future = now + 7 * 86_400_000;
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
    throw new Error(`nested note save failed: ${nestedPut.status} ${nestedPut.text}`);
  }

  const drawio = (
    await owner("/api/files", {
      method: "POST",
      json: { name: "Shared Diagram 14", kind: "drawio", folderId: rootFolder.id },
    })
  ).json;
  const drawioPut = await owner(`/api/files/${drawio.id}`, {
    method: "PUT",
    headers: { "if-match": '"1"' },
    json: { kind: "drawio", xml: DRAWIO_XML },
  });
  if (drawioPut.status !== 200) {
    throw new Error(`drawio save failed: ${drawioPut.status} ${drawioPut.text}`);
  }

  const excalidraw = (
    await owner("/api/files", {
      method: "POST",
      json: { name: "Shared Board 14", kind: "excalidraw", folderId: rootFolder.id },
    })
  ).json;
  const excalidrawPut = await owner(`/api/files/${excalidraw.id}`, {
    method: "PUT",
    headers: { "if-match": '"1"' },
    json: EXCALIDRAW_BLOB,
  });
  if (excalidrawPut.status !== 200) {
    throw new Error(`excalidraw save failed: ${excalidrawPut.status} ${excalidrawPut.text}`);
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
  // A real attachment owned by the outside note, so folder-link containment
  // checks probe an attachment that genuinely exists (a note/attachment pair
  // that does not exist would 404 for the wrong reason).
  const outsideUpload = await owner(
    `/api/files/${outsideNote.id}/attachments?name=outside-diagram.png`,
    {
      method: "POST",
      headers: { "content-type": "image/png", "content-length": String(PNG_BYTES.length) },
      body: PNG_BYTES,
    },
  );
  if (outsideUpload.status !== 200 || typeof outsideUpload.json?.id !== "string") {
    throw new Error(`outside attachment upload failed: ${outsideUpload.status}`);
  }
  const outsideAttachment = outsideUpload.json;
  const outsideAttachmentPath = `/api/files/${outsideNote.id}/attachments/${outsideAttachment.id}`;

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

  const insertShare = (row) => {
    const revokedAt = row.revoked ? now - 30_000 : null;
    const permission = row.permission ?? "write";
    sql(
      `INSERT INTO shares (token, owner, target_type, target_id, permission, allow_download, label, created_at, expires_at, revoked_at, last_accessed_at) VALUES ('${row.token}', '${user.id}', '${row.targetType}', '${row.targetId}', '${permission}', ${row.allowDownload ? 1 : 0}, '${row.label}', ${now - 120_000}, ${row.expiresAt}, ${revokedAt ?? "NULL"}, NULL);`,
    );
  };
  const seedIndependent = (row) => {
    insertShare({ permission: "read", allowDownload: true, expiresAt: future, ...row });
    return { token: row.token, label: row.label, expiresAt: row.expiresAt ?? future };
  };

  // New visitor links, created through the owner API. Additional grants on
  // the same target are seeded independently so idempotent Share creation
  // cannot collapse distinct fixture tokens into one URL.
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
  const drawioFileShare = (
    await owner(`/api/files/${drawio.id}/shares`, {
      method: "POST",
      json: {
        allowDownload: true,
        expiresAt: future,
        label: "acceptance-drawio-file",
      },
    })
  ).json;
  const excalidrawFileShare = (
    await owner(`/api/files/${excalidraw.id}/shares`, {
      method: "POST",
      json: {
        allowDownload: true,
        expiresAt: future,
        label: "acceptance-excalidraw-file",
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
  const hostedFolderShare = seedIndependent({
    token: `hosted_folder_${tokenSuffix}`,
    targetType: "folder",
    targetId: rootFolder.id,
    label: "acceptance-hosted-folder",
  });
  // Refocus tests revoke each link. Keep the legacy and navigation links
  // available for the next pass against the same database.
  const refocusShares = {};
  for (const mode of ["self-hosted", "hosted"]) {
    refocusShares[mode] = {
      file: seedIndependent({
        token: `refocus_${mode}_file_${tokenSuffix}`,
        targetType: "file",
        targetId: note.id,
        label: `refocus-${mode}-file`,
      }),
      folder: seedIndependent({
        token: `refocus_${mode}_folder_${tokenSuffix}`,
        targetType: "folder",
        targetId: rootFolder.id,
        label: `refocus-${mode}-folder`,
      }),
      child: seedIndependent({
        token: `refocus_${mode}_child_${tokenSuffix}`,
        targetType: "folder",
        targetId: nestedFolder.id,
        label: `refocus-${mode}-child`,
      }),
    };
  }
  // Dedicated folder links for the warmed-revoke + browser Back regression
  // in each mode.
  const revokeFolderShare = seedIndependent({
    token: `revoke_folder_self_${tokenSuffix}`,
    targetType: "folder",
    targetId: rootFolder.id,
    label: "acceptance-browser-revoke-selfhosted",
  });
  const revokeHostedFolderShare = seedIndependent({
    token: `revoke_folder_hosted_${tokenSuffix}`,
    targetType: "folder",
    targetId: rootFolder.id,
    label: "acceptance-browser-revoke-hosted",
  });
  const noDownloadShare = seedIndependent({
    token: `nodl_file_${tokenSuffix}`,
    targetType: "file",
    targetId: note.id,
    allowDownload: false,
    label: "acceptance-no-download",
  });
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
  const expiredReadShare = seedIndependent({
    token: `expired_read_${tokenSuffix}`,
    targetType: "file",
    targetId: note.id,
    expiresAt: now - 60_000,
    label: "acceptance-expired-read",
  });
  const expiredFolderShare = seedIndependent({
    token: `expired_folder_${tokenSuffix}`,
    targetType: "folder",
    targetId: rootFolder.id,
    expiresAt: now - 60_000,
    label: "acceptance-expired-folder",
  });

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
    drawio,
    excalidraw,
    site,
    siteManifest,
    siteHtml,
    uploadedFile,
    outsideNote,
    outsideAttachment,
    outsideAttachmentPath,
    ownerEditNote,
    newFileShare,
    drawioFileShare,
    excalidrawFileShare,
    newFolderShare,
    hostedFolderShare,
    refocusShares,
    revokeFolderShare,
    revokeHostedFolderShare,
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
