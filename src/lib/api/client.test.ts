import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, shares } from "./client";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

function mockFetch(handler: (url: string) => Response) {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) =>
    handler(String(input)),
  ) as typeof fetch;
}

function fileResponse() {
  return new Response(JSON.stringify({ kind: "notes", format: "markdown-v1", source: "# Hi" }), {
    status: 200,
    headers: {
      "content-type": "application/json",
      "x-share-target-type": "file",
      "x-share-allow-download": "1",
      "x-file-id": "file-1",
      "x-file-name": "Note",
      "x-file-kind": "notes",
      "x-file-version": "1",
      "x-file-updated-at": "1",
      "x-file-has-thumb": "0",
    },
  });
}

function folderPayload() {
  return {
    share: {
      token: "folder-token",
      permission: "read",
      allowDownload: true,
      label: null,
      sharedBy: null,
      expiresAt: null,
    },
    root: {
      id: "root",
      parentId: null,
      name: "Root",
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
    },
    folders: [],
    files: [],
  };
}

function folderResponse() {
  return new Response(JSON.stringify(folderPayload()), {
    status: 200,
    headers: {
      "content-type": "application/json",
      "x-share-target-type": "folder",
      "x-share-allow-download": "1",
    },
  });
}

describe("public share response validation", () => {
  it("loadFolder rejects a standalone file token with ApiError instead of casting", async () => {
    mockFetch(() => fileResponse());
    const result = shares.loadFolder("file-token");
    await expect(result).rejects.toBeInstanceOf(ApiError);
    await expect(shares.loadFolder("file-token")).rejects.toMatchObject({
      status: 404,
      message: "this link is not a folder share",
    });
  });

  it("loadFolder rejects a malformed folder payload", async () => {
    mockFetch(
      () =>
        new Response(JSON.stringify({ kind: "notes", source: "# not a folder" }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-share-target-type": "folder",
          },
        }),
    );
    await expect(shares.loadFolder("bad-folder")).rejects.toMatchObject({
      message: "invalid shared folder response",
    });
  });

  it("loadFolder resolves a valid folder payload", async () => {
    mockFetch(() => folderResponse());
    const payload = await shares.loadFolder("folder-token");
    expect(payload.root.id).toBe("root");
    expect(payload.share.permission).toBe("read");
  });

  it("peek discriminates folder and file responses", async () => {
    mockFetch(() => folderResponse());
    const folder = await shares.peek("folder-token");
    expect(folder.type).toBe("folder");
    if (folder.type === "folder") expect(folder.payload.root.id).toBe("root");

    mockFetch(() => fileResponse());
    const file = await shares.peek("file-token");
    expect(file.type).toBe("file");
    if (file.type === "file") {
      expect(file.file.meta.id).toBe("file-1");
      expect(file.file.permission).toBe("read");
    }
  });

  it("load rejects a folder response and peek rejects an unknown target type", async () => {
    mockFetch(() => folderResponse());
    await expect(shares.load("folder-token")).rejects.toMatchObject({
      message: "this link is not a file share",
    });

    mockFetch(
      () =>
        new Response(JSON.stringify({}), {
          status: 200,
          headers: { "x-share-target-type": "unknown" },
        }),
    );
    await expect(shares.peek("bad")).rejects.toMatchObject({
      message: "invalid share response",
    });
  });
});
