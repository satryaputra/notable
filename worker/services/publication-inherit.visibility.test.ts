import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMemoryD1, type MemoryD1 } from "../test/d1-memory";
import type { Env } from "../types";
import {
  loadDestinationAccess,
  loadEffectiveVisibility,
  moveWouldWidenAccess,
} from "./publication-inherit";

// Inherited Share and Public visibility checks against in-memory SQLite.
// No Wrangler or HTTP bindings.

const OWNER = "user-alice";
const TS = 1_700_000_000_000;

let mem: MemoryD1;
let env: Env;

function folder(id: string, name: string, parentId: string | null = null) {
  mem.exec(
    `INSERT INTO folders (id, owner, parent_id, name, created_at, updated_at, deleted_at)
     VALUES ('${id}', '${OWNER}', ${parentId ? `'${parentId}'` : "NULL"}, '${name}', ${TS}, ${TS}, NULL)`,
  );
}

function file(id: string, name: string, folderId: string | null = null) {
  mem.exec(
    `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at)
     VALUES ('${id}', '${OWNER}', ${folderId ? `'${folderId}'` : "NULL"}, '${name}', 'notes', 1, 10, 0, 0, ${TS}, ${TS}, NULL)`,
  );
}

function publication(
  id: string,
  type: "file" | "folder",
  targetId: string,
  slug: string,
  source: "direct" | "inherited" = "direct",
) {
  mem.exec(
    `INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, allow_download, source, created_at, updated_at)
     VALUES ('${id}', '${OWNER}', '${type}', '${targetId}', '${slug}', 1, '${source}', ${TS}, ${TS})`,
  );
}

function share(token: string, type: "file" | "folder", targetId: string) {
  mem.exec(
    `INSERT INTO shares (token, owner, target_type, target_id, permission, allow_download, created_at)
     VALUES ('${token}', '${OWNER}', '${type}', '${targetId}', 'read', 1, ${TS})`,
  );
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

describe("effective visibility and destination access", () => {
  it("reports inherited Share grants and direct Share badges", async () => {
    folder("shared-root", "Shared root");
    folder("child", "Child folder", "shared-root");
    file("leaf", "Leaf note", "child");
    file("direct", "Directly linked");
    share("root-token", "folder", "shared-root");
    share("direct-token", "file", "direct");

    const visibility = await loadEffectiveVisibility(env, OWNER, [
      { type: "file", id: "leaf", parentId: "child" },
      { type: "file", id: "direct", parentId: null },
    ]);
    expect(visibility.get("file:leaf")).toEqual({
      visibility: "share",
      visibilityGrant: { folderId: "shared-root", folderName: "Shared root" },
    });
    expect(visibility.get("file:direct")).toEqual({
      visibility: "share",
      visibilityGrant: null,
    });
  });

  it("prefers a Public ancestor over a nearer Share ancestor", async () => {
    folder("public-root", "Public root");
    folder("shared-middle", "Shared middle", "public-root");
    file("leaf", "Leaf note", "shared-middle");
    publication("pub-root", "folder", "public-root", "public-root");
    share("middle-token", "folder", "shared-middle");

    const visibility = await loadEffectiveVisibility(env, OWNER, [
      { type: "file", id: "leaf", parentId: "shared-middle" },
    ]);
    expect(visibility.get("file:leaf")).toEqual({
      visibility: "public",
      visibilityGrant: { folderId: "public-root", folderName: "Public root" },
    });
    expect(await loadDestinationAccess(env, OWNER, "shared-middle")).toEqual({
      access: "public",
      grant: { folderId: "public-root", folderName: "Public root" },
    });
  });

  it("detects Share destinations on ancestors and widens access for private items", async () => {
    folder("shared-root", "Shared root");
    folder("private-child", "Private child", "shared-root");
    file("private-note", "Private note");
    share("root-token", "folder", "shared-root");

    expect(await loadDestinationAccess(env, OWNER, "private-child")).toEqual({
      access: "share",
      grant: { folderId: "shared-root", folderName: "Shared root" },
    });
    const refs = [{ type: "file" as const, id: "private-note" }];
    expect(await moveWouldWidenAccess(env, OWNER, refs, "private-child")).toBe(true);

    share("note-token", "file", "private-note");
    expect(await moveWouldWidenAccess(env, OWNER, refs, "private-child")).toBe(false);
  });
});
