import { beforeEach, describe, expect, it, vi } from "vitest";
import { r2FileKey } from "../lib/responses";
import type { Env, FileRow } from "../types";
import { putFileBlob } from "./file-blob";

const filesRepoMock = vi.hoisted(() => ({
  updateMeta: vi.fn(async () => {}),
}));
const tagsRepoMock = vi.hoisted(() => ({
  listForEntity: vi.fn(async () => []),
}));
const sharesRepoMock = vi.hoisted(() => ({
  countActiveByTarget: vi.fn(async () => new Map()),
}));

vi.mock("../db/repos/files", () => filesRepoMock);
vi.mock("../db/repos/tags", () => tagsRepoMock);
vi.mock("../db/repos/shares", () => sharesRepoMock);

interface StoredObject {
  bytes: Uint8Array;
  httpMetadata?: R2HTTPMetadata;
}

async function bytesOf(value: unknown): Promise<Uint8Array> {
  if (value == null) return new Uint8Array();
  if (typeof value === "string") return new TextEncoder().encode(value);
  if (value instanceof Uint8Array) return value.slice();
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value)) {
    const view = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return view.slice();
  }
  if (value instanceof ReadableStream) {
    return new Uint8Array(await new Response(value).arrayBuffer());
  }
  throw new Error("unsupported fake R2 value");
}

class FakeR2 {
  store = new Map<string, StoredObject>();
  arrayBufferReads = 0;
  failPut: ((key: string) => boolean) | null = null;

  async put(
    key: string,
    value: unknown,
    opts: { httpMetadata?: R2HTTPMetadata } = {},
  ): Promise<unknown> {
    if (this.failPut?.(key)) throw new Error(`put failed for ${key}`);
    this.store.set(key, { bytes: await bytesOf(value), httpMetadata: opts.httpMetadata });
    return { key };
  }

  async get(key: string): Promise<unknown> {
    const stored = this.store.get(key);
    if (!stored) return null;
    const slice = stored.bytes.slice();
    const body = new Response(slice).body;
    return {
      key,
      size: slice.byteLength,
      httpMetadata: stored.httpMetadata,
      get body() {
        return body;
      },
      arrayBuffer: async () => {
        this.arrayBufferReads += 1;
        return slice.slice().buffer;
      },
      text: async () => new TextDecoder().decode(slice),
    };
  }

  async delete(keys: string | string[]): Promise<void> {
    for (const key of typeof keys === "string" ? [keys] : keys) this.store.delete(key);
  }
}

function notesRow(id = "note1"): FileRow {
  return {
    id,
    owner: "user1",
    folder_id: null,
    name: "Notes",
    kind: "notes",
    version: 3,
    size_bytes: 48,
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

function notesBody(source: string): string {
  return JSON.stringify({ kind: "notes", format: "markdown-v1", source });
}

describe("putFileBlob failed write recovery", () => {
  let r2: FakeR2;
  let env: Env;

  beforeEach(() => {
    r2 = new FakeR2();
    env = { R2: r2 as unknown as R2Bucket } as unknown as Env;
    filesRepoMock.updateMeta.mockReset();
    filesRepoMock.updateMeta.mockResolvedValue(undefined);
    tagsRepoMock.listForEntity.mockResolvedValue([]);
    sharesRepoMock.countActiveByTarget.mockResolvedValue(new Map());
  });

  it("keeps the previous blob when metadata commit fails after the R2 overwrite", async () => {
    const row = notesRow();
    const original = notesBody("keep me");
    await r2.put(r2FileKey(row.id), original, {
      httpMetadata: { contentType: "application/json" },
    });
    filesRepoMock.updateMeta.mockRejectedValueOnce(new Error("d1 unavailable"));

    await expect(
      putFileBlob(
        env,
        row,
        new Request("https://notable.test/api/files/note1", {
          method: "PUT",
          body: notesBody("overwrite"),
        }),
      ),
    ).rejects.toThrow("d1 unavailable");

    expect(new TextDecoder().decode(r2.store.get(r2FileKey(row.id))?.bytes)).toBe(original);
    expect([...r2.store.keys()].filter((key) => key.startsWith("write-recover/"))).toEqual([]);
  });

  it("keeps the previous blob when the replacement R2 put fails", async () => {
    const row = notesRow();
    const original = notesBody("keep me");
    await r2.put(r2FileKey(row.id), original);
    r2.failPut = (key) => key === r2FileKey(row.id);

    await expect(
      putFileBlob(
        env,
        row,
        new Request("https://notable.test/api/files/note1", {
          method: "PUT",
          body: notesBody("overwrite"),
        }),
      ),
    ).rejects.toThrow("put failed");

    expect(new TextDecoder().decode(r2.store.get(r2FileKey(row.id))?.bytes)).toBe(original);
    expect(filesRepoMock.updateMeta).not.toHaveBeenCalled();
  });

  it("snapshots the existing blob without buffering it through arrayBuffer", async () => {
    const row = notesRow();
    await r2.put(r2FileKey(row.id), notesBody("keep me"));
    r2.arrayBufferReads = 0;

    const response = await putFileBlob(
      env,
      row,
      new Request("https://notable.test/api/files/note1", {
        method: "PUT",
        body: notesBody("next"),
      }),
    );

    expect(response.status).toBe(200);
    expect(r2.arrayBufferReads).toBe(0);
    expect(new TextDecoder().decode(r2.store.get(r2FileKey(row.id))?.bytes)).toBe(
      notesBody("next"),
    );
  });
});
