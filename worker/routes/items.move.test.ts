import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ItemRef } from "../lib/items";
import { createMemoryD1, type MemoryD1 } from "../test/d1-memory";
import type { Env } from "../types";
import {
  assertSnapshotRoots,
  destinationAccessSnapshot,
  moveItemsBatch,
  planMoveInheritance,
  readMoveSnapshot,
} from "./items";

// Deterministic SQLite rehearsals for safe hosted moves. No Wrangler, HTTP
// or network bindings: the real move SQL runs against an in-memory database.

const OWNER = "user-alice";
const TS = 1_700_000_000_000;

let mem: MemoryD1;
let env: Env;

function folder(id: string, name: string, parentId: string | null = null) {
  mem.exec(
    `INSERT INTO folders (id, owner, parent_id, name, created_at, updated_at, deleted_at, trashed_via, starred_at)
     VALUES ('${id}', '${OWNER}', ${parentId ? `'${parentId}'` : "NULL"}, '${name}', ${TS}, ${TS}, NULL, NULL, NULL)`,
  );
}

function file(id: string, name: string, folderId: string | null = null) {
  mem.exec(
    `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at)
     VALUES ('${id}', '${OWNER}', ${folderId ? `'${folderId}'` : "NULL"}, '${name}', 'notes', 1, 10, NULL, 0, 0, ${TS}, ${TS}, NULL, NULL, NULL)`,
  );
}

function publication(
  id: string,
  type: "file" | "folder",
  targetId: string,
  slug: string,
  source: "direct" | "inherited" = "direct",
  allowDownload = 1,
) {
  mem.exec(
    `INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, allow_download, source, created_at, updated_at)
     VALUES ('${id}', '${OWNER}', '${type}', '${targetId}', '${slug}', ${allowDownload}, '${source}', ${TS}, ${TS})`,
  );
}

function share(
  token: string,
  type: "file" | "folder",
  targetId: string,
  expiresAt: number | null = null,
) {
  mem.exec(
    `INSERT INTO shares (token, owner, target_type, target_id, permission, allow_download, label, created_at, expires_at)
     VALUES ('${token}', '${OWNER}', '${type}', '${targetId}', 'read', 1, NULL, ${TS}, ${expiresAt ? String(expiresAt) : "NULL"})`,
  );
}

function rows<T>(query: string): T[] {
  return mem.db.prepare(query).all() as T[];
}

beforeEach(() => {
  mem = createMemoryD1();
  env = {
    DB: mem.binding,
    DEPLOYMENT_MODE: "hosted",
    HOSTED_DOMAIN: "http://localhost:5113",
  } as unknown as Env;
});

afterEach(() => {
  mem.close();
});

