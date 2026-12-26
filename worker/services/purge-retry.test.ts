// Deterministic purge retry regression: hosted purge must not drop D1 rows
// or free usage while any R2 object owned by the purged files remains.
// Uses an in-memory D1 (node:sqlite) and a fake R2 with injectable list and
// delete failures — no HTTP, Worker runtime, or browser.

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { r2FileKey, r2ThumbKey, thumbRecoveryPrefix } from "../lib/responses";
import type { Env } from "../types";
import { r2NoteAttachmentPrefix } from "./note-attachments";
import { measureUsage } from "./quota";
import { r2StaticSitePrefix } from "./static-site";
import { purgeItems } from "./trash";

const OWNER = "owner-1";
const NOTE_ID = "note-1";
const SITE_ID = "site-1";
const UNRELATED_KEY = r2FileKey("unrelated");

interface FakeR2Options {
  prefix: string;
  limit?: number;
  cursor?: string;
}

class FakeR2 {
  store = new Map<string, string>();
  failList: ((prefix: string) => boolean) | null = null;
  failDelete: ((keys: readonly string[]) => boolean) | null = null;
  pageLimit = 1000;

  put(key: string, value: string): void {
    this.store.set(key, value);
  }

  async list({ prefix, limit, cursor }: FakeR2Options) {
    if (this.failList?.(prefix)) throw new Error(`list failed for ${prefix}`);
    const keys = [...this.store.keys()].filter((k) => k.startsWith(prefix)).sort();
    const start = cursor ? Math.max(0, keys.indexOf(cursor) + 1) : 0;
    const page = keys.slice(start, start + Math.min(limit ?? this.pageLimit, this.pageLimit));
    const truncated = start + page.length < keys.length;
    return {
      objects: page.map((key) => ({ key, size: this.store.get(key)?.length ?? 0 })),
      truncated,
      cursor: truncated ? page.at(-1) : undefined,
    };
  }

  async delete(keys: string | string[]): Promise<void> {
    const batch = typeof keys === "string" ? [keys] : keys;
    if (this.failDelete?.(batch)) throw new Error(`delete failed for ${batch.join(",")}`);
    for (const key of batch) this.store.delete(key);
  }

  keys(): string[] {
    return [...this.store.keys()].sort();
  }
}

function d1(db: DatabaseSync): D1Database {
  const prepare = (query: string) => {
    let values: SQLInputValue[] = [];
    const statement = {
      bind(...args: SQLInputValue[]) {
        values = args;
        return statement;
      },
      async first() {
        return db.prepare(query).get(...values) ?? null;
      },
      async all() {
        return { results: db.prepare(query).all(...values) };
      },
      async raw() {
        return db
          .prepare(query)
          .all(...values)
          .map((row) => Object.values(row));
      },
      async run() {
        const result = db.prepare(query).run(...values);
        return { meta: { changes: Number(result.changes) } };
      },
    };
    return statement;
  };
  return {
    prepare,
    async batch(statements: Array<{ run: () => Promise<unknown> }>) {
      db.exec("BEGIN");
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1Database;
}

let db: DatabaseSync;
let r2: FakeR2;
let hostedEnv: Env;
let selfHostedEnv: Env;

const refs = [
  { type: "file" as const, id: NOTE_ID },
  { type: "file" as const, id: SITE_ID },
];

function trashedFile(id: string, kind: string, sizeBytes: number, thumbBytes: number): void {
  db.prepare(
    `INSERT INTO files (id, owner, name, kind, size_bytes, created_at, updated_at, deleted_at, trashed_via)
     VALUES (?, ?, 'Trashed', ?, ?, 1, 1, 1, NULL)`,
  ).run(id, OWNER, kind, sizeBytes);
  db.prepare(
    "INSERT INTO file_storage_bytes (file_id, thumb_bytes, attachment_bytes) VALUES (?, ?, ?)",
  ).run(id, thumbBytes, 4);
}

function clearFailure(): void {
  r2.failList = null;
  r2.failDelete = null;
}

async function assertIntact(): Promise<void> {
  expect(Number(db.prepare("SELECT COUNT(*) AS n FROM files WHERE owner = ?").get(OWNER)?.n)).toBe(
    2,
  );
  expect(Number(db.prepare("SELECT COUNT(*) AS n FROM file_storage_bytes").get()?.n)).toBe(2);
  expect((await measureUsage(hostedEnv, OWNER)).storageBytes).toBe(34);
}

async function assertPurged(): Promise<void> {
  expect(Number(db.prepare("SELECT COUNT(*) AS n FROM files WHERE owner = ?").get(OWNER)?.n)).toBe(
    0,
  );
  expect(Number(db.prepare("SELECT COUNT(*) AS n FROM file_storage_bytes").get()?.n)).toBe(0);
  expect((await measureUsage(hostedEnv, OWNER)).storageBytes).toBe(0);
  expect(r2.keys()).toEqual([UNRELATED_KEY]);
}

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  const dir = path.join(process.cwd(), "drizzle");
  for (const file of readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    db.exec(readFileSync(path.join(dir, file), "utf8"));
  }
  db.prepare(
    "INSERT INTO users (id, email, password_hash, first_name, last_name, created_at, updated_at) VALUES (?, ?, 'x', 'Test', 'User', 1, 1)",
  ).run(OWNER, `${OWNER}@example.test`);
  trashedFile(NOTE_ID, "notes", 10, 3);
  trashedFile(SITE_ID, "static-site", 10, 3);

  r2 = new FakeR2();
  for (const id of [NOTE_ID, SITE_ID]) {
    for (const key of [
      r2FileKey(id),
      r2ThumbKey(id),
      `committed/${id}/v1.json`,
      `committed/${id}/v2.json`,
      `${thumbRecoveryPrefix(id)}svg`,
    ]) {
      r2.put(key, "bytes");
    }
  }
  r2.put(`${r2NoteAttachmentPrefix(NOTE_ID)}img.png`, "bytes");
  r2.put(`${r2StaticSitePrefix(SITE_ID)}index.html`, "bytes");
  r2.put(UNRELATED_KEY, "keep");

  const bindings = { DB: d1(db), R2: r2 as unknown as R2Bucket };
  hostedEnv = {
    ...bindings,
    DEPLOYMENT_MODE: "hosted",
    HOSTED_DOMAIN: "http://localhost:5113",
  } as unknown as Env;
  selfHostedEnv = bindings as unknown as Env;
});

