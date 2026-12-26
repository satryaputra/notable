import { beforeEach, describe, expect, it, vi } from "vitest";
import { committedBlobKey, r2FileKey, streamFileResponse } from "../lib/responses";
import type { Env, FileRow } from "../types";
import { putFileBlob } from "./file-blob";

const filesRepoMock = vi.hoisted(() => ({
  findById: vi.fn(
    async (_env: unknown, _owner: string, _id: string): Promise<FileRow | null> => null,
  ),
  updateMeta: vi.fn(async () => {}),
  updateMetaIfUnchanged: vi.fn(async () => true),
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
  etag: string;
  httpMetadata?: R2HTTPMetadata;
  customMetadata?: Record<string, string>;
}

interface PutOptions {
  httpMetadata?: R2HTTPMetadata;
  customMetadata?: Record<string, string>;
  onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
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
  private sequence = 0;

  async put(key: string, value: unknown, opts: PutOptions = {}): Promise<unknown> {
    if (this.failPut?.(key)) throw new Error(`put failed for ${key}`);
    const bytes = await bytesOf(value);
    // Conditional checks happen atomically at write time, after any awaits.
    const current = this.store.get(key);
    if (opts.onlyIf?.etagMatches !== undefined && current?.etag !== opts.onlyIf.etagMatches) {
      return null;
    }
    if (opts.onlyIf?.etagDoesNotMatch !== undefined) {
      const fails =
        opts.onlyIf.etagDoesNotMatch === "*"
          ? Boolean(current)
          : current?.etag === opts.onlyIf.etagDoesNotMatch;
      if (fails) return null;
    }
    const etag = `"etag-${++this.sequence}"`;
    this.store.set(key, {
      bytes,
      etag,
      httpMetadata: opts.httpMetadata,
      customMetadata: opts.customMetadata,
    });
    return { key, etag };
  }

  private async headOrGet(key: string, withBody: boolean): Promise<unknown> {
    const stored = this.store.get(key);
    if (!stored) return null;
    const slice = stored.bytes.slice();
    return {
      key,
      size: slice.byteLength,
      etag: stored.etag,
      httpMetadata: stored.httpMetadata,
      customMetadata: stored.customMetadata,
      ...(withBody
        ? {
            get body() {
              return new Response(slice).body;
            },
            arrayBuffer: async () => {
              this.arrayBufferReads += 1;
              return slice.slice().buffer;
            },
            text: async () => new TextDecoder().decode(slice),
          }
        : {}),
    };
  }

  async head(key: string): Promise<unknown> {
    return await this.headOrGet(key, false);
  }

  async get(key: string): Promise<unknown> {
    return await this.headOrGet(key, true);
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

function putRequest(row: FileRow, source: string): Request {
  return new Request(`https://notable.test/api/files/${row.id}`, {
    method: "PUT",
    body: notesBody(source),
  });
}

function textAt(r2: FakeR2, key: string): string | undefined {
  const stored = r2.store.get(key);
  return stored ? new TextDecoder().decode(stored.bytes) : undefined;
}

describe("putFileBlob committed-only writes and recovery", () => {
  let r2: FakeR2;
  let env: Env;

  beforeEach(() => {
    r2 = new FakeR2();
    env = { R2: r2 as unknown as R2Bucket } as unknown as Env;
    filesRepoMock.findById.mockReset();
    filesRepoMock.updateMeta.mockReset();
    filesRepoMock.updateMetaIfUnchanged.mockReset();
    tagsRepoMock.listForEntity.mockReset();
    sharesRepoMock.countActiveByTarget.mockReset();
    filesRepoMock.findById.mockImplementation(async (_env, _owner, id) =>
      id === "note1" ? notesRow() : null,
    );
    filesRepoMock.updateMeta.mockResolvedValue(undefined);
    filesRepoMock.updateMetaIfUnchanged.mockResolvedValue(true);
    tagsRepoMock.listForEntity.mockResolvedValue([]);
    sharesRepoMock.countActiveByTarget.mockResolvedValue(new Map());
  });

  it("keeps the last committed blob visible to anonymous reads when metadata commit fails", async () => {
    const row = notesRow();
    const original = notesBody("keep me");
    await r2.put(r2FileKey(row.id), original, {
      httpMetadata: { contentType: "application/json" },
    });
    await r2.put(committedBlobKey(row.id, row.version), original, {
      httpMetadata: { contentType: "application/json" },
    });
    let anonymousSaw = "";
    filesRepoMock.updateMetaIfUnchanged.mockImplementation(async () => {
      // Interleave an anonymous read between the versioned R2 claim and the
      // metadata commit that fails.
      const response = await streamFileResponse({ R2: r2 as unknown as R2Bucket }, row);
      anonymousSaw = await response.text();
      throw new Error("d1 unavailable");
    });

    await expect(putFileBlob(env, row, putRequest(row, "overwrite"))).rejects.toThrow(
      "d1 unavailable",
    );

    expect(anonymousSaw).toBe(original);
    expect(textAt(r2, r2FileKey(row.id))).toBe(original);
    expect(textAt(r2, committedBlobKey(row.id, row.version))).toBe(original);
    expect(r2.store.has(committedBlobKey(row.id, row.version + 1))).toBe(false);
  });

  it("keeps the previous blob when the replacement R2 put fails", async () => {
    const row = notesRow();
    const original = notesBody("keep me");
    await r2.put(r2FileKey(row.id), original);
    r2.failPut = (key) => key === committedBlobKey(row.id, row.version + 1);

    await expect(putFileBlob(env, row, putRequest(row, "overwrite"))).rejects.toThrow("put failed");

    expect(textAt(r2, r2FileKey(row.id))).toBe(original);
    expect(filesRepoMock.updateMetaIfUnchanged).not.toHaveBeenCalled();
  });

  it("commits the versioned blob without buffering the live object through arrayBuffer", async () => {
    const row = notesRow();
    await r2.put(r2FileKey(row.id), notesBody("keep me"));
    r2.arrayBufferReads = 0;

    const response = await putFileBlob(env, row, putRequest(row, "next"));

    expect(response.status).toBe(200);
    expect(r2.arrayBufferReads).toBe(0);
    expect(textAt(r2, r2FileKey(row.id))).toBe(notesBody("next"));
    expect(textAt(r2, committedBlobKey(row.id, row.version + 1))).toBe(notesBody("next"));
    expect(filesRepoMock.updateMetaIfUnchanged).toHaveBeenCalledWith(
      env,
      row.owner,
      row.id,
      { version: row.version, size_bytes: row.size_bytes },
      expect.objectContaining({ version: row.version + 1 }),
    );
  });

  it("rejects a stale replacement when a concurrent write bumped the version", async () => {
    const row = notesRow();
    const original = notesBody("keep me");
    await r2.put(r2FileKey(row.id), original);
    const concurrent = { ...row, version: 4, size_bytes: 40 };
    filesRepoMock.findById.mockImplementation(async (_env, _owner, id) =>
      id === row.id ? concurrent : null,
    );

    const response = await putFileBlob(env, row, putRequest(row, "overwrite"));

    expect(response.status).toBe(409);
    expect(((await response.json()) as { current: { version: number } }).current.version).toBe(4);
    expect(textAt(r2, r2FileKey(row.id))).toBe(original);
    expect(r2.store.has(committedBlobKey(row.id, row.version + 1))).toBe(false);
    expect(filesRepoMock.updateMetaIfUnchanged).not.toHaveBeenCalled();
  });

  it("rejects a stale replacement when a concurrent shrink invalidated the reserved growth", async () => {
    const row = notesRow();
    const original = notesBody("keep me");
    await r2.put(r2FileKey(row.id), original);
    // Same version, smaller size_bytes (e.g. a rename mirror or shrink that
    // freed capacity another write reserved before this save commits).
    const shrunk = { ...row, size_bytes: 4 };
    filesRepoMock.findById.mockImplementation(async (_env, _owner, id) =>
      id === row.id ? shrunk : null,
    );

    const response = await putFileBlob(env, row, putRequest(row, "x".repeat(500)));

    expect(response.status).toBe(413);
    expect(textAt(r2, r2FileKey(row.id))).toBe(original);
    expect(r2.store.has(committedBlobKey(row.id, row.version + 1))).toBe(false);
    expect(filesRepoMock.updateMetaIfUnchanged).not.toHaveBeenCalled();
  });

  it("admits only one of two saves racing on the same next version", async () => {
    const row = notesRow();
    await r2.put(r2FileKey(row.id), notesBody("seed"));

    const responses = await Promise.all([
      putFileBlob(env, row, putRequest(row, "first")),
      putFileBlob(env, row, putRequest(row, "second")),
    ]);

    expect(responses.map((res) => res.status).sort()).toEqual([200, 409]);
    const winner = responses[0].status === 200 ? responses[0] : responses[1];
    const winnerMeta = (await winner.json()) as { version: number; sizeBytes: number };
    expect(winnerMeta.version).toBe(row.version + 1);
    const committed = textAt(r2, committedBlobKey(row.id, winnerMeta.version));
    if (!committed) throw new Error("committed blob missing");
    expect((JSON.parse(committed) as { source: string }).source).toBe(
      winner === responses[0] ? "first" : "second",
    );
  });
});
