import { describe, expect, it } from "vitest";
import type { FolderMeta, FolderSharePayload } from "@/lib/api/client";
import {
  parseShareView,
  resolveSharedFolderId,
  resolveSharedReturnFolder,
  resolveSharedReturnUrl,
  sharedFileUrl,
  sharedFolderTrail,
  sharedFolderUrl,
} from "./shareNavigation";

function folder(id: string, name: string, parentId: string | null): FolderMeta {
  return {
    id,
    parentId,
    name,
    tags: [],
    fileCount: 0,
    subfolderCount: 0,
    previews: [],
    activeShareCount: 0,
    starredAt: null,
    icon: null,
    color: null,
    description: null,
    status: null,
    pinnedAt: null,
    createdAt: 1,
    updatedAt: 1,
  };
}

const privateParent = folder("private-parent", "Private Parent", null);
const root = folder("root", "Shared Root", "private-parent");
const child = folder("child", "Chapter One", "root");
const grandchild = folder("grandchild", "Section A", "child");
const unrelated = folder("unrelated", "Private Vault", null);

function payload(): FolderSharePayload {
  return {
    share: {
      token: "tok",
      permission: "read",
      allowDownload: true,
      label: null,
      sharedBy: null,
      expiresAt: null,
    },
    root,
    folders: [root, child, grandchild],
    files: [
      {
        id: "file-in-grandchild",
        folderId: "grandchild",
        name: "Deep Note",
        kind: "notes",
        tags: [],
        version: 1,
        sizeBytes: 10,
        mime: null,
        hasThumb: false,
        thumbUpdatedAt: 0,
        activeShareCount: 0,
        starredAt: null,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "file-in-root",
        folderId: "root",
        name: "Root Note",
        kind: "notes",
        tags: [],
        version: 1,
        sizeBytes: 10,
        mime: null,
        hasThumb: false,
        thumbUpdatedAt: 0,
        activeShareCount: 0,
        starredAt: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  };
}

describe("share view navigation", () => {
  it("parses Grid/List view aliases and ignores invalid values", () => {
    expect(parseShareView("grid")).toBe("cards");
    expect(parseShareView("cards")).toBe("cards");
    expect(parseShareView("list")).toBe("list");
    expect(parseShareView("")).toBeNull();
    expect(parseShareView("nope")).toBeNull();
    expect(parseShareView(null)).toBeNull();
  });

  it("builds folder URLs with the folder and canonical view, omitting the root folder", () => {
    expect(sharedFolderUrl("tok")).toBe("/share/tok");
    expect(sharedFolderUrl("tok", { rootId: "root", folderId: "root", layout: "cards" })).toBe(
      "/share/tok?view=grid",
    );
    expect(sharedFolderUrl("tok", { rootId: "root", folderId: "grandchild", layout: "list" })).toBe(
      "/share/tok?folder=grandchild&view=list",
    );
    expect(sharedFolderUrl("tok", { rootId: "root", folderId: "grandchild" })).toBe(
      "/share/tok?folder=grandchild",
    );
  });

  it("builds file URLs carrying the originating folder and view", () => {
    expect(sharedFileUrl("tok", "file-in-grandchild")).toBe("/share/tok/files/file-in-grandchild");
    expect(
      sharedFileUrl("tok", "file-in-root", {
        rootId: "root",
        folderId: "root",
        layout: "list",
      }),
    ).toBe("/share/tok/files/file-in-root?view=list");
    expect(
      sharedFileUrl("tok", "file-in-grandchild", {
        rootId: "root",
        folderId: "grandchild",
        layout: "cards",
      }),
    ).toBe("/share/tok/files/file-in-grandchild?folder=grandchild&view=grid");
  });

  it("only resolves folder references inside the authorized subtree", () => {
    const rootAndChildren = [root, child, grandchild];
    expect(resolveSharedFolderId(null, root, rootAndChildren)).toBe("root");
    expect(resolveSharedFolderId("grandchild", root, rootAndChildren)).toBe("grandchild");
    expect(resolveSharedFolderId("private-parent", root, rootAndChildren)).toBe("root");
    expect(resolveSharedFolderId("unrelated", root, rootAndChildren)).toBe("root");
  });

  it("keeps breadcrumb trails rooted at the shared subtree", () => {
    const withPrivateAncestor = [privateParent, root, child, grandchild, unrelated];
    expect(sharedFolderTrail(root, withPrivateAncestor, "grandchild").map((f) => f.id)).toEqual([
      "root",
      "child",
      "grandchild",
    ]);
    expect(sharedFolderTrail(root, withPrivateAncestor, "unrelated").map((f) => f.id)).toEqual([
      "root",
    ]);
  });

  it("validates explicit return folders and otherwise derives the containing folder", () => {
    const p = payload();
    expect(resolveSharedReturnFolder(p, "file-in-grandchild", "grandchild")).toBe("grandchild");
    expect(resolveSharedReturnFolder(p, "file-in-grandchild", "root")).toBeNull();
    expect(resolveSharedReturnFolder(p, "file-in-grandchild", "unrelated")).toBeNull();
    expect(resolveSharedReturnFolder(p, "file-in-grandchild", "private-parent")).toBeNull();
    expect(resolveSharedReturnFolder(p, "file-in-grandchild", null)).toBe("grandchild");
    expect(resolveSharedReturnFolder(p, "file-in-root", null)).toBeNull();
    expect(resolveSharedReturnFolder(p, "missing-file", null)).toBeNull();
    expect(resolveSharedReturnFolder(null, "file-in-grandchild", "grandchild")).toBeNull();
  });

  it("builds safe return URLs from authorized folders only", () => {
    const p = payload();
    expect(resolveSharedReturnUrl("tok", p, "file-in-grandchild", "unrelated", "list")).toBe(
      "/share/tok?view=list",
    );
    expect(resolveSharedReturnUrl("tok", p, "file-in-grandchild", null, "list")).toBe(
      "/share/tok?folder=grandchild&view=list",
    );
    expect(resolveSharedReturnUrl("tok", p, "file-in-root", "root", "grid")).toBe(
      "/share/tok?view=grid",
    );
  });
});
