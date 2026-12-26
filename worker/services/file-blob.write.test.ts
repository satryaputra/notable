import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  committedBlobPrefix,
  deleteCommittedBlobs,
  deleteKeysWithPrefix,
  r2FileKey,
  readCommittedBlob,
  stagedCommittedBlobKey,
  streamFileResponse,
  thumbRecoveryPrefix,
} from "../lib/responses";
import type { Env, FileRow } from "../types";
import { FileBlobConflictError, mirrorRenameIntoExcalidrawBlob, putFileBlob } from "./file-blob";

const filesRepoMock = vi.hoisted(() => ({
  findById: vi.fn(
    async (_env: unknown, _owner: string, _id: string): Promise<FileRow | null> => null,
  ),
  updateMeta: vi.fn(async () => {}),
  updateMetaIfUnchanged: vi.fn(
    async (
      _env: unknown,
      _owner: string,
      _id: string,
      _expected: { version: number; size_bytes: number; committed_key: string | null },
      _patch: Partial<FileRow>,
    ) => true,
  ),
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
  failDelete: ((key: string) => boolean) | null = null;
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

  async list({
    prefix,
    limit = 1000,
    cursor,
  }: {
    prefix: string;
    limit?: number;
    cursor?: string;
  }): Promise<unknown> {
    const keys = [...this.store.keys()].filter((key) => key.startsWith(prefix)).sort();
    const start = cursor ? Math.max(0, keys.indexOf(cursor) + 1) : 0;
    const page = keys.slice(start, start + limit);
    return {
      objects: page.map((key) => ({ key, size: this.store.get(key)?.bytes.byteLength ?? 0 })),
      truncated: start + page.length < keys.length,
      cursor: page.at(-1),
    };
  }

  async delete(keys: string | string[]): Promise<void> {
    for (const key of typeof keys === "string" ? [keys] : keys) {
      if (this.failDelete?.(key)) throw new Error(`delete failed for ${key}`);
      this.store.delete(key);
    }
  }

  keysWithPrefix(prefix: string): string[] {
    return [...this.store.keys()].filter((key) => key.startsWith(prefix)).sort();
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
    committed_key: null,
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

function excalidrawRow(id = "draw1"): FileRow {
  return { ...notesRow(id), name: "Sketch", kind: "excalidraw", size_bytes: 48 };
}

function notesBody(source: string): string {
  return JSON.stringify({ kind: "notes", format: "markdown-v1", source });
}

function excalidrawBody(name: string): string {
  return JSON.stringify({ elements: [], appState: { name }, files: {} });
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
  let state: FileRow;

  beforeEach(() => {
    r2 = new FakeR2();
    env = { R2: r2 as unknown as R2Bucket } as unknown as Env;
    state = notesRow();
    filesRepoMock.findById.mockReset();
    filesRepoMock.updateMeta.mockReset();
    filesRepoMock.updateMetaIfUnchanged.mockReset();
    tagsRepoMock.listForEntity.mockReset();
    sharesRepoMock.countActiveByTarget.mockReset();
    filesRepoMock.findById.mockImplementation(async (_env, _owner, id) =>
      id === state.id ? { ...state } : null,
    );
    filesRepoMock.updateMeta.mockResolvedValue(undefined);
    filesRepoMock.updateMetaIfUnchanged.mockImplementation(
      async (_env, _owner, _id, expected, patch) => {
        if (
          state.version !== expected.version ||
          state.size_bytes !== expected.size_bytes ||
          state.committed_key !== expected.committed_key
        ) {
          return false;
        }
        Object.assign(state, patch);
        return true;
      },
    );
    tagsRepoMock.listForEntity.mockResolvedValue([]);
    sharesRepoMock.countActiveByTarget.mockResolvedValue(new Map());
  });

  it("keeps the last committed blob visible to anonymous reads when metadata commit fails", async () => {
    const row = notesRow();
    const original = notesBody("keep me");
    const committed = stagedCommittedBlobKey(row.id, "old-claim");
    await r2.put(r2FileKey(row.id), original, {
      httpMetadata: { contentType: "application/json" },
    });
    await r2.put(committed, original, {
      httpMetadata: { contentType: "application/json" },
    });
    state.committed_key = committed;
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
    expect(textAt(r2, committed)).toBe(original);
    expect(r2.keysWithPrefix(committedBlobPrefix(row.id))).toEqual([committed]);
  });

  it("keeps the previous blob when the replacement R2 put fails", async () => {
    const row = notesRow();
    const original = notesBody("keep me");
    await r2.put(r2FileKey(row.id), original);
    r2.failPut = (key) => key.startsWith(committedBlobPrefix(row.id));

    await expect(putFileBlob(env, row, putRequest(row, "overwrite"))).rejects.toThrow("put failed");

    expect(textAt(r2, r2FileKey(row.id))).toBe(original);
    expect(filesRepoMock.updateMetaIfUnchanged).not.toHaveBeenCalled();
  });

  it("commits the authoritative blob, mirrors canonically and advances the row with CAS", async () => {
    const row = notesRow();
    await r2.put(r2FileKey(row.id), notesBody("keep me"));
    r2.arrayBufferReads = 0;

    const response = await putFileBlob(env, row, putRequest(row, "next"));

    expect(response.status).toBe(200);
    expect(r2.arrayBufferReads).toBe(0);
    expect(textAt(r2, r2FileKey(row.id))).toBe(notesBody("next"));
    expect(state.version).toBe(row.version + 1);
    expect(state.committed_key).toMatch(new RegExp(`^committed/${row.id}/`));
    expect(textAt(r2, state.committed_key as string)).toBe(notesBody("next"));
    expect(r2.keysWithPrefix(committedBlobPrefix(row.id))).toEqual([state.committed_key]);
    expect(filesRepoMock.updateMetaIfUnchanged).toHaveBeenCalledWith(
      env,
      row.owner,
      row.id,
      { version: row.version, size_bytes: row.size_bytes, committed_key: null },
      expect.objectContaining({
        version: row.version + 1,
        committed_key: state.committed_key,
      }),
    );
  });

  it("rejects a stale replacement when a concurrent write bumped the version", async () => {
    const row = notesRow();
    const original = notesBody("keep me");
    await r2.put(r2FileKey(row.id), original);
    const concurrent = { ...state, version: 4, size_bytes: 40 };
    filesRepoMock.findById.mockImplementation(async (_env, _owner, id) =>
      id === row.id ? concurrent : null,
    );

    const response = await putFileBlob(env, row, putRequest(row, "overwrite"));

    expect(response.status).toBe(409);
    expect(((await response.json()) as { current: { version: number } }).current.version).toBe(4);
    expect(textAt(r2, r2FileKey(row.id))).toBe(original);
    expect(r2.keysWithPrefix(committedBlobPrefix(row.id))).toEqual([]);
    expect(filesRepoMock.updateMetaIfUnchanged).not.toHaveBeenCalled();
  });

  it("rejects a stale replacement when a concurrent shrink invalidated the reserved growth", async () => {
    const row = notesRow();
    const original = notesBody("keep me");
    await r2.put(r2FileKey(row.id), original);
    // Same version, smaller size_bytes (e.g. a rename mirror or shrink that
    // freed capacity another write reserved before this save commits).
    state.size_bytes = 4;
    filesRepoMock.findById.mockImplementation(async (_env, _owner, id) =>
      id === row.id ? { ...state } : null,
    );

    const response = await putFileBlob(env, row, putRequest(row, "x".repeat(500)));

    expect(response.status).toBe(413);
    expect(textAt(r2, r2FileKey(row.id))).toBe(original);
    expect(r2.keysWithPrefix(committedBlobPrefix(row.id))).toEqual([]);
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
    expect(r2.keysWithPrefix(committedBlobPrefix(row.id))).toEqual([state.committed_key]);
    const committed = textAt(r2, state.committed_key as string);
    if (!committed) throw new Error("committed blob missing");
    expect((JSON.parse(committed) as { source: string }).source).toBe(
      winner === responses[0] ? "first" : "second",
    );
  });

  it("keeps committed storage bounded across repeated saves", async () => {
    let row = notesRow();
    await r2.put(r2FileKey(row.id), notesBody("seed"));

    for (let i = 0; i < 6; i++) {
      const body = notesBody(`save-${i}`);
      const response = await putFileBlob(env, row, putRequest(row, `save-${i}`));
      expect(response.status).toBe(200);
      expect(JSON.parse(await response.text())).toMatchObject({ version: row.version + 1 });
      expect(r2.keysWithPrefix(committedBlobPrefix(row.id))).toHaveLength(1);
      expect(
        await (await readCommittedBlob({ R2: r2 as unknown as R2Bucket }, state))?.text(),
      ).toBe(body);
      row = { ...state };
    }
    expect(textAt(r2, r2FileKey(row.id))).toBe(notesBody("save-5"));
    expect(state.version).toBe(notesRow().version + 6);
  });

  it("lets a later save succeed alongside a stale stage orphan when cleanup fails", async () => {
    const row = notesRow();
    await r2.put(r2FileKey(row.id), notesBody("seed"));
    filesRepoMock.updateMetaIfUnchanged.mockImplementationOnce(async () => {
      throw new Error("d1 commit failed");
    });
    r2.failDelete = (key) => key.startsWith(committedBlobPrefix(row.id));

    await expect(putFileBlob(env, row, putRequest(row, "first"))).rejects.toThrow(
      "d1 commit failed",
    );
    expect(r2.keysWithPrefix(committedBlobPrefix(row.id))).toHaveLength(1);
    const orphan = r2.keysWithPrefix(committedBlobPrefix(row.id))[0];
    r2.failDelete = null;

    const nextRow = { ...notesRow() };
    const response = await putFileBlob(env, nextRow, putRequest(nextRow, "second"));

    expect(response.status).toBe(200);
    // Live saves never sweep the prefix: the orphan stays for purge while the
    // authoritative committed key is the only one readers use.
    expect(r2.keysWithPrefix(committedBlobPrefix(row.id)).sort()).toEqual(
      [orphan, state.committed_key as string].sort(),
    );
    expect(textAt(r2, r2FileKey(row.id))).toBe(notesBody("second"));
    expect(await (await readCommittedBlob({ R2: r2 as unknown as R2Bucket }, state))?.text()).toBe(
      notesBody("second"),
    );
    await deleteCommittedBlobs(env, row.id);
    expect(r2.keysWithPrefix(committedBlobPrefix(row.id))).toEqual([]);
  });

  it("serves authoritative bytes when the canonical mirror fails", async () => {
    const row = notesRow();
    const seed = notesBody("seed");
    await r2.put(r2FileKey(row.id), seed);
    r2.failPut = (key) => key === r2FileKey(row.id);

    const response = await putFileBlob(env, row, putRequest(row, "authoritative"));

    expect(response.status).toBe(200);
    expect(textAt(r2, r2FileKey(row.id))).toBe(seed);
    expect(textAt(r2, state.committed_key as string)).toBe(notesBody("authoritative"));
    const read = await streamFileResponse({ R2: r2 as unknown as R2Bucket }, state);
    expect(await read.text()).toBe(notesBody("authoritative"));
    const obj = await readCommittedBlob({ R2: r2 as unknown as R2Bucket }, state);
    expect(await obj?.text()).toBe(notesBody("authoritative"));
    r2.failPut = null;
    expect(r2.keysWithPrefix(committedBlobPrefix(row.id))).toEqual([state.committed_key]);
  });

  it("deletes orphan staging keys and recovery snapshots during cleanup", async () => {
    const row = notesRow();
    await r2.put(committedBlobKeyFor(row.id, "orphan-1"), notesBody("orphan"));
    await r2.put(committedBlobKeyFor(row.id, "orphan-2"), notesBody("orphan"));
    await r2.put(`${thumbRecoveryPrefix(row.id)}write-1/svg`, "<svg/>");

    await deleteCommittedBlobs({ R2: r2 as unknown as R2Bucket }, row.id);
    await deleteKeysWithPrefix({ R2: r2 as unknown as R2Bucket }, thumbRecoveryPrefix(row.id));

    expect(r2.keysWithPrefix(committedBlobPrefix(row.id))).toEqual([]);
    expect(r2.keysWithPrefix(thumbRecoveryPrefix(row.id))).toEqual([]);
  });

  it("rejects a stale save when only committed_key changed at the same version and size", async () => {
    const row = notesRow();
    const seed = notesBody("seed");
    await r2.put(r2FileKey(row.id), seed);
    const concurrent = stagedCommittedBlobKey(row.id, "claim-1");
    await r2.put(concurrent, notesBody("concurrent"));
    // Same version and size_bytes as `row`, but a newer committed object was
    // swapped in after `row` was read.
    state.committed_key = concurrent;
    filesRepoMock.findById.mockImplementation(async (_env, _owner, id) =>
      id === row.id ? { ...row } : null,
    );

    const response = await putFileBlob(env, row, putRequest(row, "stale overwrite"));

    expect(response.status).toBe(409);
    expect(textAt(r2, r2FileKey(row.id))).toBe(seed);
    expect(r2.keysWithPrefix(committedBlobPrefix(row.id))).toEqual([concurrent]);
    expect(textAt(r2, concurrent)).toBe(notesBody("concurrent"));
  });

  it("keeps B's committed and canonical blobs when A's cleanup is delayed until after B commits", async () => {
    const row = notesRow();
    await r2.put(r2FileKey(row.id), notesBody("seed"));
    let releaseA!: () => void;
    const aMayContinue = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let aCommitted!: () => void;
    const aIsCommitted = new Promise<void>((resolve) => {
      aCommitted = resolve;
    });
    filesRepoMock.updateMetaIfUnchanged.mockImplementationOnce(
      async (_env, _owner, _id, expected, patch) => {
        if (
          state.version !== expected.version ||
          state.size_bytes !== expected.size_bytes ||
          state.committed_key !== expected.committed_key
        ) {
          return false;
        }
        Object.assign(state, patch);
        aCommitted();
        await aMayContinue;
        return true;
      },
    );

    // A commits D1, then pauses before mirroring/cleanup. B stages and
    // commits while A is still in flight.
    const saveA = putFileBlob(env, row, putRequest(row, "A"));
    await aIsCommitted;
    const rowB = { ...state };
    const responseB = await putFileBlob(env, rowB, putRequest(rowB, "B"));
    const keyB = state.committed_key;
    releaseA();
    const responseA = await saveA;

    expect(responseA.status).toBe(200);
    expect(responseB.status).toBe(200);
    expect(state.committed_key).toBe(keyB);
    expect(r2.keysWithPrefix(committedBlobPrefix(row.id))).toEqual([keyB]);
    expect(textAt(r2, keyB as string)).toBe(notesBody("B"));
    expect(textAt(r2, r2FileKey(row.id))).toBe(notesBody("B"));
    expect(await (await readCommittedBlob(env, state))?.text()).toBe(notesBody("B"));
  });

  it("leaves stale stage orphans to purge rather than sweeping in-flight blobs", async () => {
    const row = notesRow();
    const stale = committedBlobKeyFor(row.id, "orphan-1");
    await r2.put(r2FileKey(row.id), notesBody("seed"));
    await r2.put(stale, notesBody("orphan"));

    const response = await putFileBlob(env, row, putRequest(row, "saved"));

    expect(response.status).toBe(200);
    expect(r2.keysWithPrefix(committedBlobPrefix(row.id)).sort()).toEqual(
      [stale, state.committed_key as string].sort(),
    );
    // Purge is the only prefix sweep; it removes the stale orphan safely.
    await deleteCommittedBlobs(env, row.id);
    expect(r2.keysWithPrefix(committedBlobPrefix(row.id))).toEqual([]);
  });
});

describe("mirrorRenameIntoExcalidrawBlob", () => {
  let r2: FakeR2;
  let env: Env;
  let state: FileRow;

  beforeEach(() => {
    r2 = new FakeR2();
    env = { R2: r2 as unknown as R2Bucket } as unknown as Env;
    state = excalidrawRow();
    filesRepoMock.findById.mockReset();
    filesRepoMock.updateMetaIfUnchanged.mockReset();
    filesRepoMock.findById.mockImplementation(async (_env, _owner, id) =>
      id === state.id ? { ...state } : null,
    );
    filesRepoMock.updateMetaIfUnchanged.mockImplementation(
      async (_env, _owner, _id, expected, patch) => {
        if (
          state.version !== expected.version ||
          state.size_bytes !== expected.size_bytes ||
          state.committed_key !== expected.committed_key
        ) {
          return false;
        }
        Object.assign(state, patch);
        return true;
      },
    );
  });

  it("commits the renamed blob with CAS and reads authoritative bytes when the mirror fails", async () => {
    const seed = excalidrawBody("Old name");
    const committed = stagedCommittedBlobKey(state.id, "claim-1");
    await r2.put(r2FileKey(state.id), seed);
    await r2.put(committed, seed);
    state.committed_key = committed;
    r2.failPut = (key) => key === r2FileKey(state.id);

    const result = await mirrorRenameIntoExcalidrawBlob(env, state, "New name");

    expect(result.sizeBytes).toBe(new TextEncoder().encode(excalidrawBody("New name")).byteLength);
    expect(result.version).toBe(state.version);
    expect(state.committed_key).not.toBe(committed);
    expect(await (await readCommittedBlob({ R2: r2 as unknown as R2Bucket }, state))?.text()).toBe(
      excalidrawBody("New name"),
    );
    expect(textAt(r2, r2FileKey(state.id))).toBe(seed);
    expect(r2.keysWithPrefix(committedBlobPrefix(state.id))).toEqual([state.committed_key]);
  });

  it("does not clobber a committed blob after a concurrent autosave", async () => {
    const seed = excalidrawBody("Old name");
    const committed = stagedCommittedBlobKey(state.id, "claim-1");
    await r2.put(r2FileKey(state.id), seed);
    await r2.put(committed, seed);
    state.committed_key = committed;
    filesRepoMock.updateMetaIfUnchanged.mockImplementation(async () => false);

    await expect(mirrorRenameIntoExcalidrawBlob(env, state, "New name")).rejects.toBeInstanceOf(
      FileBlobConflictError,
    );
    expect(r2.keysWithPrefix(committedBlobPrefix(state.id))).toEqual([committed]);
  });

  it("rejects a rename when only committed_key changed at the same version and size", async () => {
    const seed = excalidrawBody("Old name");
    const committed = stagedCommittedBlobKey(state.id, "claim-1");
    await r2.put(r2FileKey(state.id), seed);
    await r2.put(committed, seed);
    state.committed_key = committed;

    // The route measured `state` before the concurrent committed swap, so its
    // expected committed_key is null even though version and size still match.
    filesRepoMock.findById.mockImplementation(async () => ({ ...state, committed_key: null }));
    await expect(mirrorRenameIntoExcalidrawBlob(env, state, "New name")).rejects.toBeInstanceOf(
      FileBlobConflictError,
    );
    expect(state.committed_key).toBe(committed);
    expect(r2.keysWithPrefix(committedBlobPrefix(state.id))).toEqual([committed]);
  });

  it("keeps a concurrent autosave's blob when the rename cleanup is delayed", async () => {
    const seed = excalidrawBody("Old name");
    await r2.put(r2FileKey(state.id), seed);
    let releaseRename!: () => void;
    const renameMayContinue = new Promise<void>((resolve) => {
      releaseRename = resolve;
    });
    let renameCommitted!: () => void;
    const renameIsCommitted = new Promise<void>((resolve) => {
      renameCommitted = resolve;
    });
    filesRepoMock.updateMetaIfUnchanged.mockImplementationOnce(
      async (_env, _owner, _id, expected, patch) => {
        if (
          state.version !== expected.version ||
          state.size_bytes !== expected.size_bytes ||
          state.committed_key !== expected.committed_key
        ) {
          return false;
        }
        Object.assign(state, patch);
        renameCommitted();
        await renameMayContinue;
        return true;
      },
    );

    // Rename commits D1 then pauses before mirroring/cleanup; a full autosave
    // runs and commits in between.
    const rename = mirrorRenameIntoExcalidrawBlob(env, state, "New name");
    await renameIsCommitted;
    const autosaveRow = { ...state };
    const autosaveBody = excalidrawBody("Autosaved name");
    const autosave = await putFileBlob(
      env,
      autosaveRow,
      new Request(`https://notable.test/api/files/${autosaveRow.id}`, {
        method: "PUT",
        body: autosaveBody,
      }),
    );
    const keyAutosave = state.committed_key;
    releaseRename();
    await rename;

    expect(autosave.status).toBe(200);
    expect(state.committed_key).toBe(keyAutosave);
    expect(r2.keysWithPrefix(committedBlobPrefix(state.id))).toEqual([keyAutosave]);
    expect(textAt(r2, keyAutosave as string)).toBe(autosaveBody);
    expect(textAt(r2, r2FileKey(state.id))).toBe(autosaveBody);
    expect(await (await readCommittedBlob(env, state))?.text()).toBe(autosaveBody);
  });
});

function committedBlobKeyFor(id: string, nonce: string): string {
  return stagedCommittedBlobKey(id, nonce);
}
