// biome-ignore-all lint/suspicious/noConsole: CLI script helper reports to stdout
// HTTP verification sections for the #14 read-only sharing acceptance script.

import { PNG_BYTES } from "./acceptance14-fixtures.mjs";
import { request } from "./harness.mjs";

const hasNoStore = (res) => /no-store/i.test(res.headers.get("cache-control") || "");

export async function verifyOwnerApiWritesRejected(base, fx, { check }) {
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
  const tokens = list.json?.tokens;
  if (list.status !== 200 || !Array.isArray(tokens)) {
    check("owner share list succeeds with a well-formed payload", false, `status ${list.status}`);
    return;
  }
  const listedNew = tokens.find((s) => s?.token === fx.newFileShare.token);
  const listedLegacy = tokens.find((s) => s?.token === fx.legacyFile.token);
  check(
    "owner share list includes the new fixture share and the legacy write share",
    !!listedNew && !!listedLegacy,
    `new=${listedNew ? "listed" : "missing"} legacy=${listedLegacy ? "listed" : "missing"}`,
  );
  check(
    "owner share list exposes only read access",
    !!listedNew && tokens.every((s) => s?.permission === "read"),
  );
  check(
    "rejected write-share request created nothing",
    !tokens.some((s) => s?.label === "should-not-exist-create"),
  );
}

export async function verifyActiveReads(base, fx, mode, { check, checkStatus }) {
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
  // Prove the attachment exists before checking the folder boundary. Owner
  // sessions are available only during the first (self-hosted) pass.
  if (mode === "self-hosted") {
    const owner = (pathname, opts = {}) => request(base, pathname, { ...opts, cookie: fx.cookie });
    const ownerOutsideAttachment = await owner(fx.outsideAttachmentPath);
    check(
      `${prefix} owner reads the outside note attachment used for containment`,
      ownerOutsideAttachment.status === 200 &&
        Buffer.compare(ownerOutsideAttachment.bytes, PNG_BYTES) === 0,
      `status=${ownerOutsideAttachment.status}`,
    );
  }
  const outsideAttachmentViaFolder = await anon(
    `/api/share/${fx.newFolderShare.token}/files/${fx.outsideNote.id}/attachments/${fx.outsideAttachment.id}`,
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

export async function verifyInactiveTokens(base, fx, mode, { check }) {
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

export async function verifyDirectWritesRejected(base, fx, mode, { check }) {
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

export async function verifyOriginalUnchanged(base, fx, mode, { check }) {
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
          [
            "Nested Note 14",
            "Shared Board 14",
            "Shared Diagram 14",
            "Shared Note 14",
            "Shared Site 14",
            "synthetic-image.png",
          ].join(","),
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
    children.status === 200 &&
      names.join(",") ===
        ["Shared Board 14", "Shared Diagram 14", "Shared Note 14", "Shared Site 14"].join(","),
    names.join(","),
  );
  // Each of these must be a successful, well-formed response even when the
  // list is empty; a failed request must not pass as "nothing was created".
  const rootFiles = await owner("/api/files?folderId=root");
  const rootList =
    rootFiles.status === 200 && Array.isArray(rootFiles.json?.files) ? rootFiles.json.files : null;
  check(`${prefix} owner root file list succeeds`, rootList !== null, `status=${rootFiles.status}`);
  check(
    `${prefix} root has no visitor-created files`,
    rootList?.some((f) => f.id === fx.outsideNote.id) &&
      !rootList.some((f) => f.name === "Evil File"),
    `count=${rootList?.length}`,
  );
  const folders = await owner("/api/folders");
  const folderList =
    folders.status === 200 && Array.isArray(folders.json?.folders) ? folders.json.folders : null;
  check(`${prefix} owner folder list succeeds`, folderList !== null, `status=${folders.status}`);
  check(
    `${prefix} no visitor-created folders exist`,
    folderList?.some((f) => f.id === fx.rootFolder.id) &&
      folderList.some((f) => f.id === fx.nestedFolder.id) &&
      !folderList.some((f) => f.name === "Evil Folder"),
    `count=${folderList?.length}`,
  );
  const trash = await owner("/api/trash");
  const trashItems =
    trash.status === 200 && Array.isArray(trash.json?.items) ? trash.json.items : null;
  check(`${prefix} owner trash list succeeds`, trashItems !== null, `status=${trash.status}`);
  check(
    `${prefix} visitor attempts did not trash anything`,
    trashItems !== null && trashItems.length === 0,
    `items=${trashItems?.length}`,
  );
}

export async function verifyRevocationAndCache(base, fx, mode, { check }) {
  const prefix = `[${mode}]`;
  const anon = (pathname, opts = {}) => request(base, pathname, opts);
  const owner = (pathname, opts = {}) => request(base, pathname, { ...opts, cookie: fx.cookie });

  // Mint disposable links on dedicated targets so revocation cannot collapse
  // onto the primary fixture tokens under idempotent Share creation.
  const disposableNote = (
    await owner("/api/files", {
      method: "POST",
      json: { name: `Revocable Note 14 ${mode}`, kind: "notes", folderId: null },
    })
  ).json;
  await owner(`/api/files/${disposableNote.id}`, {
    method: "PUT",
    headers: { "if-match": '"1"' },
    json: {
      kind: "notes",
      format: "markdown-v1",
      source: "# Revocable note 14\n\nDisposable revocation content.",
    },
  });
  await owner(`/api/files/${disposableNote.id}/thumb`, {
    method: "PUT",
    headers: { "content-type": "image/svg+xml" },
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#f08a4b"/></svg>',
  });
  const disposableUpload = await owner(
    `/api/files/${disposableNote.id}/attachments?name=revocable-diagram.png`,
    {
      method: "POST",
      headers: { "content-type": "image/png", "content-length": String(PNG_BYTES.length) },
      body: PNG_BYTES,
    },
  );
  const disposableAttachment = disposableUpload.json;
  const revocableFile = (
    await owner(`/api/files/${disposableNote.id}/shares`, {
      method: "POST",
      json: {
        allowDownload: true,
        expiresAt: fx.future,
        label: `acceptance-revocable-file-${mode}`,
      },
    })
  ).json;
  const disposableSite = (
    await owner("/api/files", {
      method: "POST",
      json: { name: `Revocable Site 14 ${mode}`, kind: "static-site", folderId: null },
    })
  ).json;
  const disposableSiteForm = new FormData();
  disposableSiteForm.append(
    "file",
    new Blob(["<h1>Revocable static site 14</h1>"], { type: "text/html" }),
    "index.html",
  );
  await owner(`/api/files/${disposableSite.id}/assets`, {
    method: "POST",
    body: disposableSiteForm,
  });
  const disposableManifest = (await owner(`/api/files/${disposableSite.id}/manifest`)).json;
  const revocableStatic = (
    await owner(`/api/files/${disposableSite.id}/shares`, {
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
    `/api/share/${revocableFile.token}/files/${disposableNote.id}/attachments/${disposableAttachment.id}`,
  );
  const revoke = await owner(`/api/shares/${revocableFile.token}`, {
    method: "DELETE",
  });
  const afterRead = await anon(`/api/share/${revocableFile.token}`);
  const afterThumb = await anon(`/api/share/${revocableFile.token}/thumb`);
  const afterAtt = await anon(
    `/api/share/${revocableFile.token}/files/${disposableNote.id}/attachments/${disposableAttachment.id}`,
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
    warmSession.status === 200
      ? `${warmSession.json.prefix}${disposableManifest.entry}`
      : "/missing";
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
