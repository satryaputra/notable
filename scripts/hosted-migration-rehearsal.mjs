#!/usr/bin/env node
// biome-ignore-all lint/suspicious/noConsole: CLI script reports to stdout
// Issue #34 — local-only Owner migration and recovery rehearsal.
//
// One lightweight, self-contained Node job (built-ins only; no node_modules,
// no Wrangler, no network, no production resources, no real credentials).
//   * Real Drizzle SQL migrations in drizzle/*.sql are applied in order to
//     disposable SQLite D1 fixtures via node:sqlite.
//   * Real Worker logic (worker/hosted-identity.ts, worker/deployment.ts,
//     worker/hosted-account.ts, worker/auth.ts and their repositories) is
//     loaded with Node's native TS type stripping plus a module hook that
//     adapts D1 to node:sqlite and shims external packages that are not
//     installed in this rehearsal environment.
//   * Synthetic R2 fixtures reproduce the real key layout and are backed up
//     and restored as an independent resource from D1.
//   * All output is sanitized synthetic evidence: no backup contents,
//     credentials, tokens or real links are published.
//
// Usage:
//   node scripts/hosted-migration-rehearsal.mjs
//   node scripts/hosted-migration-rehearsal.mjs --evidence docs/hosted/evidence
//
// Env guard: refuses to run when Cloudflare remote credentials are present.

import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { DatabaseSync, backup as sqliteBackup } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(import.meta.dirname, "..");
const DRIZZLE_DIR = path.join(ROOT, "drizzle");
const WORKER_DIR = path.join(ROOT, "worker");

const REHEARSAL_DOMAIN = "https://notable.rehearsal.invalid";
const OWNER_GITHUB_ID = "9001";
const OWNER_CLERK_USER_ID = "user_RehearsalOwner123";
const OWNER_LEGACY_ID = "usr_legacy_owner";
const RESERVED_NAME = "satryaputra";
const NOW = 1_770_000_000_000;
const PAST = NOW - 86_400_000;
const FUTURE = NOW + 86_400_000_000;
const RECOVERY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

const FORBIDDEN_ENV = [
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_AUTH_KEY",
  "CLOUDFLARE_AUTH_EMAIL",
];

