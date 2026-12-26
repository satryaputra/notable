import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env, FileRow, StaticSiteFileBlob } from "../types";
import {
  applyReplaceAll,
  applyUpserts,
  commitManifest,
  r2StaticSiteAssetKey,
  replaceStaticSiteAssets,
  upsertStaticSiteAssets,
  writeManifest,
  writePendingAssets,
  writeSeedSite,
} from "./static-site";

const filesRepoMock = vi.hoisted(() => ({
  updateMeta: vi.fn(async () => {}),
}));

vi.mock("../db/repos/files", () => filesRepoMock);

interface StoredObject {
  bytes: Uint8Array;
  etag: string;
  httpMetadata?: R2HTTPMetadata;
  customMetadata?: Record<string, string>;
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
  nextEtag = 1;
  failPut: ((key: string) => boolean) | null = null;

  async put(
    key: string,
    value: unknown,
    opts: {
      httpMetadata?: R2HTTPMetadata;
      customMetadata?: Record<string, string>;
      onlyIf?: { etagMatches?: string };
    } = {},
  ): Promise<unknown> {
    if (this.failPut?.(key)) throw new Error(`put failed for ${key}`);
    if (opts.onlyIf?.etagMatches !== undefined) {
      const current = this.store.get(key);
      if (!current || current.etag !== opts.onlyIf.etagMatches) return null;
    }
    const etag = `etag-${this.nextEtag++}`;
    this.store.set(key, {
      bytes: await bytesOf(value),
      etag,
      httpMetadata: opts.httpMetadata,
      customMetadata: opts.customMetadata,
    });
    return { key, etag };
  }

  async head(key: string): Promise<unknown> {
    const stored = this.store.get(key);
    if (!stored) return null;
    return {
      key,
      etag: stored.etag,
      size: stored.bytes.byteLength,
      httpMetadata: stored.httpMetadata,
      customMetadata: stored.customMetadata,
    };
  }

