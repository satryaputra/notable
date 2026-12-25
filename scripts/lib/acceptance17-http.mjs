// biome-ignore-all lint/suspicious/noConsole: CLI script helper reports to stdout
// HTTP verification for the #17 Private/Share dialog acceptance script.

import { request } from "./harness.mjs";

export async function verifyShareManagement(base, fx, { check, registerToken }) {
  const owner = (pathname, opts = {}) => request(base, pathname, { ...opts, cookie: fx.cookie });
  const anon = (pathname, opts = {}) => request(base, pathname, opts);
  const remember = (token) => {
    if (typeof token === "string" && token.length > 0) registerToken?.(token);
    return token;
  };

  const created = await owner(`/api/files/${fx.note.id}/shares`, {
    method: "POST",
    json: { allowDownload: true, expiresAt: fx.future, label: "acceptance-17-primary" },
  });
  check(
    "owner can share a private note",
    created.status === 200 && !!created.json?.token,
    `status ${created.status}`,
  );
  const token = remember(created.json?.token);
  fx.primaryToken = token;
  fx.siblingToken = `legacy_sibling_17_${fx.now.toString(36)}`;
  remember(fx.siblingToken);
  fx.sql(
    `INSERT INTO shares (token, owner, target_type, target_id, permission, allow_download, label, created_at, expires_at, revoked_at, last_accessed_at) VALUES ('${fx.siblingToken}', '${fx.user.id}', 'file', '${fx.note.id}', 'read', 1, 'legacy-sibling-17', ${fx.now - 120_000}, ${fx.future}, NULL, NULL);`,
  );

  const repeated = await owner(`/api/files/${fx.note.id}/shares`, {
    method: "POST",
    json: { allowDownload: true, label: "acceptance-17-repeat" },
  });
  check(
    "repeated Share reuses the active token",
    repeated.status === 200 && repeated.json?.token === token,
    `repeat=${repeated.json?.token === token}`,
  );

  const concurrent = await Promise.all(
    Array.from({ length: 6 }, () =>
      owner(`/api/files/${fx.note.id}/shares`, { method: "POST", json: {} }),
    ),
  );
  check(
    "concurrent Share actions reuse one active token",
    concurrent.every((res) => res.status === 200 && res.json?.token === token),
  );

  const patched = await owner(`/api/shares/${token}`, {
    method: "PATCH",
    json: { expiresAt: fx.future, allowDownload: true, label: "acceptance-17-primary" },
  });
  check(
    "editing settings keeps the same URL token",
    patched.status === 200 && patched.json?.token === token,
    `status ${patched.status}`,
  );

  const listed = await owner(`/api/files/${fx.note.id}/shares`);
  const tokens = listed.json?.tokens ?? [];
  check(
    "owner list keeps the legacy sibling alongside the current token",
    tokens.some((s) => s.token === token) && tokens.some((s) => s.token === fx.siblingToken),
    `count=${tokens.length}`,
  );
  check(
    "legacy sibling still reads after settings edits",
    (await anon(`/api/share/${fx.siblingToken}`)).status === 200,
  );

  const rotated = await owner(`/api/shares/${token}/rotate`, { method: "POST", json: {} });
  const next = remember(rotated.json?.new?.token);
  check(
    "regenerate invalidates only the selected token",
    rotated.status === 200 &&
      !!next &&
      next !== token &&
      (await anon(`/api/share/${token}`)).status === 404 &&
      (await anon(`/api/share/${next}`)).status === 200 &&
      (await anon(`/api/share/${fx.siblingToken}`)).status === 200,
    `status ${rotated.status}`,
  );
  fx.primaryToken = remember(next);

  const folderShare = await owner(`/api/folders/${fx.folder.id}/shares`, {
    method: "POST",
    json: { allowDownload: true, expiresAt: fx.future, label: "acceptance-17-folder" },
  });
  check("owner can share a folder", folderShare.status === 200 && !!folderShare.json?.token);
  fx.folderToken = remember(folderShare.json?.token);
  const nestedAccess = await owner(`/api/files/${fx.nestedNote.id}/shares`);
  check(
    "nested file reports inherited access and cannot become Private",
    nestedAccess.status === 200 &&
      nestedAccess.json?.access === "share" &&
      nestedAccess.json?.canMakePrivate === false &&
      (nestedAccess.json?.inherited ?? []).some((g) => g.folderId === fx.folder.id),
    JSON.stringify(nestedAccess.json?.inherited ?? []),
  );
  const blocked = await owner(`/api/files/${fx.nestedNote.id}/shares`, { method: "DELETE" });
  check(
    "false Private is rejected while a parent still grants access",
    blocked.status === 409,
    `status ${blocked.status}`,
  );
  check(
    "nested visitor read still works through the parent folder link",
    (await anon(`/api/share/${fx.folderToken}/files/${fx.nestedNote.id}`)).status === 200,
  );

  const html = await anon(`/share/${fx.primaryToken}`);
  const robots = String(html.headers.get("x-robots-tag") || "");
  check(
    "token HTML is noindex and has no rich preview tags",
    html.status === 200 &&
      /noindex/i.test(robots) &&
      /noindex/i.test(html.text) &&
      !/og:title/i.test(html.text) &&
      !/og:description/i.test(html.text),
    `status=${html.status} robots=${robots}`,
  );

  const expiredId = (
    await owner("/api/files", {
      method: "POST",
      json: { name: "Expired Share 17", kind: "notes", folderId: null },
    })
  ).json.id;
  const expiredShare = await owner(`/api/files/${expiredId}/shares`, {
    method: "POST",
    json: { expiresAt: Date.now() - 60_000, label: "acceptance-17-expired" },
  });
  const expiredToken = remember(expiredShare.json?.token);
  check(
    "an already-expired grant cannot be read",
    expiredShare.status === 200 && (await anon(`/api/share/${expiredToken}`)).status === 404,
    `create=${expiredShare.status}`,
  );

  const privateAll = await owner(`/api/files/${fx.note.id}/shares`, { method: "DELETE" });
  check(
    "making the note Private revokes every remaining direct grant",
    privateAll.status === 200 &&
      (await anon(`/api/share/${fx.primaryToken}`)).status === 404 &&
      (await anon(`/api/share/${fx.siblingToken}`)).status === 404,
    `status ${privateAll.status}`,
  );

  // Restore a live share for the browser journey.
  const restored = await owner(`/api/files/${fx.note.id}/shares`, {
    method: "POST",
    json: { allowDownload: true, expiresAt: fx.future, label: "acceptance-17-browser" },
  });
  fx.primaryToken = remember(restored.json?.token);
  check("browser fixture share is live again", restored.status === 200 && !!fx.primaryToken);
}
