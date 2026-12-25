// Worker HTTP checks for #15 download permission enforcement.

import { request } from "./harness.mjs";

function disposition(res) {
  return res.headers.get("content-disposition") ?? "";
}

function isAttachment(res) {
  return /attachment/i.test(disposition(res));
}

export async function verifyHttpDownloads(
  base,
  fx,
  mode,
  { check, checkStatus, setAllowDownload },
) {
  const prefix = `[${mode}]`;
  const anon = (pathname, opts = {}) => request(base, pathname, opts);
  const owner = (pathname, opts = {}) => request(base, pathname, { ...opts, cookie: fx.cookie });

  for (const [label, path, expected] of [
    ["file", fx.defaultFileShare.token, "1"],
    ["nested", `${fx.deniedFolderShare.token}/files/${fx.deniedNote.id}`, "0"],
  ]) {
    const grant = await anon(`/api/share/${path}?permission=download`);
    check(
      `${prefix} ${label} permission check returns only the current grant`,
      grant.status === 204 &&
        grant.headers.get("cache-control") === "no-store" &&
        grant.headers.get("x-share-allow-download") === expected,
    );
  }
  const outside = await anon(
    `/api/share/${fx.deniedFolderShare.token}/files/${fx.nestedNote.id}?permission=download`,
  );
  check(`${prefix} permission check enforces folder membership`, outside.status === 404);

  const defaultFile = await anon(`/api/share/${fx.defaultFileShare.token}`);
  const defaultFileDownload = await anon(`/api/share/${fx.defaultFileShare.token}/download`);
  check(
    `${prefix} new file grant defaults to downloads enabled`,
    defaultFile.status === 200 &&
      defaultFile.headers.get("x-share-allow-download") === "1" &&
      defaultFile.json?.source?.includes("Visitor reading stays available.") &&
      defaultFileDownload.status === 200 &&
      isAttachment(defaultFileDownload),
    `header=${defaultFile.headers.get("x-share-allow-download")} download=${defaultFileDownload.status}`,
  );

  const defaultFolder = await anon(`/api/share/${fx.defaultFolderShare.token}`);
  const nestedDownload = await anon(
    `/api/share/${fx.defaultFolderShare.token}/files/${fx.nestedNote.id}/download`,
  );
  check(
    `${prefix} new folder grant defaults to downloads enabled`,
    defaultFolder.status === 200 &&
      defaultFolder.json?.share?.allowDownload === true &&
      nestedDownload.status === 200 &&
      isAttachment(nestedDownload),
    `allowDownload=${defaultFolder.json?.share?.allowDownload} nested=${nestedDownload.status}`,
  );

  const deniedRead = await anon(`/api/share/${fx.deniedFileShare.token}`);
  const deniedDownload = await anon(`/api/share/${fx.deniedFileShare.token}/download`);
  check(
    `${prefix} disabled file grant keeps reading and rejects download`,
    deniedRead.status === 200 &&
      deniedRead.headers.get("x-share-allow-download") === "0" &&
      deniedRead.json?.source?.includes("Downloads are off for this grant.") &&
      deniedDownload.status === 403,
    `read=${deniedRead.status} download=${deniedDownload.status}`,
  );

  const deniedFolder = await anon(`/api/share/${fx.deniedFolderShare.token}`);
  const deniedNested = await anon(
    `/api/share/${fx.deniedFolderShare.token}/files/${fx.deniedNote.id}`,
  );
  const deniedNestedDownload = await anon(
    `/api/share/${fx.deniedFolderShare.token}/files/${fx.deniedNote.id}/download`,
  );
  check(
    `${prefix} disabled folder grant keeps nested reading and rejects nested download`,
    deniedFolder.status === 200 &&
      deniedFolder.json?.share?.allowDownload === false &&
      deniedNested.status === 200 &&
      deniedNested.json?.source?.includes("Downloads are off for this grant.") &&
      deniedNestedDownload.status === 403,
    `folder=${deniedFolder.status} nestedRead=${deniedNested.status} nestedDownload=${deniedNestedDownload.status}`,
  );

  const previewRead = await anon(`/api/share/${fx.previewShare.token}`);
  const previewRaw = await anon(`/api/share/${fx.previewShare.token}/raw`);
  const previewDownload = await anon(`/api/share/${fx.previewShare.token}/download`);
  check(
    `${prefix} disabled uploaded-file grant keeps inline preview and rejects download`,
    previewRead.status === 200 &&
      previewRaw.status === 200 &&
      /inline/i.test(previewRaw.headers.get("content-disposition") ?? "inline") &&
      previewDownload.status === 403,
    `raw=${previewRaw.status} download=${previewDownload.status}`,
  );

  const nestedPreview = await anon(
    `/api/share/${fx.defaultFolderShare.token}/files/${fx.uploadedFile.id}/raw`,
  );
  checkStatus(
    `${prefix} folder grant still serves nested uploaded-file preview`,
    nestedPreview,
    200,
  );

  const existingOff = await anon(`/api/share/${fx.existingOff.token}`);
  const existingOffDownload = await anon(`/api/share/${fx.existingOff.token}/download`);
  check(
    `${prefix} existing disabled grant is honored`,
    existingOff.status === 200 &&
      existingOff.headers.get("x-share-allow-download") === "0" &&
      existingOffDownload.status === 403,
    `header=${existingOff.headers.get("x-share-allow-download")} download=${existingOffDownload.status}`,
  );

  const existingOn = await anon(`/api/share/${fx.existingOn.token}`);
  const existingOnDownload = await anon(`/api/share/${fx.existingOn.token}/download`);
  check(
    `${prefix} existing enabled grant is honored`,
    existingOn.status === 200 &&
      existingOn.headers.get("x-share-allow-download") === "1" &&
      existingOnDownload.status === 200 &&
      isAttachment(existingOnDownload),
    `header=${existingOn.headers.get("x-share-allow-download")} download=${existingOnDownload.status}`,
  );

  await setAllowDownload(fx.toggleFileShare.token, false);
  const toggledOffRead = await anon(`/api/share/${fx.toggleFileShare.token}`);
  const toggledOffDownload = await anon(`/api/share/${fx.toggleFileShare.token}/download`);
  check(
    `${prefix} disabling downloads is enforced at request time`,
    toggledOffRead.status === 200 &&
      toggledOffRead.headers.get("x-share-allow-download") === "0" &&
      toggledOffDownload.status === 403,
    `read=${toggledOffRead.status} download=${toggledOffDownload.status}`,
  );

  await setAllowDownload(fx.defaultFolderShare.token, false);
  const folderOff = await anon(`/api/share/${fx.defaultFolderShare.token}`);
  const nestedOff = await anon(
    `/api/share/${fx.defaultFolderShare.token}/files/${fx.nestedNote.id}/download`,
  );
  const nestedOffRead = await anon(
    `/api/share/${fx.defaultFolderShare.token}/files/${fx.nestedNote.id}`,
  );
  check(
    `${prefix} disabling folder downloads rejects nested download and keeps nested read`,
    folderOff.json?.share?.allowDownload === false &&
      nestedOff.status === 403 &&
      nestedOffRead.status === 200,
    `nestedDownload=${nestedOff.status} nestedRead=${nestedOffRead.status}`,
  );

  await setAllowDownload(fx.toggleFileShare.token, true);
  await setAllowDownload(fx.defaultFolderShare.token, true);
  const toggledOnDownload = await anon(`/api/share/${fx.toggleFileShare.token}/download`);
  const nestedOnDownload = await anon(
    `/api/share/${fx.defaultFolderShare.token}/files/${fx.nestedNote.id}/download`,
  );
  check(
    `${prefix} re-enabling downloads restores direct and nested downloads`,
    toggledOnDownload.status === 200 && nestedOnDownload.status === 200,
    `file=${toggledOnDownload.status} nested=${nestedOnDownload.status}`,
  );

  await setAllowDownload(fx.ownerShare.token, false);
  const visitorOwnerDownload = await anon(`/api/share/${fx.ownerShare.token}/download`);
  check(
    `${prefix} visitor grant with downloads disabled rejects download`,
    visitorOwnerDownload.status === 403,
    `visitor=${visitorOwnerDownload.status}`,
  );
  // Hosted mode closes local password sessions, so owner downloads are
  // asserted in self-hosted mode where the authenticated workspace is available.
  if (mode === "self-hosted") {
    const ownerDownload = await owner(`/api/files/${fx.ownerNote.id}/download`);
    check(
      `${prefix} owner download is unchanged while the visitor grant denies downloads`,
      ownerDownload.status === 200 && isAttachment(ownerDownload),
      `owner=${ownerDownload.status}`,
    );
  }
}