// ── Sanitization ────────────────────────────────────────────────────
const SENSITIVE_PATTERNS = [
  /(sk_(?:test|live)_[A-Za-z0-9_-]+)/g,
  /(pk_(?:test|live)_[A-Za-z0-9_-]+)/g,
  /(Bearer\s+)[^\s"']+/gi,
  /(CLOUDFLARE_[A-Z_]+=)[^\s"']+/gi,
  /(__session=)[^\s;"']+/gi,
];

function sanitize(value) {
  let text = typeof value === "string" ? value : JSON.stringify(value);
  for (const pattern of SENSITIVE_PATTERNS) text = text.replace(pattern, "$1[redacted]");
  return text;
}

function sha256(input) {
  return createHash("sha256").update(input).digest("hex");
}

function canonicalStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(",")}}`;
}

function digestOf(value) {
  return sha256(canonicalStringify(value)).slice(0, 24);
}

// ── Checks ─────────────────────────────────────────────────────────
const checks = [];
let phase = "preflight";
function setPhase(name) {
  phase = name;
}
function check(name, pass, detail = "") {
  const entry = { phase, name, pass: Boolean(pass), detail: sanitize(String(detail)) };
  checks.push(entry);
  console.log(
    `${entry.pass ? "PASS" : "FAIL"} [${phase}] ${entry.name}${entry.detail ? ` - ${entry.detail}` : ""}`,
  );
  return entry.pass;
}
function fail(e) {
  check("rehearsal completed without unexpected errors", false, e?.message ?? e);
  return false;
}

// ── Local D1 (SQLite) fixture ──────────────────────────────────────
class LocalD1Statement {
  constructor(db, sql, params = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }
  bind(...params) {
    return new LocalD1Statement(this.db, this.sql, params);
  }
  async all() {
    return { success: true, results: this.db.prepare(this.sql).all(...this.params), meta: {} };
  }
  async first() {
    const { results } = await this.all();
    return results[0] ?? null;
  }
  async run() {
    const info = this.db.prepare(this.sql).run(...this.params);
    return {
      success: true,
      meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) },
      results: [],
    };
  }
}

class LocalD1 {
  constructor(file) {
    this.file = file;
    this.sqlite = new DatabaseSync(file);
    this.sqlite.exec("PRAGMA foreign_keys = ON");
  }
  prepare(sql) {
    return new LocalD1Statement(this.sqlite, sql);
  }
  async batch(statements) {
    this.sqlite.exec("BEGIN");
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      this.sqlite.exec("COMMIT");
      return results;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }
  async exec(sql) {
    this.sqlite.exec(sql);
    return { count: 0, duration: 0 };
  }
  backupTo(destination) {
    return sqliteBackup(this.sqlite, destination);
  }
  raw(sql, ...params) {
    return this.sqlite.prepare(sql).all(...params);
  }
  rawRun(sql, ...params) {
    return this.sqlite.prepare(sql).run(...params);
  }
  close() {
    this.sqlite.close();
  }
}

// ── Local R2 fixture (real key layout) ─────────────────────────────
class LocalR2 {
  constructor(dir) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
  }
  objectPath(key) {
    const target = path.join(this.dir, key);
    if (!target.startsWith(path.resolve(this.dir) + path.sep)) {
      throw new Error(`unsafe R2 key: ${key}`);
    }
    return target;
  }
  async put(key, value, opts = {}) {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value), "utf8");
    const target = this.objectPath(key);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, bytes);
    return { key, size: bytes.length, httpEtag: `"${sha256(bytes).slice(0, 16)}"`, ...opts };
  }
  async get(key) {
    const target = this.objectPath(key);
    if (!existsSync(target)) return null;
    const bytes = readFileSync(target);
    return {
      key,
      body: bytes,
      size: bytes.length,
      httpEtag: `"${sha256(bytes).slice(0, 16)}"`,
      arrayBuffer: async () => bytes,
      text: async () => bytes.toString("utf8"),
    };
  }
  async delete(keys) {
    for (const key of keys) {
      const target = this.objectPath(key);
      if (existsSync(target)) rmSync(target, { force: true });
    }
  }
  async list({ prefix = "", cursor, limit = 1000 } = {}) {
    const keys = this.listKeys(prefix);
    const start = cursor ? keys.indexOf(cursor) + 1 : 0;
    if (cursor && start === 0) throw new Error(`invalid R2 cursor: ${cursor}`);
    const page = keys.slice(start, start + limit);
    const next = start + limit < keys.length ? page.at(-1) : undefined;
    return {
      objects: page.map((key) => ({ key, size: readFileSync(this.objectPath(key)).length })),
      truncated: Boolean(next),
      cursor: next,
    };
  }
  listKeys(prefix = "") {
    const found = [];
    const walk = (dir, rel) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, nextRel);
        else found.push(nextRel);
      }
    };
    if (existsSync(this.dir)) walk(this.dir, "");
    return found.filter((key) => key.startsWith(prefix)).sort();
  }
  async manifest() {
    const keys = this.listKeys();
    const objects = [];
    for (const key of keys) {
      const bytes = readFileSync(this.objectPath(key));
      objects.push({ key, size: bytes.length, sha256: sha256(bytes) });
    }
    return { objectCount: objects.length, objects };
  }
}

// ── D1 / Drizzle adapter for real Worker TypeScript ────────────────
function column(table, name) {
  return { __column: true, table, name };
}
function snakeCase(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}
function tablesProxy() {
  return new Proxy(
    {},
    {
      get(_, table) {
        const actual = snakeCase(String(table));
        return new Proxy(
          { __table: actual },
          {
            get(target, prop) {
              return prop === "__table" ? target.__table : column(target.__table, String(prop));
            },
          },
        );
      },
    },
  );
}
function whereSql(cond) {
  if (!cond) return { sql: "", params: [] };
  return { sql: `WHERE ${cond.sql}`, params: cond.params };
}
function tableName(source) {
  return typeof source === "string" ? source : source.__table;
}
function createDrizzle(d1) {
  const buildSelect = (fields) => {
    let fromTable = null;
    let condition = null;
    let order = null;
    const api = {
      from(source) {
        fromTable = tableName(source);
        return api;
      },
      where(cond) {
        condition = cond;
        return api;
      },
      orderBy(...orders) {
        order = orders.map((o) => o.sql).join(", ");
        return api;
      },
      async all() {
        const cols = fields
          ? Object.entries(fields)
              .map(([alias, col]) => `"${col.table}"."${col.name}" AS "${alias}"`)
              .join(", ")
          : `"${fromTable}".*`;
        const where = whereSql(condition);
        const query = `SELECT ${cols} FROM "${fromTable}" ${where.sql}${order ? ` ORDER BY ${order}` : ""}`;
        return (
          await d1
            .prepare(query)
            .bind(...where.params)
            .all()
        ).results;
      },
      async get() {
        return (await api.all())[0] ?? null;
      },
    };
    return api;
  };
  return {
    select(fields) {
      return buildSelect(fields);
    },
    insert(source) {
      const table = tableName(source);
      let row = null;
      let ignore = false;
      const api = {
        values(value) {
          row = value;
          return api;
        },
        onConflictDoNothing() {
          ignore = true;
          return api;
        },
        async run() {
          const names = Object.keys(row);
          const sql = `INSERT ${ignore ? "OR IGNORE " : ""}INTO "${table}" (${names
            .map((n) => `"${n}"`)
            .join(", ")}) VALUES (${names.map(() => "?").join(", ")})`;
          return await d1
            .prepare(sql)
            .bind(...names.map((n) => row[n]))
            .run();
        },
      };
      return api;
    },
    update(source) {
      const table = tableName(source);
      let patch = null;
      let condition = null;
      const api = {
        values(value) {
          patch = value;
          return api;
        },
        set(value) {
          patch = value;
          return api;
        },
        where(cond) {
          condition = cond;
          return api;
        },
        async run() {
          const names = Object.keys(patch);
          const where = whereSql(condition);
          const sql = `UPDATE "${table}" SET ${names
            .map((n) => `"${n}" = ?`)
            .join(", ")} ${where.sql}`;
          return await d1
            .prepare(sql)
            .bind(...names.map((n) => patch[n]), ...where.params)
            .run();
        },
      };
      return api;
    },
    delete(source) {
      const table = tableName(source);
      let condition = null;
      const api = {
        where(cond) {
          condition = cond;
          return api;
        },
        async run() {
          const where = whereSql(condition);
          return await d1
            .prepare(`DELETE FROM "${table}" ${where.sql}`)
            .bind(...where.params)
            .run();
        },
      };
      return api;
    },
  };
}

// Virtual modules let the rehearsal import the real Worker TypeScript files
// without installing npm dependencies or reaching the network.
const SHIMS = {
  "drizzle-orm": `export function eq(col, value) { return { sql: '"' + col.table + '"."' + col.name + '" = ?', params: [value] }; }
    export function asc(col) { return { sql: '"' + col.table + '"."' + col.name + '" ASC' }; }
    export function is(a, b) { return a === b; }
    export class SQL { constructor(sql, params) { this.sql = sql; this.params = params; } }
    export function sql(strings, ...values) { return new SQL(strings.join("?"), values); }`,
  drizzle: `export const drizzle = globalThis.__notableDrizzle; export class SQLiteAsyncDialect {}`,
  "db-client": `export const t = globalThis.__notableTables;
    export function getDb(env) { return globalThis.__notableDrizzle(env.DB); }
    export function compileBatch(env, items) { return items; }
    export async function runBatch(env, items) { if (items.length) await env.DB.batch(items); }`,
  util: `export function now() { return globalThis.__notableNow; }
    export function assertNever(value) { throw new Error("unhandled variant: " + String(value)); }`,
  responses: `export function r2FileKey(id) { return "scenes/" + id + ".json"; }
    export function r2ThumbKey(id) { return "thumbs/" + id + ".svg"; }
    export function committedBlobPrefix(id) { return "committed/" + id + "/"; }
    export function thumbRecoveryPrefix(id) { return "write-recover/thumbs/" + id + "/"; }`,
  "note-attachments": `export function r2NoteAttachmentPrefix(noteId) { return "note-attachments/" + noteId + "/"; }`,
  "static-site": `export function r2StaticSitePrefix(id) { return "static-sites/" + id + "/"; }`,
  "clerk-session": `export async function validateHostedSession() { return { ok: false, reason: "clerk_network_disabled" }; }
    export function hostedClerkConfigured() { return false; }
    export function readClerkSessionToken() { return null; }`,
};

const SHIM_BY_SUFFIX = [
  [path.join("worker", "db", "client"), "db-client"],
  [path.join("worker", "lib", "util"), "util"],
  [path.join("worker", "lib", "responses"), "responses"],
  [path.join("worker", "services", "note-attachments"), "note-attachments"],
  [path.join("worker", "services", "static-site"), "static-site"],
  [path.join("worker", "clerk-session"), "clerk-session"],
];

globalThis.__notableDrizzle = createDrizzle;
globalThis.__notableTables = tablesProxy();
globalThis.__notableNow = NOW;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("notable-shim:")) return { url: specifier, shortCircuit: true };
    if (specifier === "drizzle-orm") return { url: "notable-shim:drizzle-orm", shortCircuit: true };
    if (specifier.startsWith("drizzle-orm/"))
      return { url: "notable-shim:drizzle", shortCircuit: true };
    if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
      const parent = fileURLToPath(context.parentURL);
      const resolved = path.resolve(path.dirname(parent), specifier);
      for (const [suffix, name] of SHIM_BY_SUFFIX) {
        if (resolved === path.join(ROOT, suffix) || resolved === path.join(ROOT, `${suffix}.ts`)) {
          return { url: `notable-shim:${name}`, shortCircuit: true };
        }
      }
      if (!path.extname(resolved) && existsSync(`${resolved}.ts`)) {
        return { url: pathToFileURL(`${resolved}.ts`).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("notable-shim:")) {
      const name = url.slice("notable-shim:".length);
      const source = SHIMS[name];
      if (!source) throw new Error(`missing rehearsal shim: ${name}`);
      return { format: "module", source, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

// ── Real SQL migration application ─────────────────────────────────
function migrationFiles() {
  return readdirSync(DRIZZLE_DIR)
    .filter((name) => name.endsWith(".sql"))
    .sort();
}
function statementsOf(source) {
  return source
    .split("--> statement-breakpoint")
    .map((part) =>
      part
        .split(/\r?\n/)
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n")
        .trim(),
    )
    .filter(Boolean);
}
function ensureMigrationBookkeeping(db) {
  db.rawRun(
    `CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, applied_at TEXT NOT NULL)`,
  );
}
function applyMigration(db, name) {
  const source = readFileSync(path.join(DRIZZLE_DIR, name), "utf8");
  const statements = statementsOf(source);
  ensureMigrationBookkeeping(db);
  db.rawRun("BEGIN");
  try {
    for (const statement of statements) db.rawRun(statement);
    db.rawRun(
      "INSERT OR IGNORE INTO d1_migrations (name, applied_at) VALUES (?, ?)",
      name,
      "1970-01-01T00:00:00.000Z",
    );
    db.rawRun("COMMIT");
  } catch (error) {
    db.rawRun("ROLLBACK");
    throw new Error(`migration ${name} failed: ${error.message}`);
  }
  return statements.length;
}

// ── Synthetic fixture ──────────────────────────────────────────────
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const FIXTURE = {
  users: [
    {
      id: OWNER_LEGACY_ID,
      email: "owner@synthetic.invalid",
      password_hash: "unusable-hosted-hash",
      first_name: "Synthetic",
      last_name: "Owner",
      is_admin: 1,
      disabled: 0,
      created_at: NOW - 100_000,
      updated_at: NOW - 100_000,
      last_login_at: null,
    },
    {
      id: "usr_member_active",
      email: "member.active@synthetic.invalid",
      password_hash: "synthetic-hash-not-a-credential",
      first_name: "Active",
      last_name: "Member",
      is_admin: 0,
      disabled: 0,
      created_at: NOW - 90_000,
      updated_at: NOW - 90_000,
      last_login_at: null,
    },
    {
      id: "usr_member_suspend",
      email: "member.suspend@synthetic.invalid",
      password_hash: "synthetic-hash-not-a-credential",
      first_name: "Suspend",
      last_name: "Case",
      is_admin: 0,
      disabled: 0,
      created_at: NOW - 80_000,
      updated_at: NOW - 80_000,
      last_login_at: null,
    },
    {
      id: "usr_member_delete",
      email: "member.delete@synthetic.invalid",
      password_hash: "synthetic-hash-not-a-credential",
      first_name: "Deletion",
      last_name: "Case",
      is_admin: 0,
      disabled: 0,
      created_at: NOW - 70_000,
      updated_at: NOW - 70_000,
      last_login_at: null,
    },
  ],
  folders: [
    {
      id: "fld_root",
      owner: OWNER_LEGACY_ID,
      parent_id: null,
      name: "Root project",
      created_at: NOW - 60_000,
      updated_at: NOW - 50_000,
    },
    {
      id: "fld_nested",
      owner: OWNER_LEGACY_ID,
      parent_id: "fld_root",
      name: "Nested design",
      created_at: NOW - 59_000,
      updated_at: NOW - 49_000,
    },
    {
      id: "fld_deep",
      owner: OWNER_LEGACY_ID,
      parent_id: "fld_nested",
      name: "Deep notes",
      created_at: NOW - 58_000,
      updated_at: NOW - 48_000,
    },
    {
      id: "fld_trash",
      owner: OWNER_LEGACY_ID,
      parent_id: "fld_root",
      name: "Trashed folder",
      created_at: NOW - 57_000,
      updated_at: NOW - 47_000,
      deleted_at: NOW - 4_000,
      trashed_via: null,
    },
    {
      id: "fld_trash_child",
      owner: OWNER_LEGACY_ID,
      parent_id: "fld_trash",
      name: "Trashed child",
      created_at: NOW - 56_000,
      updated_at: NOW - 46_000,
      deleted_at: NOW - 4_000,
      trashed_via: "fld_trash",
    },
  ],
  files: [
    {
      id: "fil_note_img",
      owner: OWNER_LEGACY_ID,
      folder_id: "fld_deep",
      name: "Note with images",
      kind: "notes",
      version: 3,
      size_bytes: 412,
      has_thumb: 1,
      thumb_updated_at: NOW - 10_000,
      created_at: NOW - 55_000,
      updated_at: NOW - 10_000,
      starred_at: NOW - 9_000,
      committed_key: "committed/fil_note_img/s3.json",
    },
    {
      id: "fil_canvas",
      owner: OWNER_LEGACY_ID,
      folder_id: "fld_nested",
      name: "Excalidraw canvas",
      kind: "excalidraw",
      version: 2,
      size_bytes: 980,
      has_thumb: 1,
      thumb_updated_at: NOW - 11_000,
      created_at: NOW - 54_000,
      updated_at: NOW - 11_000,
      starred_at: null,
      committed_key: "committed/fil_canvas/s2.json",
    },
    {
      id: "fil_board",
      owner: OWNER_LEGACY_ID,
      folder_id: "fld_root",
      name: "Drawio board",
      kind: "drawio",
      version: 1,
      size_bytes: 640,
      has_thumb: 1,
      thumb_updated_at: NOW - 12_000,
      created_at: NOW - 53_000,
      updated_at: NOW - 12_000,
      starred_at: null,
      committed_key: null,
    },
    {
      id: "fil_site",
      owner: OWNER_LEGACY_ID,
      folder_id: "fld_root",
      name: "HTML site",
      kind: "static-site",
      version: 4,
      size_bytes: 1_220,
      has_thumb: 1,
      thumb_updated_at: NOW - 13_000,
      created_at: NOW - 52_000,
      updated_at: NOW - 13_000,
      starred_at: NOW - 8_000,
      committed_key: null,
    },
    {
      id: "fil_generic",
      owner: OWNER_LEGACY_ID,
      folder_id: "fld_nested",
      name: "Generic upload",
      kind: "file",
      version: 1,
      size_bytes: 256,
      has_thumb: 0,
      thumb_updated_at: 0,
      created_at: NOW - 51_000,
      updated_at: NOW - 51_000,
      starred_at: null,
      committed_key: null,
      mime: "application/octet-stream",
    },
    {
      id: "fil_trashed",
      owner: OWNER_LEGACY_ID,
      folder_id: "fld_trash",
      name: "Trashed note",
      kind: "notes",
      version: 2,
      size_bytes: 120,
      has_thumb: 1,
      thumb_updated_at: NOW - 20_000,
      created_at: NOW - 50_000,
      updated_at: NOW - 20_000,
      deleted_at: NOW - 4_000,
      trashed_via: "fld_trash",
      starred_at: null,
      committed_key: null,
    },
    {
      id: "fil_member",
      owner: "usr_member_active",
      folder_id: null,
      name: "Member note",
      kind: "notes",
      version: 1,
      size_bytes: 88,
      has_thumb: 0,
      thumb_updated_at: 0,
      created_at: NOW - 40_000,
      updated_at: NOW - 40_000,
      starred_at: null,
      committed_key: null,
    },
    {
      id: "fil_suspended",
      owner: "usr_member_suspend",
      folder_id: null,
      name: "Suspended member note",
      kind: "notes",
      version: 1,
      size_bytes: 72,
      has_thumb: 0,
      thumb_updated_at: 0,
      created_at: NOW - 39_000,
      updated_at: NOW - 39_000,
      starred_at: null,
      committed_key: null,
    },
    {
      id: "fil_deletion",
      owner: "usr_member_delete",
      folder_id: null,
      name: "Pending deletion note",
      kind: "notes",
      version: 1,
      size_bytes: 64,
      has_thumb: 0,
      thumb_updated_at: 0,
      created_at: NOW - 38_000,
      updated_at: NOW - 38_000,
      starred_at: null,
      committed_key: null,
    },
  ],
  tags: [
    { id: "tag_archive", owner: OWNER_LEGACY_ID, name: "archive", created_at: NOW - 45_000 },
    { id: "tag_draft", owner: OWNER_LEGACY_ID, name: "draft", created_at: NOW - 44_000 },
  ],
  taggings: [
    {
      tag_id: "tag_archive",
      target_type: "file",
      target_id: "fil_note_img",
      owner: OWNER_LEGACY_ID,
      created_at: NOW - 43_000,
    },
    {
      tag_id: "tag_draft",
      target_type: "file",
      target_id: "fil_canvas",
      owner: OWNER_LEGACY_ID,
      created_at: NOW - 42_000,
    },
    {
      tag_id: "tag_archive",
      target_type: "folder",
      target_id: "fld_root",
      owner: OWNER_LEGACY_ID,
      created_at: NOW - 41_000,
    },
  ],
  // Legacy tokens are synthetic labels; one starts as a legacy write grant so
  // real migration 0005 proves the downgrade without changing the token URL.
  shares: [
    {
      token: "tok_direct_note_write_legacy",
      owner: OWNER_LEGACY_ID,
      target_type: "file",
      target_id: "fil_note_img",
      permission: "write",
      allow_download: 1,
      label: "Legacy write grant",
      created_at: NOW - 30_000,
      expires_at: FUTURE,
      revoked_at: null,
      last_accessed_at: null,
    },
    {
      token: "tok_direct_note_read_nodl",
      owner: OWNER_LEGACY_ID,
      target_type: "file",
      target_id: "fil_note_img",
      permission: "read",
      allow_download: 0,
      label: "No download",
      created_at: NOW - 29_000,
      expires_at: FUTURE,
      revoked_at: null,
      last_accessed_at: null,
    },
    {
      token: "tok_direct_site_read",
      owner: OWNER_LEGACY_ID,
      target_type: "file",
      target_id: "fil_site",
      permission: "read",
      allow_download: 1,
      label: "Site reader",
      created_at: NOW - 28_000,
      expires_at: FUTURE,
      revoked_at: null,
      last_accessed_at: null,
    },
    {
      token: "tok_folder_root_inherited",
      owner: OWNER_LEGACY_ID,
      target_type: "folder",
      target_id: "fld_root",
      permission: "read",
      allow_download: 1,
      label: "Inherited subtree",
      created_at: NOW - 27_000,
      expires_at: FUTURE,
      revoked_at: null,
      last_accessed_at: null,
    },
    {
      token: "tok_folder_nested_nodl",
      owner: OWNER_LEGACY_ID,
      target_type: "folder",
      target_id: "fld_nested",
      permission: "read",
      allow_download: 0,
      label: "Inherited no download",
      created_at: NOW - 26_000,
      expires_at: FUTURE,
      revoked_at: null,
      last_accessed_at: null,
    },
    {
      token: "tok_expired",
      owner: OWNER_LEGACY_ID,
      target_type: "file",
      target_id: "fil_canvas",
      permission: "read",
      allow_download: 1,
      label: "Expired",
      created_at: NOW - 90_000_000,
      expires_at: PAST,
      revoked_at: null,
      last_accessed_at: null,
    },
    {
      token: "tok_revoked",
      owner: OWNER_LEGACY_ID,
      target_type: "file",
      target_id: "fil_site",
      permission: "read",
      allow_download: 1,
      label: "Revoked",
      created_at: NOW - 25_000,
      expires_at: FUTURE,
      revoked_at: NOW - 5_000,
      last_accessed_at: null,
    },
    {
      token: "tok_trashed_target",
      owner: OWNER_LEGACY_ID,
      target_type: "file",
      target_id: "fil_trashed",
      permission: "read",
      allow_download: 1,
      label: "Trashed target",
      created_at: NOW - 24_000,
      expires_at: FUTURE,
      revoked_at: null,
      last_accessed_at: null,
    },
    {
      token: "tok_member_file",
      owner: "usr_member_active",
      target_type: "file",
      target_id: "fil_member",
      permission: "read",
      allow_download: 1,
      label: "Member share",
      created_at: NOW - 23_000,
      expires_at: FUTURE,
      revoked_at: null,
      last_accessed_at: null,
    },
    {
      token: "tok_suspended_member",
      owner: "usr_member_suspend",
      target_type: "file",
      target_id: "fil_suspended",
      permission: "read",
      allow_download: 1,
      label: "Suspended member share",
      created_at: NOW - 22_000,
      expires_at: FUTURE,
      revoked_at: null,
      last_accessed_at: null,
    },
    {
      token: "tok_deletion_member",
      owner: "usr_member_delete",
      target_type: "file",
      target_id: "fil_deletion",
      permission: "read",
      allow_download: 1,
      label: "Pending deletion share",
      created_at: NOW - 21_000,
      expires_at: FUTURE,
      revoked_at: null,
      last_accessed_at: null,
    },
  ],
  invites: [
    {
      token: "inv_synthetic_unused",
      created_by: OWNER_LEGACY_ID,
      created_at: NOW - 20_000,
      expires_at: FUTURE,
      used_by_user_id: null,
      used_at: null,
      revoked_at: null,
      note: "Synthetic invite",
    },
  ],
};

const R2_OBJECTS = [
  [
    "scenes/fil_note_img.json",
    Buffer.from(JSON.stringify({ kind: "notes", version: 3, body: "synthetic note with images" })),
  ],
  [
    "committed/fil_note_img/s3.json",
    Buffer.from(
      JSON.stringify({
        kind: "notes",
        version: 3,
        body: "# Synthetic note\n![image](note-attachments/fil_note_img/att_img_1)",
      }),
    ),
  ],
  [
    "thumbs/fil_note_img.svg",
    Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><text>synthetic-note-preview</text></svg>',
    ),
  ],
  ["note-attachments/fil_note_img/att_img_1", PNG],
  ["note-attachments/fil_note_img/att_img_2", Buffer.from("synthetic-image-bytes-2")],
  [
    "scenes/fil_canvas.json",
    Buffer.from(JSON.stringify({ kind: "excalidraw", version: 2, elements: ["synthetic-shape"] })),
  ],
  [
    "committed/fil_canvas/s2.json",
    Buffer.from(JSON.stringify({ kind: "excalidraw", version: 2, elements: ["synthetic-shape"] })),
  ],
  [
    "thumbs/fil_canvas.svg",
    Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><text>synthetic-canvas-preview</text></svg>',
    ),
  ],
  [
    "scenes/fil_board.json",
    Buffer.from(JSON.stringify({ kind: "drawio", version: 1, diagram: "synthetic" })),
  ],
  [
    "thumbs/fil_board.svg",
    Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><text>synthetic-board-preview</text></svg>',
    ),
  ],
  [
    "scenes/fil_site.json",
    Buffer.from(
      JSON.stringify({
        kind: "static-site",
        version: 4,
        assets: ["index.html", "assets/app.css", "assets/logo.svg"],
      }),
    ),
  ],
  [
    "thumbs/fil_site.svg",
    Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><text>synthetic-site-preview</text></svg>',
    ),
  ],
  [
    "static-sites/fil_site/index.html",
    Buffer.from(
      "<!doctype html><title>Synthetic site</title><link rel=stylesheet href=assets/app.css>",
    ),
  ],
  ["static-sites/fil_site/assets/app.css", Buffer.from("body{color:#123456}")],
  [
    "static-sites/fil_site/assets/logo.svg",
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>'),
  ],
  ["scenes/fil_generic.json", Buffer.from("synthetic-generic-upload")],
  ["scenes/fil_trashed.json", Buffer.from("synthetic-trashed-note")],
  [
    "thumbs/fil_trashed.svg",
    Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><text>synthetic-trashed-preview</text></svg>',
    ),
  ],
  ["scenes/fil_member.json", Buffer.from("synthetic-member-note")],
  ["scenes/fil_suspended.json", Buffer.from("synthetic-suspended-member-note")],
  ["scenes/fil_deletion.json", Buffer.from("synthetic-pending-deletion-note")],
];

function insertRows(db, table, rows) {
  for (const row of rows) {
    const names = Object.keys(row);
    db.rawRun(
      `INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
      ...names.map((n) => row[n]),
    );
  }
}

