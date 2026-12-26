import { describe, expect, it } from "vitest";
import {
  deleteCommittedBlobs,
  deleteKeysWithPrefix,
  r2FileKey,
  r2ThumbKey,
  readCommittedBlob,
  thumbRecoveryPrefix,
} from "../lib/responses";
import type { Env, FileRow } from "../types";
import { deleteFileObjects } from "./delete-cascade";
import { r2NoteAttachmentPrefix } from "./note-attachments";
import { r2StaticSitePrefix } from "./static-site";

interface Stored {
  bytes: Uint8Array;
  etag: string;
}

class FakeR2 {
  store = new Map<string, Stored>();
  failList: (() => boolean) | null = null;
  failListOnPage: number | null = null;
  failDelete: (() => boolean) | null = null;
  omitCursorOnTruncation = false;
  pageLimit = 1000;
  private listCalls = 0;
  private sequence = 0;

  async put(key: string, value: string): Promise<unknown> {
    const etag = `"etag-${++this.sequence}"`;
    this.store.set(key, { bytes: new TextEncoder().encode(value), etag });
    return { key, etag };
  }

  async head(key: string): Promise<unknown> {
    const stored = this.store.get(key);
    return stored ? { key, etag: stored.etag, size: stored.bytes.byteLength } : null;
  }

  async get(key: string): Promise<unknown> {
    const stored = this.store.get(key);
    if (!stored) return null;
    const bytes = stored.bytes.slice();
    return {
      key,
      etag: stored.etag,
      size: bytes.byteLength,
      get body() {
        return new Response(bytes).body;
      },
      text: async () => new TextDecoder().decode(bytes),
      arrayBuffer: async () => bytes.slice().buffer,
    };
  }

  async list({ prefix, limit, cursor }: { prefix: string; limit?: number; cursor?: string }) {
    this.listCalls += 1;
    if (this.failList?.() || this.failListOnPage === this.listCalls) {
      throw new Error(`list failed for ${prefix}`);
    }
    const pageLimit = Math.min(limit ?? this.pageLimit, this.pageLimit);
    const keys = [...this.store.keys()].filter((key) => key.startsWith(prefix)).sort();
    const start = cursor ? Math.max(0, keys.indexOf(cursor) + 1) : 0;
    const page = keys.slice(start, start + pageLimit);
    const truncated = start + page.length < keys.length;
    return {
      objects: page.map((key) => ({ key, size: this.store.get(key)?.bytes.byteLength ?? 0 })),
      truncated,
      cursor: truncated && this.omitCursorOnTruncation ? undefined : page.at(-1),
    };
  }

  async delete(keys: string | string[]): Promise<void> {
    if (this.failDelete?.()) throw new Error("delete failed");
    for (const key of typeof keys === "string" ? [keys] : keys) this.store.delete(key);
  }

  keys(): string[] {
    return [...this.store.keys()].sort();
  }
}

function fakeEnv(r2: FakeR2): Env {
  return { R2: r2 as unknown as R2Bucket } as unknown as Env;
}

function rowWith(committedKey: string | null): FileRow {
  return {
    id: "file-1",
    owner: "user-1",
    folder_id: null,
    name: "Note",
    kind: "notes",
    version: 2,
    size_bytes: 10,
    committed_key: committedKey,
    mime: null,
    has_thumb: false,
    thumb_updated_at: 0,
    created_at: 1,
    updated_at: 1,
    deleted_at: null,
    trashed_via: null,
    starred_at: null,
  };
}

describe("committed blob storage", () => {
  it("prefers the row's committed key and reads canonical only for legacy rows", async () => {
    const r2 = new FakeR2();
    await r2.put(r2FileKey("file-1"), "stale canonical");
    await r2.put("committed/file-1/claim-9.json", "authoritative");
    const env = fakeEnv(r2);

    expect(await (await readCommittedBlob(env, rowWith(null)))?.text()).toBe("stale canonical");
    expect(
      await (await readCommittedBlob(env, rowWith("committed/file-1/claim-9.json")))?.text(),
    ).toBe("authoritative");
    await expect(
      readCommittedBlob(env, rowWith("committed/file-1/missing.json")),
    ).resolves.toBeNull();
    expect(textAt(r2, r2FileKey("file-1"))).toBe("stale canonical");
  });

  it("prunes superseded committed keys while keeping an explicit survivor", async () => {
    const r2 = new FakeR2();
    await r2.put("committed/file-1/old-version.json", "old");
    await r2.put("committed/file-1/failed-claim.json", "orphan");
    await r2.put("committed/file-1/live.json", "live");

    await deleteCommittedBlobs(fakeEnv(r2), "file-1", ["committed/file-1/live.json"]);

    expect(r2.keys()).toEqual(["committed/file-1/live.json"]);
  });

  it("removes every file-owned R2 object on purge, including committed and recovery keys", async () => {
    const r2 = new FakeR2();
    const id = "file-1";
    for (const key of [
      r2FileKey(id),
      r2ThumbKey(id),
      "committed/file-1/old-v1.json",
      "committed/file-1/old-v2.json",
      "committed/file-1/orphan.json",
      `${thumbRecoveryPrefix(id)}write-1/svg`,
      `${r2NoteAttachmentPrefix(id)}img.png`,
      `${r2StaticSitePrefix(id)}index.html`,
      r2FileKey("unrelated"),
    ]) {
      await r2.put(key, "bytes");
    }

    await deleteFileObjects(fakeEnv(r2), [{ id }]);

    expect(r2.keys()).toEqual([r2FileKey("unrelated")]);
  });

  it("propagates prefix list, delete and missing-cursor pagination failures for retry", async () => {
    const r2 = new FakeR2();
    await r2.put("committed/file-1/a.json", "a");
    await r2.put("committed/file-1/b.json", "b");

    r2.failList = () => true;
    await expect(deleteCommittedBlobs(fakeEnv(r2), "file-1")).rejects.toThrow("list failed");
    r2.failList = null;

    r2.failDelete = () => true;
    await expect(deleteCommittedBlobs(fakeEnv(r2), "file-1")).rejects.toThrow("delete failed");
    r2.failDelete = null;

    r2.pageLimit = 1;
    r2.omitCursorOnTruncation = true;
    await expect(deleteKeysWithPrefix(fakeEnv(r2), "committed/file-1/")).rejects.toThrow(
      "did not return a cursor",
    );
    r2.omitCursorOnTruncation = false;
    r2.pageLimit = 1000;

    // The first page was deleted before the failure; the remaining key can be
    // handled on retry with `keep` respected.
    expect(r2.keys()).toEqual(["committed/file-1/b.json"]);
    await expect(
      deleteKeysWithPrefix(fakeEnv(r2), "committed/file-1/", ["committed/file-1/b.json"]),
    ).resolves.toEqual([]);
    expect(r2.keys()).toEqual(["committed/file-1/b.json"]);
  });

  it("propagates a pagination failure on a later page", async () => {
    const r2 = new FakeR2();
    await r2.put("committed/file-1/a.json", "a");
    await r2.put("committed/file-1/b.json", "b");
    r2.pageLimit = 1;
    r2.failListOnPage = 2;

    await expect(deleteCommittedBlobs(fakeEnv(r2), "file-1")).rejects.toThrow("list failed");
    expect(r2.keys()).toEqual(["committed/file-1/b.json"]);
  });
});

function textAt(r2: FakeR2, key: string): string {
  return new TextDecoder().decode(r2.store.get(key)?.bytes);
}
