import { describe, expect, it } from "vitest";
import type { Env } from "../types";
import { deleteFileObjects } from "./delete-cascade";
import { MAX_UPLOAD_BYTES } from "./file-blob";
import {
  copyNoteAttachments,
  createNoteAttachment,
  deleteAllNoteAttachments,
  listNoteAttachments,
  r2NoteAttachmentKey,
  r2NoteAttachmentPrefix,
  rewriteMarkdownAttachmentUrls,
  rewriteNoteBlobAttachmentUrls,
  streamNoteAttachmentResponse,
  uploadNoteAttachmentResponse,
} from "./note-attachments";

interface StoredObject {
  bytes: Uint8Array;
  httpMetadata?: R2HTTPMetadata;
  customMetadata?: Record<string, string>;
  uploaded: Date;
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
    const reader = value.getReader();
    const chunks: Uint8Array[] = [];
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      if (chunk) chunks.push(chunk);
    }
    const total = chunks.reduce((n, c) => n + c.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  }
  if (typeof Blob !== "undefined" && value instanceof Blob) {
    return new Uint8Array(await value.arrayBuffer());
  }
  throw new Error("unsupported fake R2 value");
}

function parseRange(
  range: R2Range | Headers | undefined,
): { offset: number; length: number } | null {
  if (!range) return null;
  if (typeof range === "object" && "get" in range) {
    const header = (range as Headers).get("range");
    if (!header) return null;
    const m = /^bytes=(\d+)-(\d*)$/.exec(header);
    if (!m) return null;
    const offset = Number(m[1]);
    const end = m[2] ? Number(m[2]) : Number.POSITIVE_INFINITY;
    return { offset, length: Math.max(0, end - offset + 1) };
  }
  if ("suffix" in range) return null;
  return { offset: range.offset ?? 0, length: range.length ?? Number.POSITIVE_INFINITY };
}

class FakeR2 {
  store = new Map<string, StoredObject>();
  pageSize = 1000;
  private seq = 0;

  async put(
    key: string,
    value: unknown,
    opts: { httpMetadata?: R2HTTPMetadata; customMetadata?: Record<string, string> } = {},
  ): Promise<unknown> {
    this.store.set(key, {
      bytes: await bytesOf(value),
      httpMetadata: opts.httpMetadata,
      customMetadata: opts.customMetadata,
      uploaded: new Date(1_700_000_000_000 + this.seq++),
    });
    return this.objectMeta(key);
  }

  async get(key: string, opts?: { range?: R2Range | Headers }): Promise<unknown> {
    const stored = this.store.get(key);
    if (!stored) return null;
    const range = parseRange(opts?.range);
    const start = range?.offset ?? 0;
    const end = range
      ? Math.min(stored.bytes.byteLength, start + range.length)
      : stored.bytes.byteLength;
    const slice = stored.bytes.slice(start, end);
    const meta = this.objectMeta(key);
    const body = new Response(slice).body;
    return {
      ...meta,
      range: range ? { offset: start, length: slice.byteLength } : undefined,
      get body() {
        return body;
      },
      arrayBuffer: async () => slice.slice(),
      bytes: async () => slice.slice(),
      text: async () => new TextDecoder().decode(slice),
    };
  }

  async delete(keys: string | string[]): Promise<void> {
    for (const key of typeof keys === "string" ? [keys] : keys) this.store.delete(key);
  }

  async list(
    opts: {
      prefix?: string;
      cursor?: string;
      limit?: number;
      include?: ("httpMetadata" | "customMetadata")[];
    } = {},
  ): Promise<unknown> {
    const keys = [...this.store.keys()].filter((k) => k.startsWith(opts.prefix ?? "")).sort();
    const start = opts.cursor ? Number(opts.cursor) : 0;
    const limit = Math.min(opts.limit ?? 1000, this.pageSize);
    const page = keys.slice(start, start + limit);
    const truncated = start + page.length < keys.length;
    const include = new Set(opts.include ?? []);
    return {
      objects: page.map((key) => {
        const obj = this.objectMeta(key);
        return {
          ...obj,
          httpMetadata: include.has("httpMetadata") ? obj.httpMetadata : undefined,
          customMetadata: include.has("customMetadata") ? obj.customMetadata : undefined,
        };
      }),
      truncated,
      cursor: truncated ? String(start + page.length) : undefined,
      delimitedPrefixes: [],
    };
  }

  private objectMeta(key: string): Record<string, unknown> {
    const stored = this.store.get(key);
    if (!stored) throw new Error(`missing ${key}`);
    return {
      key,
      size: stored.bytes.byteLength,
      etag: `etag-${key}`,
      httpEtag: `"etag-${key}"`,
      uploaded: stored.uploaded,
      httpMetadata: stored.httpMetadata,
      customMetadata: stored.customMetadata,
    };
  }
}

function setup() {
  const r2 = new FakeR2();
  const env = { R2: r2 as unknown as R2Bucket } as unknown as Env;
  return { r2, env };
}