async function seedPreMigration(db, r2) {
  // Upgrade path: apply only the pre-hosted migrations first.
  const pre = migrationFiles().filter((name) => name <= "0004_folder_meta_file_kind.sql");
  let applied = 0;
  for (const name of pre) applied += applyMigration(db, name);
  insertRows(db, "users", FIXTURE.users);
  insertRows(db, "folders", FIXTURE.folders);
  // Pre-migration schema lacks files.committed_key and folder metadata; add
  // those columns only after their real migrations are applied below.
  const filesWithoutExpansion = FIXTURE.files.map(({ committed_key, ...rest }) => rest);
  insertRows(db, "files", filesWithoutExpansion);
  insertRows(db, "tags", FIXTURE.tags);
  insertRows(db, "taggings", FIXTURE.taggings);
  insertRows(db, "shares", FIXTURE.shares);
  insertRows(db, "invites", FIXTURE.invites);
  for (const [key, bytes] of R2_OBJECTS) await r2.put(key, bytes);
  return { applied, preMigrations: pre };
}

const TABLES = [
  "users",
  "folders",
  "files",
  "tags",
  "taggings",
  "shares",
  "invites",
  "hosted_identities",
  "hosted_reserved_names",
  "hosted_usernames",
  "hosted_publications",
  "hosted_retired_slugs",
  "hosted_account_deletions",
  "hosted_login_sessions",
  "file_storage_bytes",
  "d1_migrations",
];