  async get(key: string): Promise<unknown> {
    const stored = this.store.get(key);
    if (!stored) return null;
    const slice = stored.bytes.slice();
    const body = new Response(slice).body;
    return {
      key,
      etag: stored.etag,
      size: slice.byteLength,
      httpMetadata: stored.httpMetadata,
      customMetadata: stored.customMetadata,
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

  async list(opts: { prefix?: string } = {}): Promise<unknown> {
    const keys = [...this.store.keys()].filter((key) => key.startsWith(opts.prefix ?? "")).sort();
    return {
      objects: keys.map((key) => ({ key, size: this.store.get(key)?.bytes.byteLength ?? 0 })),
      truncated: false,
      delimitedPrefixes: [],
    };
  }
}

function siteRow(id = "site1"): FileRow {
  return {
    id,
    owner: "user1",
    folder_id: null,
    name: "Site",
    kind: "static-site",
    version: 1,
    size_bytes: 12,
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

function pending(path: string, text: string) {
  return {
    path,
    bytes: new TextEncoder().encode(text),
    contentType: path.endsWith(".html") ? "text/html; charset=utf-8" : "text/css; charset=utf-8",
  };
}

async function textAt(r2: FakeR2, key: string): Promise<string | null> {
  const stored = r2.store.get(key);
  return stored ? new TextDecoder().decode(stored.bytes) : null;
}

function recoverKeys(r2: FakeR2): string[] {
  return [...r2.store.keys()].filter((key) => key.startsWith("write-recover/"));
}

describe("static-site failed write recovery", () => {
  let r2: FakeR2;
  let env: Env;

  beforeEach(() => {
    r2 = new FakeR2();
    env = { R2: r2 as unknown as R2Bucket } as unknown as Env;
    filesRepoMock.updateMeta.mockReset();
    filesRepoMock.updateMeta.mockResolvedValue(undefined);
  });

  it("keeps the previous ZIP contents when a replacement write fails", async () => {
    const row = siteRow();
    await writeSeedSite(env, row.id, "Site");
    await writePendingAssets(env, row.id, [pending("about.html", "old-about")]);
    const previous = (await env.R2.get(`scenes/${row.id}.json`)) as { text: () => Promise<string> };
    const previousManifest = JSON.parse(await previous.text()) as StaticSiteFileBlob;
    previousManifest.assets.push({
      path: "about.html",
      size: 9,
      contentType: "text/html; charset=utf-8",
      updatedAt: 1,
    });
    await writeManifest(env, row.id, previousManifest);

    const nextPending = [pending("index.html", "new-index"), pending("style.css", "body{}")];
    const next = applyReplaceAll(nextPending, previousManifest.entry);
    r2.failPut = (key) => key === r2StaticSiteAssetKey(row.id, "style.css");
    // A sibling upload can finish after the first failure. It must settle
    // before rollback, otherwise it can overwrite the restored index.
    const put = r2.put.bind(r2);
    let lateWrite: Promise<unknown> | undefined;
    vi.spyOn(r2, "put").mockImplementation((key, value, opts) => {
      if (value !== nextPending[0].bytes) return put(key, value, opts);
      lateWrite = new Promise<void>((resolve) => setTimeout(resolve, 30)).then(() =>
        put(key, value, opts),
      );
      return lateWrite;
    });

    await expect(
      replaceStaticSiteAssets(env, row, previousManifest, nextPending, next),
    ).rejects.toThrow("put failed");
    await lateWrite;

    expect(await textAt(r2, r2StaticSiteAssetKey(row.id, "index.html"))).toContain(
      "empty static site",
    );
    expect(await textAt(r2, r2StaticSiteAssetKey(row.id, "about.html"))).toBe("old-about");
    expect(r2.store.has(r2StaticSiteAssetKey(row.id, "style.css"))).toBe(false);
    expect(JSON.parse((await textAt(r2, `scenes/${row.id}.json`)) ?? "")).toMatchObject({
      entry: "index.html",
      assets: [...previousManifest.assets].sort((a, b) => a.path.localeCompare(b.path)),
    });
    expect(recoverKeys(r2)).toEqual([]);
    expect(filesRepoMock.updateMeta).not.toHaveBeenCalled();
  });

  it("does not overwrite a concurrent newer manifest or asset when an older write rolls back", async () => {
    const row = siteRow();
    await writeSeedSite(env, row.id, "Site");
    const initialManifest = JSON.parse(
      (await textAt(r2, `scenes/${row.id}.json`)) ?? "{}",
    ) as StaticSiteFileBlob;

    const stalePending = [pending("index.html", "stale-write")];
    const staleNext = applyReplaceAll(stalePending, initialManifest.entry);
    const newerPending = [pending("index.html", "newer-committed-write")];
    const newerNext = applyReplaceAll(newerPending, initialManifest.entry);

    filesRepoMock.updateMeta.mockImplementationOnce(async () => {
      // Simulate a newer request committing while this older request's metadata write fails.
      await replaceStaticSiteAssets(env, row, initialManifest, newerPending, newerNext);
      throw new Error("stale metadata write failed");
    });

    await expect(
      replaceStaticSiteAssets(env, row, initialManifest, stalePending, staleNext),
    ).rejects.toThrow("stale metadata write failed");

    expect(await textAt(r2, r2StaticSiteAssetKey(row.id, "index.html"))).toBe(
      "newer-committed-write",
    );
    expect(JSON.parse((await textAt(r2, `scenes/${row.id}.json`)) ?? "{}").assets).toEqual(
      newerNext.assets,
    );
    expect(recoverKeys(r2)).toEqual([]);
  });

  it("restores overwritten assets and the previous manifest when metadata commit fails", async () => {
    const row = siteRow();
    await writeSeedSite(env, row.id, "Site");
    const previousObj = (await env.R2.get(`scenes/${row.id}.json`)) as {
      text: () => Promise<string>;
    };
    const previous = JSON.parse(await previousObj.text()) as StaticSiteFileBlob;
    const nextPending = [pending("index.html", "replacement")];
    const next = applyReplaceAll(nextPending, previous.entry);
    filesRepoMock.updateMeta.mockRejectedValueOnce(new Error("d1 unavailable"));

    await expect(replaceStaticSiteAssets(env, row, previous, nextPending, next)).rejects.toThrow(
      "d1 unavailable",
    );

    expect(await textAt(r2, r2StaticSiteAssetKey(row.id, "index.html"))).toContain(
      "empty static site",
    );
    expect(JSON.parse((await textAt(r2, `scenes/${row.id}.json`)) ?? "{}").assets).toEqual(
      previous.assets,
    );
    expect(recoverKeys(r2)).toEqual([]);
  });

  it("removes stale assets only after a successful replace", async () => {
    const row = siteRow();
    await writeSeedSite(env, row.id, "Site");
    await writePendingAssets(env, row.id, [pending("old.css", "gone")]);
    const previousObj = (await env.R2.get(`scenes/${row.id}.json`)) as {
      text: () => Promise<string>;
    };
    const previous = JSON.parse(await previousObj.text()) as StaticSiteFileBlob;
    previous.assets.push({
      path: "old.css",
      size: 4,
      contentType: "text/css; charset=utf-8",
      updatedAt: 1,
    });
    await writeManifest(env, row.id, previous);

    const nextPending = [pending("index.html", "fresh")];
    const next = applyReplaceAll(nextPending, previous.entry);
    await replaceStaticSiteAssets(env, row, previous, nextPending, next);

    expect(await textAt(r2, r2StaticSiteAssetKey(row.id, "index.html"))).toBe("fresh");
    expect(r2.store.has(r2StaticSiteAssetKey(row.id, "old.css"))).toBe(false);
    expect(recoverKeys(r2)).toEqual([]);
    expect(filesRepoMock.updateMeta).toHaveBeenCalledOnce();
  });

  it("restores an overwritten upsert when the metadata commit fails", async () => {
    const row = siteRow();
    await writeSeedSite(env, row.id, "Site");
    const previousObj = (await env.R2.get(`scenes/${row.id}.json`)) as {
      text: () => Promise<string>;
    };
    const previous = JSON.parse(await previousObj.text()) as StaticSiteFileBlob;
    const nextPending = [pending("index.html", "edited")];
    const next = applyUpserts(previous, nextPending);
    filesRepoMock.updateMeta.mockRejectedValueOnce(new Error("d1 unavailable"));

    await expect(upsertStaticSiteAssets(env, row, nextPending, next)).rejects.toThrow(
      "d1 unavailable",
    );

    expect(await textAt(r2, r2StaticSiteAssetKey(row.id, "index.html"))).toContain(
      "empty static site",
    );
    expect(recoverKeys(r2)).toEqual([]);
  });

  it("restores the previous manifest when commitManifest metadata fails", async () => {
    const row = siteRow();
    const seeded = await writeSeedSite(env, row.id, "Site");
    filesRepoMock.updateMeta.mockRejectedValueOnce(new Error("d1 unavailable"));

    await expect(
      commitManifest(env, row, { ...seeded.manifest, entry: "index.html" }),
    ).rejects.toThrow("d1 unavailable");

    expect(JSON.parse((await textAt(r2, `scenes/${row.id}.json`)) ?? "{}")).toEqual(
      seeded.manifest,
    );
    expect(recoverKeys(r2)).toEqual([]);
  });

  it("copies existing objects through the R2 body stream", async () => {
    const row = siteRow();
    await writeSeedSite(env, row.id, "Site");
    const previousObj = (await env.R2.get(`scenes/${row.id}.json`)) as {
      text: () => Promise<string>;
    };
    const previous = JSON.parse(await previousObj.text()) as StaticSiteFileBlob;
    r2.arrayBufferReads = 0;
    const nextPending = [pending("index.html", "streamed")];
    await replaceStaticSiteAssets(
      env,
      row,
      previous,
      nextPending,
      applyReplaceAll(nextPending, "index.html"),
    );
    expect(r2.arrayBufferReads).toBe(0);
  });
});