describe("note attachments", () => {
  it("stores each upload under the note prefix with encoded metadata and lists across pages", async () => {
    const { env, r2 } = setup();
    r2.pageSize = 1;
    const unicodeName = "Pasted image 🖼️.png";
    const first = await createNoteAttachment(env, "note1", {
      name: unicodeName,
      mime: "IMAGE/PNG; charset=binary",
      size: 5,
      body: new TextEncoder().encode("hello"),
    });
    expect(first.mime).toBe("image/png");
    expect(first.sizeBytes).toBe(5);
    expect(r2.store.has(r2NoteAttachmentKey("note1", first.id))).toBe(true);

    const stored = r2.store.get(r2NoteAttachmentKey("note1", first.id));
    expect(stored?.httpMetadata?.contentType).toBe("image/png");
    expect(stored?.customMetadata?.name).toBe(encodeURIComponent(unicodeName));
    expect(new TextDecoder().decode(stored?.bytes)).toBe("hello");

    const second = await createNoteAttachment(env, "note1", {
      name: "second.svg",
      mime: "image/svg+xml",
      size: 3,
      body: new TextEncoder().encode("svg"),
    });
    const listed = await listNoteAttachments(env, "note1");
    expect(listed).toHaveLength(2);
    expect(listed).toEqual(expect.arrayContaining([first, second]));
    expect(await listNoteAttachments(env, "other-note")).toEqual([]);
  });

  it("keeps concurrent uploads without a shared manifest race", async () => {
    const { env } = setup();
    const created = await Promise.all(
      ["one.png", "two.png", "three.png"].map((name, i) =>
        createNoteAttachment(env, "note1", {
          name,
          mime: "image/png",
          size: i + 1,
          body: new Uint8Array(i + 1).fill(i + 1),
        }),
      ),
    );
    const listed = await listNoteAttachments(env, "note1");
    expect(listed).toHaveLength(3);
    expect(new Set(listed.map((a) => a.id))).toEqual(new Set(created.map((a) => a.id)));
    expect(new Set(listed.map((a) => a.name))).toEqual(
      new Set(["one.png", "two.png", "three.png"]),
    );
  });

  it("validates upload responses like the existing raw upload endpoint", async () => {
    const { env } = setup();
    const url = "http://local/api/files/n/attachments";
    const missingName = await uploadNoteAttachmentResponse(
      env,
      "n",
      new Request(url, { method: "POST", body: "x" }),
    );
    expect(missingName.status).toBe(400);

    const missingLength = await uploadNoteAttachmentResponse(
      env,
      "n",
      new Request(`${url}?name=a.png`, { method: "POST" }),
    );
    expect(missingLength.status).toBe(411);

    const empty = await uploadNoteAttachmentResponse(
      env,
      "n",
      new Request(`${url}?name=a.png`, {
        method: "POST",
        headers: { "content-length": "0" },
      }),
    );
    expect(empty.status).toBe(400);

    const tooBig = await uploadNoteAttachmentResponse(
      env,
      "n",
      new Request(`${url}?name=a.png`, {
        method: "POST",
        headers: { "content-length": String(MAX_UPLOAD_BYTES + 1) },
      }),
    );
    expect(tooBig.status).toBe(413);

    const notImage = await uploadNoteAttachmentResponse(
      env,
      "n",
      new Request(`${url}?name=a.txt`, {
        method: "POST",
        headers: { "content-length": "1", "content-type": "text/plain" },
        body: "x",
      }),
    );
    expect(notImage.status).toBe(415);

    const bytes = new TextEncoder().encode("<svg/>");
    const ok = await uploadNoteAttachmentResponse(
      env,
      "n",
      new Request(`${url}?name=diagram.svg`, {
        method: "POST",
        headers: {
          "content-length": String(bytes.byteLength),
          "content-type": "image/svg+xml; charset=utf-8",
        },
        body: bytes,
      }),
    );
    expect(ok.status).toBe(200);
    const meta = (await ok.json()) as { id: string; name: string; mime: string; sizeBytes: number };
    expect(meta).toMatchObject({
      name: "diagram.svg",
      mime: "image/svg+xml",
      sizeBytes: bytes.byteLength,
    });
    expect(meta.id).toMatch(/^[0-9a-z]+$/);
  });

  it("streams attachments inline with raw-file CSP and range headers", async () => {
    const { env } = setup();
    const meta = await createNoteAttachment(env, "note1", {
      name: "diagram.svg",
      mime: "image/svg+xml",
      size: 6,
      body: new TextEncoder().encode("<svg/>"),
    });
    const resp = await streamNoteAttachmentResponse(env, "note1", meta.id);
    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-type")).toBe("image/svg+xml");
    expect(resp.headers.get("content-security-policy")).toBe("sandbox");
    expect(resp.headers.get("x-content-type-options")).toBe("nosniff");
    expect(resp.headers.get("content-disposition")).toContain("inline");
    expect(resp.headers.get("x-file-id")).toBe(meta.id);
    expect(await resp.text()).toBe("<svg/>");

    const ranged = await streamNoteAttachmentResponse(env, "note1", meta.id, {
      request: new Request("http://local/a", { headers: { range: "bytes=0-3" } }),
    });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("content-range")).toBe("bytes 0-3/6");
    expect(ranged.headers.get("content-length")).toBe("4");
    expect(await ranged.text()).toBe("<svg");

    const png = await createNoteAttachment(env, "note1", {
      name: "pixel.png",
      mime: "image/png",
      size: 1,
      body: new Uint8Array([1]),
    });
    const pngResp = await streamNoteAttachmentResponse(env, "note1", png.id);
    expect(pngResp.headers.get("content-security-policy")).toBeNull();

    expect((await streamNoteAttachmentResponse(env, "note1", "missing-id")).status).toBe(404);
    expect((await streamNoteAttachmentResponse(env, "note1", "../bad")).status).toBe(404);
  });

  it("copies and deletes per-note prefixes across list pages while preserving metadata", async () => {
    const { env, r2 } = setup();
    r2.pageSize = 1;
    const a = await createNoteAttachment(env, "old", {
      name: "图片 (1).png",
      mime: "image/png",
      size: 4,
      body: new TextEncoder().encode("aaaa"),
    });
    const b = await createNoteAttachment(env, "old", {
      name: "b.svg",
      mime: "image/svg+xml",
      size: 3,
      body: new TextEncoder().encode("bbb"),
    });
    const other = await createNoteAttachment(env, "other", {
      name: "keep.png",
      mime: "image/png",
      size: 2,
      body: new TextEncoder().encode("cc"),
    });

    await copyNoteAttachments(env, "old", "new");
    expect(await listNoteAttachments(env, "new")).toEqual(
      expect.arrayContaining([{ ...a }, { ...b }]),
    );
    const copied = r2.store.get(r2NoteAttachmentKey("new", a.id));
    expect(copied?.httpMetadata?.contentType).toBe("image/png");
    expect(copied?.customMetadata?.name).toBe(encodeURIComponent("图片 (1).png"));
    expect(new TextDecoder().decode(copied?.bytes)).toBe("aaaa");

    await deleteAllNoteAttachments(env, "old");
    expect([...r2.store.keys()].filter((k) => k.startsWith(r2NoteAttachmentPrefix("old")))).toEqual(
      [],
    );
    expect(r2.store.has(r2NoteAttachmentKey("new", a.id))).toBe(true);
    expect(r2.store.has(r2NoteAttachmentKey("other", other.id))).toBe(true);

    await deleteFileObjects(env, [{ id: "new", kind: "notes" }]);
    expect([...r2.store.keys()].filter((k) => k.startsWith(r2NoteAttachmentPrefix("new")))).toEqual(
      [],
    );
    expect(r2.store.has(r2NoteAttachmentKey("other", other.id))).toBe(true);
  });

  it("rewrites only local owner attachment URLs in canonical Markdown blobs", () => {
    const oldId = "oldnote000000000";
    const newId = "newnote000000000";
    const source = [
      `![a](/api/files/${oldId}/attachments/a1)`,
      `![b](https://example.test/api/files/${oldId}/attachments/a2)`,
      `![c](/api/files/other/attachments/a3)`,
      `<img src="/api/files/${oldId}/attachments/a4">`,
    ].join("\n");
    const rewritten = rewriteMarkdownAttachmentUrls(source, oldId, newId);
    expect(rewritten).toContain(`![a](/api/files/${newId}/attachments/a1)`);
    expect(rewritten).toContain(`![b](https://example.test/api/files/${oldId}/attachments/a2)`);
    expect(rewritten).toContain(`![c](/api/files/other/attachments/a3)`);
    expect(rewritten).toContain(`<img src="/api/files/${newId}/attachments/a4">`);

    const blob = JSON.stringify({
      kind: "notes",
      format: "markdown-v1",
      source,
      extra: "kept",
    });
    const next = rewriteNoteBlobAttachmentUrls(blob, oldId, newId);
    expect(next).not.toBeNull();
    expect(JSON.parse(next ?? "{}")).toEqual({
      kind: "notes",
      format: "markdown-v1",
      source: rewritten,
      extra: "kept",
    });

    expect(rewriteNoteBlobAttachmentUrls(blob, "nomatch", newId)).toBeNull();
    const legacy = JSON.stringify({
      kind: "notes",
      blocks: [{ type: "paragraph", content: `/api/files/${oldId}/attachments/a1` }],
    });
    expect(rewriteNoteBlobAttachmentUrls(legacy, oldId, newId)).toBeNull();
    expect(rewriteNoteBlobAttachmentUrls("not json", oldId, newId)).toBeNull();
  });
});