function tableSnapshot(db, table) {
  try {
    return db.raw(`SELECT * FROM "${table}" ORDER BY 1`).map((row) => ({ ...row }));
  } catch {
    return null;
  }
}

function expectedShareReads(db, r2Keys) {
  const fileRows = tableSnapshot(db, "files") ?? [];
  const folderRows = tableSnapshot(db, "folders") ?? [];
  const userRows = tableSnapshot(db, "users") ?? [];
  const byFile = new Map(fileRows.map((r) => [r.id, r]));
  const byFolder = new Map(folderRows.map((r) => [r.id, r]));
  const byUser = new Map(userRows.map((r) => [r.id, r]));
  const deletionRows = tableSnapshot(db, "hosted_account_deletions") ?? [];
  const deletionUserIds = new Set(deletionRows.map((r) => r.user_id));
  const descendantsOf = (folderId) => {
    const out = new Set();
    const stack = [folderId];
    while (stack.length) {
      const current = stack.pop();
      out.add(current);
      for (const child of folderRows) if (child.parent_id === current) stack.push(child.id);
    }
    return out;
  };
  const reads = [];
  for (const share of tableSnapshot(db, "shares") ?? []) {
    const owner = byUser.get(share.owner);
    const active =
      Boolean(owner) &&
      !owner.disabled &&
      !deletionUserIds.has(share.owner) &&
      !share.revoked_at &&
      (share.expires_at === null || share.expires_at > NOW);
    let targets = [];
    if (share.target_type === "file") {
      const file = byFile.get(share.target_id);
      targets = file && !file.deleted_at ? [file.id] : [];
    } else if (share.target_type === "folder") {
      const folder = byFolder.get(share.target_id);
      if (folder && !folder.deleted_at) {
        const folderIds = descendantsOf(folder.id);
        targets = fileRows
          .filter((f) => f.folder_id && folderIds.has(f.folder_id) && !f.deleted_at)
          .map((f) => f.id);
      }
    }
    const referencedKeys = targets.flatMap((id) => {
      const row = byFile.get(id);
      const keys = [];
      if (row?.committed_key) keys.push(row.committed_key);
      else keys.push(`scenes/${id}.json`);
      if (row?.has_thumb) keys.push(`thumbs/${id}.svg`);
      return keys;
    });
    const readable = active && targets.length > 0 && referencedKeys.every((k) => r2Keys.has(k));
    reads.push({
      tokenLabel: share.token,
      readable,
      downloadable: Boolean(readable && share.allow_download === 1 && share.permission === "read"),
      writePermission: share.permission !== "read",
      targetCount: targets.length,
      referencedKeyCount: referencedKeys.length,
      expiresAt: share.expires_at,
      revokedAt: share.revoked_at,
    });
  }
  return reads.sort((a, b) => a.tokenLabel.localeCompare(b.tokenLabel));
}

async function inventory(db, r2) {
  const tables = {};
  for (const table of TABLES) {
    const rows = tableSnapshot(db, table);
    if (rows) tables[table] = { count: rows.length, digest: digestOf(rows) };
  }
  const manifest = await r2.manifest();
  const r2Keys = new Set(manifest.objects.map((o) => o.key));
  const files = tableSnapshot(db, "files") ?? [];
  const folders = tableSnapshot(db, "folders") ?? [];
  const references = new Set();
  for (const file of files) {
    references.add(file.committed_key || `scenes/${file.id}.json`);
    if (file.has_thumb) references.add(`thumbs/${file.id}.svg`);
  }
  const missingReferences = [...references].filter((key) => !r2Keys.has(key)).sort();
  const publications = tableSnapshot(db, "hosted_publications") ?? [];
  const expectedReads = expectedShareReads(db, r2Keys);
  return {
    tables,
    r2: {
      objectCount: manifest.objectCount,
      digest: digestOf(manifest.objects),
      objects: manifest.objects,
    },
    trash: {
      files: files
        .filter((r) => r.deleted_at !== null)
        .map((r) => r.id)
        .sort(),
      folders: folders
        .filter((r) => r.deleted_at !== null)
        .map((r) => r.id)
        .sort(),
    },
    identity: {
      admins: (tableSnapshot(db, "users") ?? []).filter((u) => u.is_admin === 1).map((u) => u.id),
      identities: tableSnapshot(db, "hosted_identities") ?? [],
      reservedNames: tableSnapshot(db, "hosted_reserved_names") ?? [],
    },
    publications: { count: publications.length, rows: publications },
    missingReferences,
    expectedReads,
  };
}

function compactInventory(inv) {
  return {
    tables: inv.tables,
    r2ObjectCount: inv.r2.objectCount,
    r2Digest: inv.r2.digest,
    trash: inv.trash,
    adminIds: inv.identity.admins,
    identityRowCount: inv.identity.identities.length,
    reservedNameCount: inv.identity.reservedNames.length,
    publicationCount: inv.publications.count,
    missingReferences: inv.missingReferences,
    expectedReads: inv.expectedReads,
  };
}

function compareInventories(before, after, { allowedTableChanges = [] } = {}) {
  const changes = [];
  const allTables = new Set([...Object.keys(before.tables), ...Object.keys(after.tables)]);
  for (const table of [...allTables].sort()) {
    const a = before.tables[table];
    const b = after.tables[table];
    if (!a || !b || a.count !== b.count || a.digest !== b.digest) {
      if (!allowedTableChanges.includes(table)) {
        changes.push(`table ${table}: ${a?.count ?? "absent"} -> ${b?.count ?? "absent"}`);
      }
    }
  }
  if (before.r2.digest !== after.r2.digest) changes.push("R2 object inventory or bytes changed");
  return {
    ok: changes.length === 0,
    changes,
    allowedTableChanges,
    sharedKeysCompared: before.r2.objects.length,
    objectsIntact: before.r2.objects.every((o) => {
      const match = after.r2.objects.find((n) => n.key === o.key);
      return match && match.size === o.size && match.sha256 === o.sha256;
    }),
  };
}

function dbD1Adapter(db) {
  return {
    prepare: (sql) => db.prepare(sql),
    batch: (statements) => db.batch(statements),
    exec: (sql) => db.exec(sql),
  };
}

function hostedEnv(db, overrides = {}) {
  return {
    DB: dbD1Adapter(db),
    DEPLOYMENT_MODE: "hosted",
    HOSTED_DOMAIN: REHEARSAL_DOMAIN,
    REGISTRATION_ENABLED: "false",
    OWNER_GITHUB_ID,
    SESSION_SECRET: "synthetic-session-secret-not-used-for-network",
    ...overrides,
  };
}

function selfHostedEnv(db) {
  return {
    DB: dbD1Adapter(db),
    DEPLOYMENT_MODE: "self-hosted",
    SUPER_ADMIN_EMAIL: "owner@synthetic.invalid",
    SUPER_ADMIN_PASSWORD: "synthetic-password-not-a-credential",
    SESSION_SECRET: "synthetic-session-secret-not-used-for-network",
  };
}

// Restore expansion-only column values that the seeded pre-migration rows
// would have carried in a real upgraded workspace.
function finishExpansion(db) {
  for (const file of FIXTURE.files) {
    if (file.committed_key) {
      db.rawRun("UPDATE files SET committed_key = ? WHERE id = ?", file.committed_key, file.id);
    }
  }
  insertRows(
    db,
    "file_storage_bytes",
    FIXTURE.files
      .filter((f) => f.has_thumb)
      .map((f) => ({ file_id: f.id, thumb_bytes: 128, attachment_bytes: 0 })),
  );
}

function coreRowSnapshot(db, table, columns) {
  return db
    .raw(`SELECT ${columns.map((n) => `"${n}"`).join(", ")} FROM "${table}" ORDER BY 1`)
    .map((row) => ({ ...row }));
}

const CORE_FILE_COLUMNS = [
  "id",
  "owner",
  "folder_id",
  "name",
  "kind",
  "version",
  "size_bytes",
  "has_thumb",
  "thumb_updated_at",
  "created_at",
  "updated_at",
  "deleted_at",
  "trashed_via",
  "starred_at",
];

async function restoreR2FromManifest(manifest, destDir) {
  const r2 = new LocalR2(destDir);
  for (const object of manifest.objects) {
    const bytes = readFileSync(path.join(R2_BACKUP_OBJECTS, object.key));
    await r2.put(object.key, bytes);
  }
  return r2;
}

let R2_BACKUP_OBJECTS = "";