describe("safe hosted move snapshot and CAS", () => {
  it("detects Public and inherited Share destinations with the granting folder", async () => {
    folder("dest", "Shared destination");
    folder("nested", "Nested target", "dest");
    share("dest-token", "folder", "dest");
    const refs: ItemRef[] = [{ type: "file", id: "note" }];
    const state = await readMoveSnapshot(env, OWNER, refs, "nested");
    expect(destinationAccessSnapshot(state)).toEqual({
      access: "share",
      grant: { folderId: "dest", folderName: "Shared destination" },
      isPublic: false,
      isShared: true,
    });
    publication("pub-dest", "folder", "dest", "shared-destination", "direct", 0);
    const published = await readMoveSnapshot(env, OWNER, refs, "dest");
    expect(destinationAccessSnapshot(published)).toMatchObject({ access: "public" });
  });

  it("rejects a whole move when a requested root disappears before the snapshot", async () => {
    folder("dest", "Destination");
    file("note-one", "First note");
    file("note-two", "Second note");
    const refs: ItemRef[] = [
      { type: "file", id: "note-one" },
      { type: "file", id: "note-two" },
    ];
    const complete = await readMoveSnapshot(env, OWNER, refs, "dest");
    mem.exec(`DELETE FROM files WHERE id = 'note-two'`);
    const incomplete = await readMoveSnapshot(env, OWNER, refs, "dest");
    expect(assertSnapshotRoots(refs, incomplete)?.status).toBe(404);
    expect(assertSnapshotRoots(refs, complete)).toBeNull();
    // A root that vanishes after the snapshot fails the whole CAS batch.
    expect(await moveItemsBatch(env, OWNER, refs, "dest", false, complete, [], false, true)).toBe(
      false,
    );
    expect(
      rows<{ folder_id: string | null }>(`SELECT folder_id FROM files WHERE id = 'note-one'`)[0]
        ?.folder_id,
    ).toBeNull();
  });

  it("rechecks destination Share grants and refuses stale commits", async () => {
    folder("dest", "Shared destination");
    file("note", "Private note");
    const refs: ItemRef[] = [{ type: "file", id: "note" }];
    const snapshot = await readMoveSnapshot(env, OWNER, refs, "dest");
    expect(destinationAccessSnapshot(snapshot).access).toBe("private");

    // A Share link appears on the destination after the preview.
    share("dest-token", "folder", "dest");
    expect(await moveItemsBatch(env, OWNER, refs, "dest", false, snapshot, [], false, true)).toBe(
      false,
    );
    const folderId = () =>
      rows<{ folder_id: string | null }>(`SELECT folder_id FROM files WHERE id = 'note'`)[0]
        ?.folder_id;
    expect(folderId()).toBeNull();

    const sharedSnapshot = await readMoveSnapshot(env, OWNER, refs, "dest");
    expect(destinationAccessSnapshot(sharedSnapshot).access).toBe("share");
    expect(
      await moveItemsBatch(env, OWNER, refs, "dest", true, sharedSnapshot, [], false, true),
    ).toBe(true);
    expect(folderId()).toBe("dest");
    expect(rows(`SELECT * FROM hosted_publications`)).toEqual([]);
  });

  it("rejects a confirmation when the destination Share link is replaced", async () => {
    folder("dest", "Shared destination");
    file("note", "Private note");
    const refs: ItemRef[] = [{ type: "file", id: "note" }];
    share("token-one", "folder", "dest");
    const snapshot = await readMoveSnapshot(env, OWNER, refs, "dest");
    mem.exec(`UPDATE shares SET revoked_at = ${TS + 1} WHERE token = 'token-one'`);
    share("token-two", "folder", "dest");
    expect(await moveItemsBatch(env, OWNER, refs, "dest", true, snapshot, [], false, true)).toBe(
      false,
    );
    expect(
      rows<{ folder_id: string | null }>(`SELECT folder_id FROM files WHERE id = 'note'`)[0]
        ?.folder_id,
    ).toBeNull();
  });

  it("uses the proposed parent for descendants' download policy", async () => {
    folder("public-dest", "No-download destination");
    publication("pub-dest", "folder", "public-dest", "no-download", "direct", 0);
    folder("source", "Private source");
    folder("child", "Nested child", "source");
    file("nested-note", "Nested note", "child");
    const refs: ItemRef[] = [{ type: "folder", id: "source" }];
    const snapshot = await readMoveSnapshot(env, OWNER, refs, "public-dest");
    const plan = await planMoveInheritance(env, OWNER, refs, "public-dest", snapshot);
    expect(plan.map((entry) => [entry.type, entry.id, entry.allowDownload]).sort()).toEqual([
      ["file", "nested-note", 0],
      ["folder", "child", 0],
      ["folder", "source", 0],
    ]);
    expect(
      await moveItemsBatch(env, OWNER, refs, "public-dest", true, snapshot, plan, false, true),
    ).toBe(true);
    expect(
      rows<{ target_id: string; allow_download: number; source: string }>(
        `SELECT target_id, allow_download, source FROM hosted_publications ORDER BY target_id`,
      ),
    ).toEqual([
      { target_id: "child", allow_download: 0, source: "inherited" },
      { target_id: "nested-note", allow_download: 0, source: "inherited" },
      { target_id: "public-dest", allow_download: 0, source: "direct" },
      { target_id: "source", allow_download: 0, source: "inherited" },
    ]);
  });

  it("revokes conflicting Share links only after Public confirmation", async () => {
    folder("public-dest", "Public destination");
    publication("pub-dest", "folder", "public-dest", "public-destination", "direct", 1);
    file("note", "Linked note");
    share("note-token", "file", "note");
    const refs: ItemRef[] = [{ type: "file", id: "note" }];
    const snapshot = await readMoveSnapshot(env, OWNER, refs, "public-dest");
    const plan = await planMoveInheritance(env, OWNER, refs, "public-dest", snapshot);
    expect(plan).toMatchObject([{ type: "file", id: "note", allowDownload: 1 }]);
    const expectedShares = JSON.stringify(snapshot.shares);
    expect(
      await moveItemsBatch(env, OWNER, refs, "public-dest", false, snapshot, plan, true, true),
    ).toBe(false);
    expect(
      await moveItemsBatch(env, OWNER, refs, "public-dest", true, snapshot, plan, true, true),
    ).toBe(true);
    expect(
      rows<{ revoked_at: number | null }>(
        `SELECT revoked_at FROM shares WHERE token = 'note-token'`,
      )[0]?.revoked_at,
    ).not.toBeNull();
    expect(
      rows<{ source: string }>(`SELECT source FROM hosted_publications WHERE target_id = 'note'`)[0]
        ?.source,
    ).toBe("inherited");
    expect(JSON.stringify(snapshot.shares)).toBe(expectedShares);
  });
});