afterEach(() => {
  db.close();
});

describe("hosted purge retry", () => {
  const failures: { name: string; inject: () => void }[] = [
    {
      name: "canonical and thumb batch delete",
      inject: () => {
        r2.failDelete = (keys) =>
          keys.some((k) => k.startsWith("scenes/") || k.startsWith("thumbs/"));
      },
    },
    {
      name: "committed prefix list",
      inject: () => {
        r2.failList = (prefix) => prefix.startsWith("committed/");
      },
    },
    {
      name: "committed prefix delete",
      inject: () => {
        r2.failDelete = (keys) => keys.some((k) => k.startsWith("committed/"));
      },
    },
    {
      name: "thumbnail recovery prefix list",
      inject: () => {
        r2.failList = (prefix) => prefix.startsWith("write-recover/thumbs/");
      },
    },
    {
      name: "thumbnail recovery prefix delete",
      inject: () => {
        r2.failDelete = (keys) => keys.some((k) => k.startsWith("write-recover/thumbs/"));
      },
    },
    {
      name: "note attachment prefix delete",
      inject: () => {
        r2.failDelete = (keys) => keys.some((k) => k.startsWith("note-attachments/"));
      },
    },
    {
      name: "static-site prefix delete",
      inject: () => {
        r2.failDelete = (keys) => keys.some((k) => k.startsWith("static-sites/"));
      },
    },
  ];

  for (const { name, inject } of failures) {
    it(`keeps Trash rows and usage on ${name}, then purges cleanly on retry`, async () => {
      inject();
      await expect(purgeItems(hostedEnv, OWNER, refs)).rejects.toThrow(/failed/);
      await assertIntact();

      clearFailure();
      await expect(purgeItems(hostedEnv, OWNER, refs)).resolves.toBe(2);
      await assertPurged();
    });
  }

  it("retries a failed prefix delete on a later page without re-deleting earlier pages", async () => {
    r2.pageLimit = 1;
    // First committed key is deleted; the second prefix delete fails.
    r2.failDelete = (keys) => keys.some((k) => k === `committed/${NOTE_ID}/v2.json`);

    await expect(purgeItems(hostedEnv, OWNER, refs)).rejects.toThrow(/failed/);
    await assertIntact();

    clearFailure();
    await expect(purgeItems(hostedEnv, OWNER, refs)).resolves.toBe(2);
    await assertPurged();
  });

  it("keeps self-hosted purge and best-effort rollback paths best-effort", async () => {
    r2.failDelete = () => true;

    await expect(purgeItems(selfHostedEnv, OWNER, refs)).resolves.toBe(2);
    expect(r2.store.has(r2FileKey(NOTE_ID))).toBe(true);

    // Re-seed for the hosted best-effort rollback option.
    trashedFile(NOTE_ID, "notes", 10, 3);
    trashedFile(SITE_ID, "static-site", 10, 3);
    await expect(purgeItems(hostedEnv, OWNER, refs, { bestEffortR2: true })).resolves.toBe(2);
    expect(r2.store.has(r2FileKey(NOTE_ID))).toBe(true);
  });
});