// ── Main rehearsal ─────────────────────────────────────────────────
async function main() {
  const args = process.argv.slice(2);
  const evidenceIdx = args.indexOf("--evidence");
  const evidenceDir = evidenceIdx >= 0 ? path.resolve(args[evidenceIdx + 1] ?? "") : null;
  if (evidenceIdx >= 0 && !args[evidenceIdx + 1])
    throw new Error("--evidence requires a directory");
  for (const forbidden of FORBIDDEN_ENV) {
    if (process.env[forbidden]) throw new Error(`refusing to run with ${forbidden} set`);
  }
  // Strict local-only network guard: no outbound requests at any point.
  const nativeFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error("network access is disabled in the migration rehearsal");
  };

  const workspace = mkdtempSync(path.join(tmpdir(), "notable-migration-rehearsal-"));
  const opened = [];
  const open = (file) => {
    const db = new LocalD1(file);
    opened.push(db);
    return db;
  };
  const cloneDatabase = async (sourceFile, destFile) => {
    const src = new LocalD1(sourceFile);
    try {
      await src.backupTo(destFile);
    } finally {
      src.close();
    }
    return open(destFile);
  };
  const cleanup = async () => {
    for (const db of opened.splice(0)) {
      try {
        db.close();
      } catch {
        // already closed
      }
    }
    try {
      await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    } finally {
      globalThis.fetch = nativeFetch;
    }
  };

  const realFiles = [
    "worker/hosted-identity.ts",
    "worker/deployment.ts",
    "worker/hosted-account.ts",
    "worker/auth.ts",
    ...migrationFiles().map((name) => `drizzle/${name}`),
  ];
  const sourceHashes = Object.fromEntries(
    realFiles.map((rel) => [rel, sha256(readFileSync(path.join(ROOT, rel))).slice(0, 16)]),
  );

  try {
    setPhase("preflight");
    check(
      "local-only environment has no Cloudflare credentials",
      FORBIDDEN_ENV.every((k) => !process.env[k]),
    );
    check(
      "no root .dev.vars or production secrets are read",
      !existsSync(path.join(ROOT, ".dev.vars")),
    );
    check("real SQL migrations and Worker identity logic are present", realFiles.length >= 20);

    // Import real Worker TypeScript modules after the module hook is active.
    const identity = await import(pathToFileURL(path.join(WORKER_DIR, "hosted-identity.ts")).href);
    const deployment = await import(pathToFileURL(path.join(WORKER_DIR, "deployment.ts")).href);
    const account = await import(pathToFileURL(path.join(WORKER_DIR, "hosted-account.ts")).href);
    const auth = await import(pathToFileURL(path.join(WORKER_DIR, "auth.ts")).href);
    check(
      "real Worker migration, deployment, account and auth modules loaded",
      typeof identity.linkHostedOwnerIdentity === "function" &&
        typeof deployment.localAuthAllowed === "function" &&
        typeof account.hostedAccountIsActive === "function" &&
        typeof auth.loginWithPassword === "function",
    );

    // ── Phase 1: fresh self-hosted install (T01) ────────────────────
    setPhase("fresh-self-hosted");
    const fresh = open(path.join(workspace, "fresh.sqlite"));
    for (const name of migrationFiles()) applyMigration(fresh, name);
    const freshEnv = selfHostedEnv(fresh);
    const freshConfig = deployment.resolveDeploymentConfig(freshEnv);
    check(
      "fresh self-hosted install applies all real migrations and allows local auth",
      freshConfig.ok &&
        freshConfig.config.mode === "self-hosted" &&
        deployment.localAuthAllowed(freshEnv),
      `${migrationFiles().length} migrations`,
    );
    check(
      "fresh self-hosted install has empty hosted identity tables",
      (tableSnapshot(fresh, "hosted_identities") ?? []).length === 0 &&
        (tableSnapshot(fresh, "hosted_reserved_names") ?? []).length === 0,
    );

    // ── Phase 2: seed upgraded pre-migration workspace ─────────────
    setPhase("seed");
    const liveD1File = path.join(workspace, "live", "d1.sqlite");
    const liveR2Dir = path.join(workspace, "live", "r2");
    mkdirSync(path.dirname(liveD1File), { recursive: true });
    const liveD1 = open(liveD1File);
    const liveR2 = new LocalR2(liveR2Dir);
    await seedPreMigration(liveD1, liveR2);
    const preInv = await inventory(liveD1, liveR2);
    check(
      "seeded pre-migration workspace contains all content types, nested folders, previews, images, assets, tags and Trash",
      FIXTURE.files.some((f) => f.kind === "notes") &&
        FIXTURE.files.some((f) => f.kind === "excalidraw") &&
        FIXTURE.files.some((f) => f.kind === "drawio") &&
        FIXTURE.files.some((f) => f.kind === "static-site") &&
        FIXTURE.files.some((f) => f.kind === "file") &&
        preInv.tables.folders.count === FIXTURE.folders.length &&
        preInv.tables.tags.count === 2 &&
        preInv.tables.taggings.count === 3 &&
        preInv.trash.files.length === 1 &&
        preInv.trash.folders.length === 2 &&
        preInv.r2.objectCount === R2_OBJECTS.length,
      `${preInv.tables.files.count} files, ${preInv.tables.folders.count} folders, ${preInv.r2.objectCount} R2 objects`,
    );
    check(
      "seeded shares cover direct, inherited, multi-token, write, download-disabled, expired, revoked and Trash cases",
      preInv.expectedReads.length === FIXTURE.shares.length &&
        preInv.expectedReads.filter((r) => r.readable).length === 8 &&
        preInv.expectedReads.some((r) => r.writePermission) &&
        preInv.expectedReads.some((r) => r.downloadable === false && r.readable),
      `${preInv.expectedReads.length} links`,
    );
    check(
      "D1 references match available R2 objects before any change",
      preInv.missingReferences.length === 0,
      `${preInv.missingReferences.length} missing`,
    );

    // ── Phase 3: separate D1 and R2 backups and restores ───────────
    setPhase("backup-restore");
    const backupDir = path.join(workspace, "backups");
    const restoreDir = path.join(workspace, "restores");
    mkdirSync(backupDir, { recursive: true });
    mkdirSync(restoreDir, { recursive: true });
    const d1BackupFile = path.join(backupDir, "d1-backup.sqlite");
    await liveD1.backupTo(d1BackupFile);
    R2_BACKUP_OBJECTS = path.join(backupDir, "r2-objects");
    mkdirSync(R2_BACKUP_OBJECTS, { recursive: true });
    const r2BackupManifest = await liveR2.manifest();
    for (const object of r2BackupManifest.objects) {
      const source = liveR2.objectPath(object.key);
      const target = path.join(R2_BACKUP_OBJECTS, object.key);
      mkdirSync(path.dirname(target), { recursive: true });
      copyFileSync(source, target);
    }
    writeFileSync(
      path.join(backupDir, "r2-manifest.json"),
      JSON.stringify(r2BackupManifest, null, 2),
      "utf8",
    );

    const restoredD1File = path.join(restoreDir, "d1-restored.sqlite");
    const restoredD1 = await cloneDatabase(d1BackupFile, restoredD1File);
    const restoredR2 = await restoreR2FromManifest(
      r2BackupManifest,
      path.join(restoreDir, "r2-restored"),
    );
    const restoredInv = await inventory(restoredD1, restoredR2);
    const baselineCompare = compareInventories(preInv, restoredInv);
    check(
      "separate D1 and R2 backups restore into isolated resources with identical inventories",
      baselineCompare.ok && baselineCompare.objectsIntact,
      `tables ${Object.keys(preInv.tables).length}, R2 ${preInv.r2.objectCount} objects`,
    );
    // Independent backup R2 resource check (not the live bucket).
    const backupR2 = new LocalR2(R2_BACKUP_OBJECTS);
    const backupR2Manifest = await backupR2.manifest();
    check(
      "independent R2 backup manifest matches live object keys, sizes and checksums",
      digestOf(r2BackupManifest.objects) === digestOf(backupR2Manifest.objects),
      `${backupR2Manifest.objectCount} objects`,
    );

    // ── Phase 4: schema expansion (real migrations) ────────────────
    setPhase("schema-expansion");
    const expansion = migrationFiles().filter((name) => name > "0004_folder_meta_file_kind.sql");
    let expansionStatements = 0;
    for (const name of expansion) expansionStatements += applyMigration(liveD1, name);
    finishExpansion(liveD1);
    const expandedInv = await inventory(liveD1, liveR2);
    check(
      "real schema expansion migrations applied after backup",
      expansion.length > 0 &&
        expandedInv.tables.hosted_identities?.count === 0 &&
        expandedInv.tables.hosted_publications?.count === 0,
      `${expansion.length} files, ${expansionStatements} statements`,
    );
    check(
      "legacy write share downgraded to read-only without changing token, target, expiry or download policy",
      (() => {
        const share = tableSnapshot(liveD1, "shares").find(
          (s) => s.token === "tok_direct_note_write_legacy",
        );
        const before = FIXTURE.shares.find((s) => s.token === "tok_direct_note_write_legacy");
        return (
          share?.permission === "read" &&
          share.expires_at === before.expires_at &&
          share.allow_download === before.allow_download &&
          share.target_id === before.target_id
        );
      })(),
    );
    // Old Worker read compatibility against the expanded schema.
    const oldReads = [
      "SELECT id, owner, folder_id, name, kind, version, size_bytes, has_thumb FROM files ORDER BY id",
      "SELECT token, owner, target_type, target_id, permission, allow_download, expires_at, revoked_at FROM shares ORDER BY token",
      "SELECT id, owner, parent_id, name FROM folders ORDER BY id",
      "SELECT id, email, is_admin, disabled FROM users ORDER BY id",
    ];
    let oldReadOk = true;
    for (const query of oldReads) {
      try {
        liveD1.raw(query);
      } catch {
        oldReadOk = false;
      }
    }
    check("previous Worker read queries succeed on the expanded schema", oldReadOk);
    check(
      "expansion makes no content newly listed",
      expandedInv.publications.count === 0 &&
        expandChangesOnly(preInv, expandedInv, [
          "d1_migrations",
          "hosted_identities",
          "hosted_reserved_names",
          "hosted_usernames",
          "hosted_publications",
          "hosted_retired_slugs",
          "hosted_account_deletions",
          "hosted_login_sessions",
          "hosted_quota_usage",
          "hosted_quota_holds",
          "hosted_quota_reconcile_cursor",
          "file_storage_bytes",
          "shares",
          "files",
        ]) &&
        digestOf(coreRowSnapshot(liveD1, "files", CORE_FILE_COLUMNS)) ===
          digestOf(coreRowSnapshot(restoredD1, "files", CORE_FILE_COLUMNS)),
      "0 publications; file IDs, owners, versions and relationships unchanged",
    );

    // ── Phase 5: double Owner migration with registration closed ───
    setPhase("double-migration");
    const env = hostedEnv(liveD1);
    const config = deployment.resolveDeploymentConfig(env);
    check(
      "registration is closed and hosted mode is configured",
      config.ok && config.config.mode === "hosted" && config.config.registrationEnabled === false,
      `${config.ok ? config.config.hostedDomain : "invalid"}`,
    );
    check(
      "legacy password login is rejected at the hosted API",
      (await auth.loginWithPassword(env, "owner@synthetic.invalid", "any-password")).reason ===
        "hosted_mode",
    );
    check("local auth is disallowed in hosted mode", deployment.localAuthAllowed(env) === false);
    const legacyCookie = `inkwell_session=${OWNER_LEGACY_ID}.${FUTURE}.synthetic-signature`;
    const legacyCookieRequest = new Request(`${REHEARSAL_DOMAIN}/api/me`, {
      headers: { cookie: legacyCookie },
    });
    check(
      "old local session cookie is ignored on hosted requests",
      (await auth.validateSession(legacyCookieRequest, env)) === null,
    );

    const beforeMigration = await inventory(liveD1, liveR2);
    const first = await identity.linkHostedOwnerIdentity(env, {
      clerkUserId: OWNER_CLERK_USER_ID,
      githubId: OWNER_GITHUB_ID,
      githubLogin: "satryaputra",
    });
    const afterFirst = await inventory(liveD1, liveR2);
    const second = await identity.linkHostedOwnerIdentity(env, {
      clerkUserId: OWNER_CLERK_USER_ID,
      githubId: OWNER_GITHUB_ID,
      githubLogin: "satryaputra",
    });
    const afterSecond = await inventory(liveD1, liveR2);
    check(
      "first real Owner link binds verified GitHub ID and Clerk subject to the original D1 user",
      first.ok && first.userId === OWNER_LEGACY_ID && first.created === true,
      JSON.stringify(first),
    );
    check(
      "second migration run is idempotent with no duplicate rows or objects",
      second.ok &&
        second.userId === OWNER_LEGACY_ID &&
        second.created === false &&
        afterFirst.tables.hosted_identities.digest ===
          afterSecond.tables.hosted_identities.digest &&
        afterFirst.tables.hosted_reserved_names.digest ===
          afterSecond.tables.hosted_reserved_names.digest,
      JSON.stringify(second),
    );
    const allowedIdentityTables = ["hosted_identities", "hosted_reserved_names"];
    const doubleCompare = compareInventories(beforeMigration, afterSecond, {
      allowedTableChanges: allowedIdentityTables,
    });
    check(
      "IDs, ownership, versions, relationships, keys, checksums, Trash and tags match baseline after double run",
      doubleCompare.ok && doubleCompare.objectsIntact,
      doubleCompare.changes.join("; ") || "no unexpected changes",
    );
    const validReads = afterSecond.expectedReads.filter((r) =>
      [
        "tok_direct_note_write_legacy",
        "tok_direct_note_read_nodl",
        "tok_direct_site_read",
        "tok_folder_root_inherited",
        "tok_folder_nested_nodl",
        "tok_member_file",
        "tok_suspended_member",
        "tok_deletion_member",
      ].includes(r.tokenLabel),
    );
    check(
      "existing valid direct and inherited links remain readable without edits and never grant write",
      validReads.length === 8 &&
        validReads.every((r) => r.readable && !r.writePermission) &&
        afterSecond.expectedReads.find((r) => r.tokenLabel === "tok_direct_note_write_legacy")
          ?.downloadable === true &&
        afterSecond.expectedReads.find((r) => r.tokenLabel === "tok_direct_note_read_nodl")
          ?.downloadable === false,
      `${validReads.length} valid links`,
    );
    check(
      "expired, revoked and Trash-target links stay unreadable (no lifetime extension or revival)",
      ["tok_expired", "tok_revoked", "tok_trashed_target"].every(
        (token) =>
          afterSecond.expectedReads.find((r) => r.tokenLabel === token)?.readable === false,
      ),
    );
    check(
      "no content becomes newly listed after migration",
      afterSecond.publications.count === 0,
      `${afterSecond.publications.count} publications`,
    );
    check(
      "Owner username is reserved to the original user and original R2 keys are unchanged",
      afterSecond.identity.reservedNames.some(
        (r) => r.name === RESERVED_NAME && r.user_id === OWNER_LEGACY_ID,
      ) && afterSecond.r2.digest === beforeMigration.r2.digest,
    );

    // ── Phase 6: ambiguous and mismatched Owner fail safely ────────
    setPhase("identity-failures");
    const mismatchDb = await cloneDatabase(liveD1File, path.join(workspace, "mismatch.sqlite"));
    const mismatchEnv = hostedEnv(mismatchDb);
    const mismatch = await identity.linkHostedOwnerIdentity(mismatchEnv, {
      clerkUserId: "user_other",
      githubId: "9999",
      githubLogin: "not-owner",
    });
    check(
      "mismatched GitHub provider ID fails safely",
      !mismatch.ok && mismatch.reason === "owner_mismatch",
      JSON.stringify(mismatch),
    );

    const ambiguousDb = await cloneDatabase(liveD1File, path.join(workspace, "ambiguous.sqlite"));
    ambiguousDb.rawRun(
      "INSERT INTO users (id, email, password_hash, first_name, last_name, is_admin, disabled, created_at, updated_at, last_login_at) VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?, NULL)",
      "usr_second_admin",
      "second@synthetic.invalid",
      "synthetic",
      "Second",
      "Admin",
      NOW,
      NOW,
    );
    const beforeAmbiguous = await inventory(ambiguousDb, liveR2);
    const ambiguous = await identity.linkHostedOwnerIdentity(hostedEnv(ambiguousDb), {
      clerkUserId: OWNER_CLERK_USER_ID,
      githubId: OWNER_GITHUB_ID,
      githubLogin: RESERVED_NAME,
    });
    const afterAmbiguous = await inventory(ambiguousDb, liveR2);
    check(
      "ambiguous Owner (two admins) fails safely with no writes",
      !ambiguous.ok &&
        ambiguous.reason === "ambiguous_owner" &&
        beforeAmbiguous.tables.hosted_identities.digest ===
          afterAmbiguous.tables.hosted_identities.digest,
      JSON.stringify(ambiguous),
    );

    const openRegDb = await cloneDatabase(
      liveD1File,
      path.join(workspace, "registration-open.sqlite"),
    );
    const openReg = await identity.linkHostedOwnerIdentity(
      hostedEnv(openRegDb, { REGISTRATION_ENABLED: "true" }),
      {
        clerkUserId: "user_new",
        githubId: OWNER_GITHUB_ID,
        githubLogin: RESERVED_NAME,
      },
    );
    check(
      "open registration fails closed for Owner linking",
      !openReg.ok && openReg.reason === "registration_open",
      JSON.stringify(openReg),
    );

    const collisionDb = await cloneDatabase(liveD1File, path.join(workspace, "collision.sqlite"));
    collisionDb.rawRun("DELETE FROM hosted_identities");
    collisionDb.rawRun(
      "UPDATE hosted_reserved_names SET user_id = ? WHERE name = ?",
      "usr_member_active",
      RESERVED_NAME,
    );
    const collision = await identity.linkHostedOwnerIdentity(hostedEnv(collisionDb), {
      clerkUserId: OWNER_CLERK_USER_ID,
      githubId: OWNER_GITHUB_ID,
      githubLogin: RESERVED_NAME,
    });
    check(
      "reserved-name collision aborts without linking an identity",
      !collision.ok && collision.reason === "collision",
      JSON.stringify(collision),
    );

    // ── Phase 7: interrupted migration and recovery ────────────────
    setPhase("interrupted-migration");
    const interruptedFile = path.join(workspace, "interrupted.sqlite");
    copyFileSync(d1BackupFile, interruptedFile);
    const interruptedD1 = open(interruptedFile);
    for (const name of expansion) applyMigration(interruptedD1, name);
    finishExpansion(interruptedD1);
    // Crash inside a transaction: no partial rows survive.
    interruptedD1.rawRun("BEGIN");
    interruptedD1.rawRun(
      "INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      OWNER_LEGACY_ID,
      OWNER_CLERK_USER_ID,
      OWNER_GITHUB_ID,
      RESERVED_NAME,
      NOW,
      NOW,
    );
    interruptedD1.rawRun("ROLLBACK");
    check(
      "interrupted transaction rolls back with zero identity or reservation rows",
      (tableSnapshot(interruptedD1, "hosted_identities") ?? []).length === 0 &&
        (tableSnapshot(interruptedD1, "hosted_reserved_names") ?? []).length === 0,
    );
    const afterCrash = await identity.linkHostedOwnerIdentity(hostedEnv(interruptedD1), {
      clerkUserId: OWNER_CLERK_USER_ID,
      githubId: OWNER_GITHUB_ID,
      githubLogin: RESERVED_NAME,
    });
    check(
      "re-running migration after crash completes cleanly",
      afterCrash.ok && afterCrash.created === true,
      JSON.stringify(afterCrash),
    );

    // Partial non-transactional write: identity exists, reservation missing.
    const partialFile = path.join(workspace, "partial.sqlite");
    copyFileSync(d1BackupFile, partialFile);
    const partialD1 = open(partialFile);
    for (const name of expansion) applyMigration(partialD1, name);
    finishExpansion(partialD1);
    partialD1.rawRun(
      "INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      OWNER_LEGACY_ID,
      OWNER_CLERK_USER_ID,
      OWNER_GITHUB_ID,
      RESERVED_NAME,
      NOW,
      NOW,
    );
    const partialRecover = await identity.linkHostedOwnerIdentity(hostedEnv(partialD1), {
      clerkUserId: OWNER_CLERK_USER_ID,
      githubId: OWNER_GITHUB_ID,
      githubLogin: RESERVED_NAME,
    });
    check(
      "interrupted identity-only write is completed idempotently by re-run",
      partialRecover.ok &&
        partialRecover.created === false &&
        (tableSnapshot(partialD1, "hosted_reserved_names") ?? []).some(
          (r) => r.name === RESERVED_NAME && r.user_id === OWNER_LEGACY_ID,
        ),
      JSON.stringify(partialRecover),
    );

    // ── Phase 8: failed Worker release after schema expansion ──────
    setPhase("failed-release");
    const beforeRollback = await inventory(liveD1, liveR2);
    // A Worker rollback is a code/config promotion only: D1 and R2 stay intact.
    const rollbackEnv = hostedEnv(liveD1);
    const oldDeployConfig = deployment.resolveDeploymentConfig(rollbackEnv);
    const passwordAttempt = await auth.loginWithPassword(
      rollbackEnv,
      "owner@synthetic.invalid",
      "any-password",
    );
    const afterRollback = await inventory(liveD1, liveR2);
    check(
      "Simulated hosted rollback keeps registration and local login closed and leaves D1/R2 unchanged",
      oldDeployConfig.ok &&
        oldDeployConfig.config.mode === "hosted" &&
        !oldDeployConfig.config.registrationEnabled &&
        !deployment.localAuthAllowed(rollbackEnv) &&
        passwordAttempt.reason === "hosted_mode" &&
        compareInventories(beforeRollback, afterRollback).ok,
    );
    let oldCodeReadable = true;
    for (const query of oldReads) {
      try {
        liveD1.raw(query);
      } catch {
        oldCodeReadable = false;
      }
    }
    check(
      "failed release: previous Worker read queries still run against the expanded schema",
      oldCodeReadable,
    );

    // Independent data recovery from separate backups, without relying on
    // any Worker release or identity link.
    const recoveryD1 = await cloneDatabase(
      d1BackupFile,
      path.join(restoreDir, "recovery-d1.sqlite"),
    );
    const recoveryR2 = await restoreR2FromManifest(
      r2BackupManifest,
      path.join(restoreDir, "recovery-r2"),
    );
    const recoveryInv = await inventory(recoveryD1, recoveryR2);
    check(
      "data recovery from separate backups succeeds independently of application rollback",
      compareInventories(preInv, recoveryInv).ok &&
        recoveryInv.identity.identities.length === 0 &&
        recoveryInv.identity.reservedNames.length === 0,
    );
    // Forward-fix path: re-apply expansion + migration on the recovered copy.
    for (const name of expansion) applyMigration(recoveryD1, name);
    finishExpansion(recoveryD1);
    const recoveredRelink = await identity.linkHostedOwnerIdentity(hostedEnv(recoveryD1), {
      clerkUserId: OWNER_CLERK_USER_ID,
      githubId: OWNER_GITHUB_ID,
      githubLogin: RESERVED_NAME,
    });
    check(
      "forward fix after recovery restores hosted Owner link without data loss",
      recoveredRelink.ok &&
        recoveredRelink.userId === OWNER_LEGACY_ID &&
        compareInventories(afterSecond, await inventory(recoveryD1, recoveryR2), {
          allowedTableChanges: ["d1_migrations"],
        }).ok,
    );

    // ── Phase 9: newer writes preserved during recovery ────────────
    setPhase("newer-writes");
    const newerFileId = "fil_newer_write";
    const newerKey = `committed/${newerFileId}/s1.json`;
    liveD1.rawRun(
      `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, has_thumb, thumb_updated_at, created_at, updated_at, committed_key)
       VALUES (?, ?, ?, ?, 'notes', 1, 64, 0, 0, ?, ?, ?)`,
      newerFileId,
      OWNER_LEGACY_ID,
      "fld_nested",
      "Post-backup note",
      NOW + 1_000,
      NOW + 1_000,
      newerKey,
    );
    liveD1.rawRun(
      "UPDATE files SET version = version + 1, updated_at = ? WHERE id = ?",
      NOW + 2_000,
      "fil_canvas",
    );
    await liveR2.put(newerKey, Buffer.from("synthetic newer committed blob"));
    const newerShare = {
      token: "tok_newer_write",
      owner: OWNER_LEGACY_ID,
      target_type: "file",
      target_id: newerFileId,
      permission: "read",
      allow_download: 1,
      label: "Newer write",
      created_at: NOW + 3_000,
      expires_at: FUTURE,
      revoked_at: null,
      last_accessed_at: null,
    };
    insertRows(liveD1, "shares", [newerShare]);
    const newerInv = await inventory(liveD1, liveR2);
    check(
      "newer writes exist only in the live resource and not in the baseline backup",
      newerInv.tables.files.count === preInv.tables.files.count + 1 &&
        newerInv.r2.objectCount === preInv.r2.objectCount + 1 &&
        !(await inventory(recoveryD1, recoveryR2)).r2.objects.some((o) => o.key === newerKey),
    );
    // Simulate data damage in a scratch copy of the live state, then reconcile
    // the post-backup write journal onto an isolated restore (never erasing
    // live newer writes).
    const damagedFile = path.join(workspace, "damaged.sqlite");
    copyFileSync(liveD1File, damagedFile);
    const damagedD1 = open(damagedFile);
    damagedD1.rawRun("DELETE FROM files WHERE id = ?", "fil_canvas");
    check(
      "simulated data damage is confined to a disposable scratch copy",
      (tableSnapshot(damagedD1, "files") ?? []).length === newerInv.tables.files.count - 1 &&
        (await inventory(liveD1, liveR2)).tables.files.digest === newerInv.tables.files.digest,
    );
    const reconcileD1 = await cloneDatabase(
      d1BackupFile,
      path.join(restoreDir, "reconcile-d1.sqlite"),
    );
    const reconcileR2 = await restoreR2FromManifest(
      r2BackupManifest,
      path.join(restoreDir, "reconcile-r2"),
    );
    for (const name of expansion) applyMigration(reconcileD1, name);
    finishExpansion(reconcileD1);
    const reconcileRelink = await identity.linkHostedOwnerIdentity(hostedEnv(reconcileD1), {
      clerkUserId: OWNER_CLERK_USER_ID,
      githubId: OWNER_GITHUB_ID,
      githubLogin: RESERVED_NAME,
    });
    check(
      "isolated recovery re-applies the Owner binding via real migration logic",
      reconcileRelink.ok,
    );
    insertRows(reconcileD1, "shares", [newerShare]);
    reconcileD1.rawRun(
      `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, has_thumb, thumb_updated_at, created_at, updated_at, committed_key)
       VALUES (?, ?, ?, ?, 'notes', 1, 64, 0, 0, ?, ?, ?)`,
      newerFileId,
      OWNER_LEGACY_ID,
      "fld_nested",
      "Post-backup note",
      NOW + 1_000,
      NOW + 1_000,
      newerKey,
    );
    reconcileD1.rawRun(
      "UPDATE files SET version = 3, updated_at = ? WHERE id = ?",
      NOW + 2_000,
      "fil_canvas",
    );
    await reconcileR2.put(newerKey, (await liveR2.get(newerKey)).body);
    const reconciled = await inventory(reconcileD1, reconcileR2);
    check(
      "recovery into isolated resources preserves and reconciles newer writes",
      compareInventories(newerInv, reconciled, { allowedTableChanges: ["d1_migrations"] }).ok,
      `files ${reconciled.tables.files.count}, R2 ${reconciled.r2.objectCount}`,
    );
    check(
      "live newer writes remain intact after isolated recovery",
      (await inventory(liveD1, liveR2)).tables.files.digest === newerInv.tables.files.digest,
    );

    // ── Phase 10: account status and no auth fallback ──────────────
    setPhase("account-status");
    const statusD1 = clonedFrom(liveD1File, path.join(workspace, "status.sqlite"), open);
    // Hosted members carry verified Clerk/GitHub identity links.
    insertRows(statusD1, "hosted_identities", [
      {
        user_id: "usr_member_active",
        clerk_user_id: "user_MemberActive",
        github_id: "2403",
        github_login: "active-case",
        created_at: NOW,
        updated_at: NOW,
      },
      {
        user_id: "usr_member_suspend",
        clerk_user_id: "user_MemberSuspend",
        github_id: "2401",
        github_login: "suspend-case",
        created_at: NOW,
        updated_at: NOW,
      },
      {
        user_id: "usr_member_delete",
        clerk_user_id: "user_MemberDelete",
        github_id: "2402",
        github_login: "delete-case",
        created_at: NOW,
        updated_at: NOW,
      },
    ]);
    const statusEnv = hostedEnv(statusD1);
    check(
      "active Owner account passes hosted account check",
      await account.hostedAccountIsActive(statusEnv, OWNER_LEGACY_ID),
    );
    check(
      "active member account passes hosted account check",
      await account.hostedAccountIsActive(statusEnv, "usr_member_active"),
    );

    statusD1.rawRun("UPDATE users SET disabled = 1 WHERE id = ?", "usr_member_suspend");
    check(
      "suspended member fails hosted account check immediately",
      !(await account.hostedAccountIsActive(statusEnv, "usr_member_suspend")),
    );
    const suspendedInv = await inventory(statusD1, liveR2);
    check(
      "suspension withdraws member share access immediately",
      suspendedInv.expectedReads.find((r) => r.tokenLabel === "tok_suspended_member")?.readable ===
        false &&
        suspendedInv.expectedReads.filter((r) => r.readable).length ===
          newerInv.expectedReads.filter((r) => r.readable).length - 1,
    );

    const deletion = await account.requestHostedAccountDeletion(
      statusEnv,
      "usr_member_delete",
      NOW + 10_000,
    );
    const pendingState = await account.hostedAccountDeletion(statusEnv, "usr_member_delete");
    check(
      "pending deletion sets a 30-day recovery deadline and immediately blocks access",
      deletion.recoveryDeadline === deletion.requestedAt + RECOVERY_WINDOW_MS &&
        pendingState?.phase === "pending" &&
        !(await account.hostedAccountIsActive(statusEnv, "usr_member_delete")),
    );
    const pendingInv = await inventory(statusD1, liveR2);
    check(
      "pending deletion withdraws share access without deleting R2 objects",
      pendingInv.expectedReads.find((r) => r.tokenLabel === "tok_deletion_member")?.readable ===
        false &&
        pendingInv.expectedReads.filter((r) => r.readable).length ===
          suspendedInv.expectedReads.filter((r) => r.readable).length - 1 &&
        pendingInv.r2.digest === suspendedInv.r2.digest &&
        pendingInv.publications.count === 0,
    );
    await account.recoverHostedAccount(statusEnv, "usr_member_delete", deletion.recoveryDeadline);
    check(
      "same verified identity can recover at the inclusive deadline",
      (await account.hostedAccountIsActive(statusEnv, "usr_member_delete")) &&
        (await account.hostedAccountDeletion(statusEnv, "usr_member_delete")) === null,
    );
    const expiredRecovery = await account.requestHostedAccountDeletion(
      statusEnv,
      "usr_member_delete",
      NOW + 20_000,
    );
    let lateRecoveryBlocked = false;
    try {
      await account.recoverHostedAccount(
        statusEnv,
        "usr_member_delete",
        expiredRecovery.recoveryDeadline + 1,
      );
    } catch (error) {
      lateRecoveryBlocked = error?.message === "recovery_expired";
    }
    check("recovery after the exact deadline is refused", lateRecoveryBlocked);
    let ownerProtected = false;
    try {
      await account.requestHostedAccountDeletion(statusEnv, OWNER_LEGACY_ID, NOW + 30_000);
    } catch (error) {
      ownerProtected = error?.message === "owner_protected";
    }
    check("Owner cannot request self-deletion", ownerProtected);

    // No local auth fallback, new registrations or legacy edits in hosted mode.
    const postAuth = await auth.loginWithPassword(
      statusEnv,
      "member.suspend@synthetic.invalid",
      "any-password",
    );
    check(
      "hosted password login fails closed for suspended member",
      !postAuth.ok && postAuth.reason === "hosted_mode",
    );
    const invite = await auth.loginWithPassword(
      statusEnv,
      "owner@synthetic.invalid",
      "any-password",
    );
    check(
      "hosted password/invite endpoints cannot establish a session",
      !invite.ok && invite.reason === "hosted_mode",
    );
    check(
      "hosted registration remains closed",
      !(
        await identity.linkHostedOwnerIdentity(
          hostedEnv(statusD1, { REGISTRATION_ENABLED: "true" }),
          {
            clerkUserId: "user_stranger",
            githubId: "123456",
            githubLogin: "stranger",
          },
        )
      ).ok,
    );
    check(
      "no legacy write grants remain in any D1 resource",
      ["liveD1", "statusD1"].every((label) =>
        (tableSnapshot(label === "liveD1" ? liveD1 : statusD1, "shares") ?? []).every(
          (s) => s.permission === "read",
        ),
      ),
    );

    // ── Phase 11: evidence and go/no-go ────────────────────────────
    setPhase("evidence");
    const failed = checks.filter((c) => !c.pass);
    const rehearsedGates = [
      "Separate D1 and R2 backups restore into isolated resources with identical inventories",
      "Additive schema expansion is readable by the previous Worker without content changes",
      "Two Owner migration runs with registration closed produce no duplicate rows or objects",
      "IDs, ownership, versions, relationships, R2 keys and checksums match the baseline",
      "Valid direct and inherited links stay readable read-only; expired, revoked and Trash links stay closed",
      "No content becomes newly listed and no legacy write grants remain",
      "Ambiguous admins, mismatched GitHub ID, open registration and reserved-name collisions fail safely",
      "Interrupted migration rolls back or completes idempotently on re-run",
      "Worker rollback leaves D1/R2 untouched and data recovery works independently of the release",
      "Post-backup writes survive isolated restore and reconciliation",
      "Suspension and pending deletion withdraw access; recovery works at the inclusive deadline only",
      "Local password/invite fallback and legacy session cookies fail closed in hosted mode",
    ].map((item) => ({
      item,
      scope: "local rehearsal",
      status: failed.length === 0 ? "PASS" : "BLOCKED",
    }));
    const operatorGates = [
      "Confirm exact production Worker, domain, Clerk app, GitHub OAuth callback, D1 database and R2 bucket",
      "Record release version, bindings, config and site signing secret in a private change record",
      "Pause concurrent content writes, invites and scheduled purges during the consistent backup window",
      "Export production D1 and take an independent R2 backup with metadata; restore into isolated Cloudflare resources",
      "Produce a private inventory including original IDs, object keys, byte counts, checksums and live share statuses",
      "Independently verify the configured GitHub provider ID and Clerk subject before binding the sole admin",
      "Run the hosted HTTP/browser acceptance suite (T01, T09, T14, T17-T18) on a disposable hosted instance",
      "Complete Owner, anonymous visitor, self-hosted and account-isolation checks before opening registration",
    ].map((item) => ({ item, scope: "operator production gate", status: "PENDING" }));
    const goNoGo = [...rehearsedGates, ...operatorGates];

    const evidence = {
      issue: "satryaputra/notable#34",
      generatedAt: new Date().toISOString(),
      environment: {
        localOnly: true,
        networkDisabled: true,
        node: process.version,
        syntheticDomain: REHEARSAL_DOMAIN,
        syntheticOwnerGithubId: OWNER_GITHUB_ID,
        registrationEnabled: false,
        realSourceDigests: sourceHashes,
      },
      inventorySummary: {
        baseline: compactInventory(preInv),
        afterDoubleMigration: compactInventory(afterSecond),
        restoredBaseline: compactInventory(restoredInv),
        afterNewerWrites: compactInventory(newerInv),
        expectedShareReads: afterSecond.expectedReads,
      },
      comparisons: {
        backupRestore: baselineCompare,
        doubleMigration: doubleCompare,
        expectedReadsUnchanged:
          digestOf(
            preInv.expectedReads.map((r) => ({ tokenLabel: r.tokenLabel, readable: r.readable })),
          ) ===
          digestOf(
            afterSecond.expectedReads.map((r) => ({
              tokenLabel: r.tokenLabel,
              readable: r.readable,
            })),
          ),
      },
      checks,
      goNoGo,
      summary: {
        total: checks.length,
        passed: checks.length - failed.length,
        failed: failed.length,
      },
      limitations: [
        "No live Cloudflare D1/R2, Wrangler dev, Clerk or GitHub OAuth network calls; heavy HTTP/browser verification is coordinated separately.",
        "No real production data, credentials, backup contents or live share URLs are included.",
        "D1 is simulated with node:sqlite and R2 with a local fixture; migrate via Wrangler against disposable Cloudflare resources before production cutover.",
      ],
    };
    const evidenceText = JSON.stringify(evidence, null, 2);
    if (
      SENSITIVE_PATTERNS.some((pattern) => {
        pattern.lastIndex = 0;
        return pattern.test(evidenceText);
      })
    ) {
      throw new Error("sanitization check failed: sensitive pattern found in evidence");
    }
    check("sanitized evidence contains no credentials, tokens or real links", true);
    evidence.summary = {
      total: checks.length,
      passed: checks.length - failed.length,
      failed: checks.filter((c) => !c.pass).length,
    };
    const finalEvidence = JSON.stringify(evidence, null, 2);
    const finalMarkdown = renderEvidenceMarkdown(evidence);
    if (evidenceDir) {
      mkdirSync(evidenceDir, { recursive: true });
      writeFileSync(
        path.join(evidenceDir, "migration-rehearsal-evidence.json"),
        `${finalEvidence}\n`,
        "utf8",
      );
      writeFileSync(
        path.join(evidenceDir, "migration-rehearsal-evidence.md"),
        finalMarkdown,
        "utf8",
      );
      console.log(`Evidence: ${evidenceDir}`);
    }
    console.log(
      `\nMigration rehearsal: ${evidence.summary.passed}/${evidence.summary.total} checks passed`,
    );
    if (evidence.summary.failed > 0) {
      console.log("Failures:");
      for (const f of checks.filter((c) => !c.pass))
        console.log(`- [${f.phase}] ${f.name} (${f.detail})`);
      process.exitCode = 1;
    }
  } catch (error) {
    fail(
      error?.stack
        ? `${error.message}\n${error.stack.split(/\r?\n/).slice(1, 4).join(" | ")}`
        : error,
    );
    process.exitCode = 1;
  } finally {
    await cleanup();
  }
}

