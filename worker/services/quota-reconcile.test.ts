import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../types";
import { measureUsage, reconcileHostedStorage, withQuota, workspaceUsage } from "./quota";

let db: DatabaseSync;
let env: Env;
let objects: Map<string, number>;
let reads: string[];
let onRead: ((key: string) => void) | null;

function d1(): D1Database {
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

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  const dir = path.join(process.cwd(), "drizzle");
  for (const file of readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    db.exec(readFileSync(path.join(dir, file), "utf8"));
  }
  for (const user of ["a", "b", "c"]) {
    db.prepare(
      "INSERT INTO users (id, email, password_hash, first_name, last_name, created_at, updated_at) VALUES (?, ?, 'x', 'Test', 'User', 1, 1)",
    ).run(user, `${user}@example.test`);
    db.prepare(
      "INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)",
    ).run(user, `clerk-${user}`, `github-${user}`, user);
  }
  objects = new Map();
  reads = [];
  onRead = null;
  const r2 = {
    async head(key: string) {
      const size = objects.get(key);
      onRead?.(key);
      return size === undefined ? null : { key, size };
    },
    async list({ prefix }: { prefix: string }) {
      reads.push(prefix);
      const listed = [...objects]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, size]) => ({ key, size }));
      onRead?.(prefix);
      return { objects: listed, truncated: false };
    },
  };
  env = {
    DB: d1(),
    R2: r2,
    DEPLOYMENT_MODE: "hosted",
    HOSTED_DOMAIN: "http://localhost:5113",
    REGISTRATION_ENABLED: "false",
  } as unknown as Env;
});

afterEach(() => db.close());

function file(
  id: string,
  owner: string,
  counters: [number | null, number | null] | null,
  kind = "notes",
): void {
  db.prepare(
    "INSERT INTO files (id, owner, name, kind, size_bytes, created_at, updated_at) VALUES (?, ?, 'File', ?, 0, 1, 1)",
  ).run(id, owner, kind);
  if (counters) {
    db.prepare(
      "INSERT INTO file_storage_bytes (file_id, thumb_bytes, attachment_bytes) VALUES (?, ?, ?)",
    ).run(id, counters[0], counters[1]);
  }
}

async function usage(owner: string): Promise<number> {
  return (await measureUsage(env, owner)).storageBytes;
}

function hold(owner: string): void {
  db.prepare(
    "INSERT INTO hosted_quota_holds (id, user_id, bytes, created_at, expires_at) VALUES (?, ?, 0, ?, ?)",
  ).run(`hold-${owner}`, owner, Date.now(), Date.now() + 120_000);
  db.prepare(
    "INSERT INTO hosted_quota_usage (user_id, revision) VALUES (?, 1) ON CONFLICT(user_id) DO UPDATE SET revision = revision + 1",
  ).run(owner);
}

