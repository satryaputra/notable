// Fixtures for the #17 Private/Share dialog acceptance script.

import { login, request } from "./harness.mjs";

export async function createFixture(base, ownerEmail, ownerPassword, sql) {
  const { cookie, user } = await login(base, ownerEmail, ownerPassword);
  const owner = (pathname, opts = {}) => request(base, pathname, { ...opts, cookie });
  const now = Date.now();
  const future = now + 7 * 86_400_000;

  const folder = (
    await owner("/api/folders", { method: "POST", json: { name: "Share Dialog Folder 17" } })
  ).json;
  const nested = (
    await owner("/api/folders", {
      method: "POST",
      json: { name: "Nested Share 17", parentId: folder.id },
    })
  ).json;
  const note = (
    await owner("/api/files", {
      method: "POST",
      json: { name: "Share Dialog Note 17", kind: "notes", folderId: null },
    })
  ).json;
  await owner(`/api/files/${note.id}`, {
    method: "PUT",
    headers: { "if-match": '"1"' },
    json: {
      kind: "notes",
      format: "markdown-v1",
      source: "# Share dialog note 17\n\nOwner share management content.",
    },
  });
  const nestedNote = (
    await owner("/api/files", {
      method: "POST",
      json: { name: "Nested Inherited Note 17", kind: "notes", folderId: nested.id },
    })
  ).json;
  await owner(`/api/files/${nestedNote.id}`, {
    method: "PUT",
    headers: { "if-match": '"1"' },
    json: {
      kind: "notes",
      format: "markdown-v1",
      source: "# Nested inherited 17\n\nInherited reader content.",
    },
  });
  const cancelNote = (
    await owner("/api/files", {
      method: "POST",
      json: { name: "Cancel Share Note 17", kind: "notes", folderId: null },
    })
  ).json;
  await owner(`/api/files/${cancelNote.id}`, {
    method: "PUT",
    headers: { "if-match": '"1"' },
    json: {
      kind: "notes",
      format: "markdown-v1",
      source: "# Cancel share 17\n\nCancel must leave this private.",
    },
  });

  return {
    cookie,
    user,
    now,
    future,
    folder,
    nested,
    note,
    nestedNote,
    cancelNote,
    sql,
  };
}
