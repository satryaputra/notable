// Minimal in-memory D1 shim over node:sqlite for deterministic unit tests
// of hosted access SQL. No Wrangler, HTTP, or network bindings.

import { DatabaseSync } from "node:sqlite";

export const HOSTED_TEST_DDL = `
CREATE TABLE folders (
  id TEXT PRIMARY KEY NOT NULL, owner TEXT NOT NULL, parent_id TEXT,
  name TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  deleted_at INTEGER, trashed_via TEXT, starred_at INTEGER,
  icon TEXT, color TEXT, description TEXT, status TEXT, pinned_at INTEGER
);
CREATE TABLE files (
  id TEXT PRIMARY KEY NOT NULL, owner TEXT NOT NULL, folder_id TEXT,
  name TEXT NOT NULL, kind TEXT NOT NULL, version INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL, mime TEXT, has_thumb INTEGER NOT NULL DEFAULT 0,
  thumb_updated_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  deleted_at INTEGER, trashed_via TEXT, starred_at INTEGER, committed_key TEXT
);
CREATE TABLE hosted_publications (
  id TEXT PRIMARY KEY NOT NULL, owner TEXT NOT NULL,
  target_type TEXT NOT NULL, target_id TEXT NOT NULL,
  slug TEXT NOT NULL, allow_download INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL DEFAULT 'direct',
  public_pin INTEGER, public_position INTEGER,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX hosted_publications_owner_slug ON hosted_publications (owner, slug);
CREATE UNIQUE INDEX hosted_publications_owner_target ON hosted_publications (owner, target_type, target_id);
CREATE TABLE hosted_retired_slugs (
  owner TEXT NOT NULL, slug TEXT NOT NULL,
  target_type TEXT NOT NULL, target_id TEXT NOT NULL, retired_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX hosted_retired_slugs_owner_slug ON hosted_retired_slugs (owner, slug);
CREATE TABLE shares (
  token TEXT PRIMARY KEY NOT NULL, owner TEXT NOT NULL,
  target_type TEXT NOT NULL, target_id TEXT NOT NULL,
  permission TEXT NOT NULL, allow_download INTEGER NOT NULL DEFAULT 1,
  label TEXT, created_at INTEGER NOT NULL, expires_at INTEGER,
  revoked_at INTEGER, last_accessed_at INTEGER
);
CREATE TABLE hosted_rate_limits (key TEXT PRIMARY KEY NOT NULL, window_start INTEGER NOT NULL, count INTEGER NOT NULL);
`;

export interface MemoryD1 {
  db: DatabaseSync;
  binding: D1Database;
  exec: (command: string) => void;
  close: () => void;
}

const isWrite = (query: string) =>
  /^\s*(?:WITH\b[\s\S]*?\)\s*)?(?:INSERT|UPDATE|DELETE|REPLACE)\b/i.test(query);

export function createMemoryD1(ddl = HOSTED_TEST_DDL): MemoryD1 {
  const db = new DatabaseSync(":memory:");
  for (const statement of ddl.split(";")) {
    if (statement.trim()) db.exec(statement);
  }
  const exec = (command: string) => db.exec(command);
  const close = () => db.close();

  const makeStatement = (query: string, params: unknown[]): D1PreparedStatement => {
    const run = async () => {
      const info = db.prepare(query).run(...(params as never[]));
      return { success: true, meta: { changes: Number(info.changes) } };
    };
    const all = async () => {
      if (isWrite(query)) {
        return {
          results: [],
          success: true,
          meta: { changes: Number(db.prepare(query).run(...(params as never[])).changes) },
        };
      }
      return {
        results: db.prepare(query).all(...(params as never[])),
        success: true,
        meta: { changes: 0 },
      };
    };
    const first = async (colName?: string) => {
      const row = db.prepare(query).get(...(params as never[])) as
        | Record<string, unknown>
        | undefined;
      if (!row) return null;
      return colName === undefined ? row : (row[colName] ?? null);
    };
    const raw = async () =>
      (db.prepare(query).all(...(params as never[])) as unknown[]).map((row) =>
        Object.values(row as Record<string, unknown>),
      );
    return {
      bind: (...next: unknown[]) => makeStatement(query, next),
      run,
      all,
      first,
      raw,
    } as unknown as D1PreparedStatement;
  };

  const binding = {
    prepare: (query: string) => makeStatement(query, []),
    batch: async (statements: D1PreparedStatement[]) => {
      db.exec("BEGIN");
      try {
        const results = [];
        for (const statement of statements) {
          results.push(await statement.all());
        }
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    exec: async (query: string) => {
      db.exec(query);
      return { count: 1, duration: 0 };
    },
    dump: async () => new Uint8Array(),
    withSession: () => binding,
  } as unknown as D1Database;

  return { db, binding, exec, close };
}