describe("hosted storage reconciliation", () => {
  it("limits each run across accounts and wraps around to earlier files", async () => {
    for (let i = 0; i < 120; i++) {
      file(`a-${String(i).padStart(3, "0")}`, "a", [0, 0]);
      file(`b-${String(i).padStart(3, "0")}`, "b", i % 2 === 0 ? null : [0, 0]);
    }
    file("c-0", "c", [0, 0]);
    objects.set("note-attachments/a-000/image", 3);
    objects.set("note-attachments/b-119/image", 5);
    objects.set("thumbs/c-0.svg", 7);

    await reconcileHostedStorage(env);
    expect(reads).toHaveLength(200);
    expect(await usage("a")).toBe(3);
    expect(await usage("b")).toBe(0);
    expect(await usage("c")).toBe(0);

    objects.set("note-attachments/a-000/image", 11);
    reads = [];
    await reconcileHostedStorage(env);
    expect(reads).toHaveLength(200);
    expect(await usage("b")).toBe(5);
    expect(await usage("c")).toBe(7);
    expect(await usage("a")).toBe(11);
  });

  it.each(["known", "unknown"])(
    "preserves %s counters when a write starts during reconciliation",
    async (state) => {
      file("a-0", "a", state === "known" ? [0, 0] : null);
      objects.set("note-attachments/a-0/image", 5);
      onRead = (key) => {
        if (key !== "note-attachments/a-0/") return;
        onRead = null;
        hold("a");
        if (state === "known") {
          db.prepare(
            "UPDATE file_storage_bytes SET attachment_bytes = 9 WHERE file_id = 'a-0'",
          ).run();
          objects.set("note-attachments/a-0/image", 9);
        }
      };

      await reconcileHostedStorage(env);
      expect(await usage("a")).toBe(state === "known" ? 9 : 0);

      await reconcileHostedStorage(env);
      expect(await usage("a")).toBe(state === "known" ? 9 : 0);

      db.prepare("DELETE FROM hosted_quota_holds").run();
      await reconcileHostedStorage(env);
      expect(await usage("a")).toBe(state === "known" ? 9 : 5);
    },
  );

  it.each(["known", "unknown"])(
    "discards %s measurements when a write completes during reconciliation",
    async (state) => {
      file("a-0", "a", state === "known" ? [0, 0] : null);
      objects.set("note-attachments/a-0/image", 5);
      onRead = (key) => {
        if (key !== "note-attachments/a-0/") return;
        onRead = null;
        hold("a");
        db.prepare("DELETE FROM hosted_quota_holds").run();
        db.prepare(
          "UPDATE hosted_quota_usage SET revision = revision + 1 WHERE user_id = 'a'",
        ).run();
        objects.set("note-attachments/a-0/image", 8);
      };

      await reconcileHostedStorage(env);
      expect(await usage("a")).toBe(0);
      await reconcileHostedStorage(env);
      expect(await usage("a")).toBe(8);
    },
  );

  it("repairs both counters of a partially unknown note", async () => {
    file("a-0", "a", [null, 0]);
    objects.set("thumbs/a-0.svg", 4);
    objects.set("note-attachments/a-0/image", 6);
    await reconcileHostedStorage(env);
    expect(await usage("a")).toBe(10);
    expect(reads).toEqual(["note-attachments/a-0/"]);
  });

  it("repairs a non-note thumbnail when attachment usage is unset", async () => {
    file("a-0", "a", [1, null], "excalidraw");
    objects.set("thumbs/a-0.svg", 4);
    await reconcileHostedStorage(env);
    expect(await usage("a")).toBe(4);
  });

  it("keeps a full scheduled batch within the free Worker request limit", async () => {
    for (let i = 0; i < 200; i++) {
      file(`a-${String(i).padStart(3, "0")}`, "a", i % 3 === 0 ? null : [0, 0]);
      if (i % 3 !== 1) objects.set(`thumbs/a-${String(i).padStart(3, "0")}.svg`, 2);
    }
    let calls = 0;
    const basePrepare = env.DB.prepare.bind(env.DB);
    const baseBatch = env.DB.batch.bind(env.DB);
    const wrapped = new WeakMap<object, D1PreparedStatement>();
    const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
      const proxy = {
        bind(...args: unknown[]) {
          statement.bind(...args);
          return proxy;
        },
        first() {
          calls++;
          return statement.first();
        },
        all() {
          calls++;
          return statement.all();
        },
        run() {
          calls++;
          return statement.run();
        },
      } as unknown as D1PreparedStatement;
      wrapped.set(proxy, statement);
      return proxy;
    };
    const countedEnv = {
      ...env,
      DB: {
        prepare: (query: string) => wrap(basePrepare(query)),
        batch: (statements: D1PreparedStatement[]) => {
          calls++;
          return baseBatch(statements.map((statement) => wrapped.get(statement) ?? statement));
        },
      },
      R2: {
        head: (key: string) => {
          calls++;
          return env.R2.head(key);
        },
        list: (options: R2ListOptions) => {
          calls++;
          return env.R2.list(options);
        },
      },
    } as unknown as Env;

    await reconcileHostedStorage(countedEnv);
    expect(await usage("a")).toBe(133 * 2);
    expect(calls).toBeLessThan(800);
  });

  it("leaves self-hosted counters unchanged", async () => {
    file("a-0", "a", [0, 0]);
    objects.set("thumbs/a-0.svg", 4);
    await reconcileHostedStorage({ ...env, DEPLOYMENT_MODE: undefined });
    expect(await usage("a")).toBe(0);
  });

  it("reports workspace usage without scanning unknown R2 counters", async () => {
    file("a-legacy", "a", null);
    objects.set("note-attachments/a-legacy/image", 11);

    const result = await workspaceUsage(env, "a");

    expect(result?.storageBytes).toBe(0);
    expect(reads).toEqual([]);
  });

  it("checks only the affected file before reserving a write", async () => {
    file("a-0", "a", [0, 0]);
    file("a-1", "a", [0, 0]);
    file("a-legacy", "a", null);
    objects.set("note-attachments/a-0/image", 3);
    objects.set("note-attachments/a-1/image", 5);
    objects.set("note-attachments/a-legacy/image", 7);

    await withQuota(env, "a", { bytes: 1 }, async () => {}, ["a-1"]);
    expect(reads).toEqual(["note-attachments/a-1/"]);
    expect(await usage("a")).toBe(5);

    reads = [];
    await withQuota(env, "a", { folders: 1 }, async () => {});
    expect(reads).toEqual([]);
  });
});