function clonedFrom(sourceFile, destFile, open) {
  copyFileSync(sourceFile, destFile);
  return open(destFile);
}

function expandChangesOnly(before, after, allowed) {
  return compareInventories(before, after, { allowedTableChanges: allowed }).ok;
}

function renderEvidenceMarkdown(evidence) {
  const lines = [
    "# Migration rehearsal — sanitized evidence (issue #34)",
    "",
    `- Generated: ${evidence.generatedAt}`,
    `- Mode: local-only, network disabled, synthetic D1/R2 fixtures, real Drizzle SQL and Worker migration logic`,
    `- Result: **${evidence.summary.passed}/${evidence.summary.total} checks passed**`,
    "",
    "## Environment (synthetic)",
    "",
    `- Hosted domain: \`${evidence.environment.syntheticDomain}\``,
    `- Owner GitHub provider ID: \`${evidence.environment.syntheticOwnerGithubId}\``,
    `- Registration: closed`,
    `- Node: ${evidence.environment.node}`,
    "",
    "## Inventory comparison",
    "",
    "| Snapshot | D1 tables | R2 objects | Identities | Reserved names | Publications | Missing R2 refs |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const [label, inv] of Object.entries({
    "Pre-migration baseline": evidence.inventorySummary.baseline,
    "Restored isolated baseline": evidence.inventorySummary.restoredBaseline,
    "After double migration": evidence.inventorySummary.afterDoubleMigration,
    "After newer writes": evidence.inventorySummary.afterNewerWrites,
  })) {
    lines.push(
      `| ${label} | ${Object.keys(inv.tables).length} | ${inv.r2ObjectCount} | ${inv.identityRowCount} | ${inv.reservedNameCount} | ${inv.publicationCount} | ${inv.missingReferences.length} |`,
    );
  }
  lines.push(
    "",
    `- Backup/restore inventory match: **${evidence.comparisons.backupRestore.ok ? "PASS" : "FAIL"}**`,
    `- Double-run inventory match (allowing identity/reservation rows only): **${evidence.comparisons.doubleMigration.ok ? "PASS" : "FAIL"}**`,
    `- Expected link read results unchanged (write permission downgraded only): **${evidence.comparisons.expectedReadsUnchanged ? "PASS" : "FAIL"}**`,
    "",
    "## Expected share link read results",
    "",
    "| Synthetic token label | Readable | Downloadable | Write grant |",
    "| --- | --- | --- | --- |",
  );
  for (const read of evidence.inventorySummary.expectedShareReads) {
    lines.push(
      `| \`${read.tokenLabel}\` | ${read.readable} | ${read.downloadable} | ${read.writePermission} |`,
    );
  }
  lines.push(
    "",
    "## Checks",
    "",
    "| Phase | Check | Result | Detail |",
    "| --- | --- | --- | --- |",
  );
  for (const c of evidence.checks) {
    lines.push(`| ${c.phase} | ${c.name} | ${c.pass ? "PASS" : "FAIL"} | ${c.detail || "—"} |`);
  }
  lines.push("", "## Go/no-go checklist", "", "### Local rehearsal gates", "");
  for (const entry of evidence.goNoGo.filter((g) => g.scope === "local rehearsal")) {
    lines.push(`- [${entry.status === "PASS" ? "x" : " "}] ${entry.item} — ${entry.status}`);
  }
  lines.push("", "### Operator production gates (pending private verification)", "");
  for (const entry of evidence.goNoGo.filter((g) => g.scope !== "local rehearsal")) {
    lines.push(`- [ ] ${entry.item} — ${entry.status}`);
  }
  lines.push("", "## Scope and limitations", "");
  for (const item of evidence.limitations) lines.push(`- ${item}`);
  lines.push("");
  return lines.join("\n");
}

await main();
