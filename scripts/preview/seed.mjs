#!/usr/bin/env node
// Offline synthetic hosted Owner initialization and workspace fixtures for
// per-PR preview D1/R2 (issue #62 prerequisite for OAuth validation).
//
// Node built-ins only. No Wrangler, no network, no live credentials, no env
// fallback. Exact preview resource names and explicitly trusted PR + Development
// Clerk subject + verified GitHub provider ID are required; production and
// loopback targets fail closed. Existing D1 rows and R2 objects are preserved:
// seeding runs once per isolated preview database/bucket and never re-seeds on
// redeploy.
//
// Small interface for subsequent provisioning:
//   previewResourceNames(prNumber) -> { host, databaseName, bucketName }
//   validateSeedInput(input)       -> validated trusted input
//   applyMigrations(db)            -> apply drizzle/*.sql to local node:sqlite
//   seedPreviewWorkspace({ db, bucket, ...input })
// `db` accepts node:sqlite DatabaseSync or a D1-like binding (`prepare().bind().run/all`).
// `bucket` accepts an R2-like object (`put`, `head`, `list`, `delete`).

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const DRIZZLE_DIR = path.resolve(import.meta.dirname, "../../drizzle");

export const PREVIEW_BASE_DOMAIN = "notable-preview.satryaputra.com";
export const PREVIEW_RESOURCE_PREFIX = "notable-preview-pr-";
export const DEVELOPMENT_CLERK_ISSUER_PATTERN =
  /^https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.clerk\.accounts\.dev$/;
export const OWNER_RESERVED_USERNAME = "satryaputra";
export const OWNER_USER_ID = "usr_preview_owner";

const PR_PATTERN = /^[1-9][0-9]*$/;
const CLERK_USER_ID_PATTERN = /^user_[A-Za-z0-9]+$/;
const GITHUB_ID_PATTERN = /^[1-9][0-9]*$/;

export class SeedError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SeedError";
    this.code = code;
  }
}

/** Exact stable preview host, D1 database name and R2 bucket name for one PR. */
export function previewResourceNames(prNumber) {
  const text = typeof prNumber === "number" && Number.isInteger(prNumber) ? String(prNumber) : "";
  if (!PR_PATTERN.test(text) || !Number.isSafeInteger(Number(text))) {
    throw new SeedError("INVALID_PR", "PR number must be a positive safe integer");
  }
  return Object.freeze({
    prNumber: Number(text),
    host: `pr-${text}.${PREVIEW_BASE_DOMAIN}`,
    databaseName: `${PREVIEW_RESOURCE_PREFIX}${text}`,
    bucketName: `${PREVIEW_RESOURCE_PREFIX}${text}`,
  });
}

/** Validate explicit trusted inputs; nothing is inferred from the environment. */
export function validateSeedInput(input = {}) {
  if (typeof input !== "object" || input === null) {
    throw new SeedError("INVALID_ARGS", "seed input is required");
  }
  const expectedNames = previewResourceNames(input.prNumber);
  if (input.expectedPrNumber !== expectedNames.prNumber) {
    throw new SeedError("UNTRUSTED_PR", "explicit trusted expected PR must match prNumber");
  }
  if (
    input.databaseName !== expectedNames.databaseName ||
    input.bucketName !== expectedNames.bucketName
  ) {
    throw new SeedError("INVALID_RESOURCE_NAME", "exact preview D1/R2 resource names are required");
  }
  if (input.host !== expectedNames.host) {
    throw new SeedError("INVALID_HOST", "exact stable preview host is required");
  }
  if (
    typeof input.clerkIssuer !== "string" ||
    !DEVELOPMENT_CLERK_ISSUER_PATTERN.test(input.clerkIssuer)
  ) {
    throw new SeedError("INVALID_CLERK_ISSUER", "explicit Development Clerk issuer is required");
  }
  if (typeof input.clerkUserId !== "string" || !CLERK_USER_ID_PATTERN.test(input.clerkUserId)) {
    throw new SeedError("INVALID_CLERK_USER_ID", "explicit Development Clerk subject is required");
  }
  if (typeof input.githubId !== "string" || !GITHUB_ID_PATTERN.test(input.githubId)) {
    throw new SeedError("INVALID_GITHUB_ID", "explicit numeric GitHub provider ID is required");
  }
  if (input.registrationEnabled !== false) {
    throw new SeedError(
      input.registrationEnabled === true ? "REGISTRATION_OPEN" : "INVALID_REGISTRATION",
      "preview Owner initialization requires closed registration",
    );
  }
  const now = input.now ?? Date.now();
  if (!Number.isSafeInteger(now) || now <= 0) {
    throw new SeedError("INVALID_TIMESTAMP", "now must be a positive epoch-ms integer");
  }
  return {
    ...expectedNames,
    clerkIssuer: input.clerkIssuer,
    clerkUserId: input.clerkUserId,
    githubId: input.githubId,
    registrationEnabled: false,
    now,
  };
}

function isSyncSqlite(db) {
  return db instanceof DatabaseSync;
}

function statement(db, sql, params = []) {
  const prepare = db?.prepare;
  if (typeof prepare !== "function") {
    throw new SeedError("INVALID_DB", "a node:sqlite or D1-like database is required");
  }
  const base = prepare.call(db, sql);
  if (typeof base.bind === "function") return base.bind(...params);
  return params.length > 0
    ? { run: () => base.run(...params), all: () => base.all(...params) }
    : base;
}

/** Accept both node:sqlite row arrays and D1's `{ success, results }` envelope. */
function rowsOf(result, sql) {
  if (Array.isArray(result)) return result;
  if (
    result &&
    typeof result === "object" &&
    result.success === true &&
    Array.isArray(result.results)
  ) {
    return result.results;
  }
  throw new SeedError("INVALID_DB_READ", `malformed or failed database read: ${sql}`);
}

async function execute(stmt, sql) {
  const result = await stmt.run();
  if (result && typeof result === "object" && result.success === false) {
    throw new SeedError("INVALID_DB_WRITE", `database write failed: ${sql}`);
  }
  return result;
}

async function all(db, sql, params = []) {
  return rowsOf(await statement(db, sql, params).all(), sql);
}

// 0013 seeds a singleton progress cursor on fresh installs; that bootstrap
// row is not user or workspace data and must not block first-time seeding.
const MIGRATION_BOOTSTRAP_EXCLUDE = Object.freeze({
  hosted_quota_reconcile_cursor:
    "WHERE NOT (id = 1 AND last_owner IS NULL AND last_file_id IS NULL)",
});

async function count(db, table, where = "") {
  const sql = `SELECT COUNT(*) AS total FROM "${table}" ${where}`.trim();
  const rows = await all(db, sql);
  if (rows.length !== 1) {
    throw new SeedError("INVALID_DB_READ", `malformed count for table "${table}"`);
  }
  const value = rows[0]?.total;
  if (typeof value !== "number" && typeof value !== "bigint" && typeof value !== "string") {
    throw new SeedError("INVALID_DB_READ", `malformed count for table "${table}"`);
  }
  const total = Number(value);
  if (!Number.isSafeInteger(total) || total < 0) {
    throw new SeedError("INVALID_DB_READ", `malformed count for table "${table}"`);
  }
  return total;
}

/** Every non-migration table in the applied schema, so no app table is skipped. */
async function appTables(db) {
  const rows = await all(
    db,
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('d1_migrations', '_cf_KV') ORDER BY name",
  );
  if (rows.length === 0) {
    throw new SeedError("INVALID_DB_READ", "no application tables found");
  }
  for (const row of rows) {
    if (typeof row?.name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(row.name)) {
      throw new SeedError("INVALID_DB_READ", "malformed application table name");
    }
  }
  return rows.map((row) => row.name);
}

function migrationFiles(dir = DRIZZLE_DIR) {
  return readdirSync(dir)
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

/** Apply the repository's real migrations to a disposable local node:sqlite DB. */
export function applyMigrations(db, dir = DRIZZLE_DIR) {
  if (typeof db?.exec !== "function") {
    throw new SeedError("INVALID_DB", "applyMigrations requires node:sqlite DatabaseSync.exec");
  }
  db.exec(
    "CREATE TABLE IF NOT EXISTS d1_migrations (name TEXT PRIMARY KEY NOT NULL, applied_at TEXT NOT NULL)",
  );
  for (const name of migrationFiles(dir)) {
    const source = readFileSync(path.join(dir, name), "utf8");
    for (const sql of statementsOf(source)) db.exec(sql);
    db.prepare("INSERT OR IGNORE INTO d1_migrations (name, applied_at) VALUES (?, ?)").run(
      name,
      "1970-01-01T00:00:00.000Z",
    );
  }
}

async function bucketListing(bucket, limit) {
  if (typeof bucket?.list !== "function") {
    throw new SeedError("INVALID_BUCKET", "bucket must expose list()");
  }
  const listed = await bucket.list({ limit });
  if (
    !listed ||
    typeof listed !== "object" ||
    !Array.isArray(listed.objects) ||
    (listed.truncated !== undefined && typeof listed.truncated !== "boolean")
  ) {
    throw new SeedError("INVALID_BUCKET", "bucket.list() must return R2-shaped { objects }");
  }
  if (listed.objects.length === 0 && listed.truncated === true) {
    throw new SeedError("INVALID_BUCKET", "ambiguous empty truncated bucket listing");
  }
  return listed;
}

// Only resume an interrupted first seed if every existing object matches the
// deterministic fixture. Never delete or overwrite objects from an earlier run.
async function resumableObjects(db, bucket, fixture) {
  const listed = await bucketListing(bucket, fixture.objects.length + 1);
  const totals = [];
  for (const table of await appTables(db)) {
    totals.push(await count(db, table, MIGRATION_BOOTSTRAP_EXCLUDE[table]));
  }
  if (totals.some((total) => total > 0)) return null;
  if (listed.truncated !== false)
    throw new SeedError("INVALID_BUCKET", "Incomplete R2 inventory on empty D1");
  const expected = new Map(fixture.objects);
  const retained = new Set();
  for (const { key, size } of listed.objects) {
    if (!expected.has(key) || retained.has(key)) return null;
    const body = bytesOf(expected.get(key));
    if (body.length !== size) return null;
    const existing = await bucket.get?.(key);
    if (!(existing?.body instanceof Uint8Array) || !Buffer.from(existing.body).equals(body))
      return null;
    retained.add(key);
  }
  return retained;
}

function fixtureStatements(db, fixture) {
  return Object.entries(fixture)
    .filter(([key]) => key !== "objects")
    .flatMap(([table, rows]) =>
      rows.map((row) => {
        const names = Object.keys(row);
        const sql = `INSERT INTO "${table}" (${names.map((name) => `"${name}"`).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`;
        return {
          sql,
          stmt: statement(
            db,
            sql,
            names.map((name) => row[name]),
          ),
        };
      }),
    );
}

/** Seed the isolated preview D1/R2 once, preserving all existing data. */
export async function seedPreviewWorkspace({ db, bucket, ...input } = {}) {
  const config = validateSeedInput(input);
  if (typeof bucket?.put !== "function") {
    throw new SeedError("INVALID_BUCKET", "an R2-like bucket with put() is required");
  }
  // Detect node:sqlite structurally without issuing an unawaited SELECT probe.
  const transactional = isSyncSqlite(db);
  if (!transactional && typeof db?.batch !== "function") {
    throw new SeedError("INVALID_DB", "a D1-like binding with batch() is required");
  }
  let appliedMigrations;
  try {
    appliedMigrations = await count(db, "d1_migrations");
  } catch (error) {
    if (error instanceof SeedError) throw error;
    if (/no such table/i.test(String(error?.message ?? error))) {
      throw new SeedError("NOT_MIGRATED", "D1 must be migrated with repository migrations first");
    }
    throw error;
  }
  if (appliedMigrations < migrationFiles().length) {
    throw new SeedError("NOT_MIGRATED", "D1 must be migrated with repository migrations first");
  }
  const fixture = buildPreviewFixture(config, config.now);
  const retained = await resumableObjects(db, bucket, fixture);
  if (!retained) {
    return {
      ok: true,
      seeded: false,
      reason: "already-seeded",
      prNumber: config.prNumber,
      databaseName: config.databaseName,
      bucketName: config.bucketName,
      host: config.host,
    };
  }

  // node:sqlite supports synchronous transactions; D1-like bindings commit all
  // rows atomically via batch(). Write only missing R2 objects first.
  if (transactional) db.exec("BEGIN");
  const writtenKeys = [];
  let commitAttempted = false;
  try {
    for (const [key, body] of fixture.objects) {
      if (retained.has(key)) continue;
      await bucket.put(key, body);
      writtenKeys.push(key);
    }
    const inserts = fixtureStatements(db, fixture);
    if (transactional) {
      for (const { sql, stmt } of inserts) await execute(stmt, sql);
      commitAttempted = true;
      db.exec("COMMIT");
    } else {
      commitAttempted = true;
      const results = await db.batch(inserts.map(({ stmt }) => stmt));
      if (
        !Array.isArray(results) ||
        results.length !== inserts.length ||
        !results.every((result) => result && typeof result === "object" && result.success === true)
      ) {
        throw new SeedError(
          "INVALID_DB_WRITE",
          "D1 batch did not report success for every statement",
        );
      }
    }
  } catch (error) {
    if (transactional) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // preserve the original error
      }
    }
    // Only a definite pre-commit sqlite rollback permits deleting our own R2
    // keys. A D1 batch error (or failed COMMIT) leaves the commit outcome
    // ambiguous, so preserve the written objects and fail closed.
    if (
      transactional &&
      !commitAttempted &&
      writtenKeys.length > 0 &&
      typeof bucket.delete === "function"
    ) {
      await bucket.delete(writtenKeys).catch(() => {});
    }
    throw error;
  }

  return {
    ok: true,
    seeded: true,
    prNumber: config.prNumber,
    databaseName: config.databaseName,
    bucketName: config.bucketName,
    host: config.host,
    ownerUserId: OWNER_USER_ID,
    folders: fixture.folders.length,
    files: fixture.files.length,
    objects: fixture.objects.length,
  };
}

// ── Synthetic fixture ────────────────────────────────────────────────
// Deterministic IDs, synthetic `.invalid` email, unusable hosted password
// hash and synthetic blobs. No real credentials, tokens, links or content.
const HOSTED_UNUSABLE_PASSWORD = "unusable-hosted-hash";
const SYNTHETIC_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const ATTACHMENT_ID = "att_diagram";
const NOTE_ATTACHMENT_KEY = `note-attachments/fil_formatted_note/${ATTACHMENT_ID}`;
const THUMB_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="160" viewBox="0 0 240 160" role="img" aria-label="Synthetic preview placeholder">',
  '<rect width="240" height="160" fill="#e2e8f0"/>',
  '<rect x="14" y="14" width="212" height="132" rx="10" fill="#ffffff" stroke="#334155" stroke-width="2"/>',
  '<rect x="14" y="14" width="212" height="36" rx="10" fill="#1e293b"/>',
  '<rect x="14" y="38" width="212" height="12" fill="#1e293b"/>',
  '<circle cx="34" cy="32" r="6" fill="#fbbf24"/>',
  '<rect x="50" y="28" width="88" height="8" rx="4" fill="#cbd5e1"/>',
  '<text x="32" y="82" font-family="sans-serif" font-size="18" font-weight="700" fill="#0f172a">SYNTHETIC</text>',
  '<text x="32" y="104" font-family="sans-serif" font-size="14" fill="#334155">preview thumbnail</text>',
  '<rect x="32" y="116" width="88" height="18" rx="9" fill="#c2410c"/>',
  '<text x="76" y="129" font-family="sans-serif" font-size="11" font-weight="700" fill="#ffffff" text-anchor="middle">SAMPLE</text>',
  "</svg>",
].join("");

function bytesOf(value) {
  return Buffer.isBuffer(value) ? value : Buffer.from(String(value), "utf8");
}

function buildPreviewFixture(config, ts) {
  const past = (ms) => ts - ms;
  const noteSource = [
    "# Synthetic Preview Note",
    "",
    "**Bold** and *italic* formatting for OAuth validation.",
    "",
    "- Nested folders",
    "- Embedded image",
    "",
    "```js",
    "const preview = true;",
    "```",
    "",
    `![diagram](/api/files/fil_formatted_note/attachments/${ATTACHMENT_ID})`,
    "",
  ].join("\n");
  const noteBlob = JSON.stringify({ kind: "notes", format: "markdown-v1", source: noteSource });
  const privateNoteBlob = JSON.stringify({
    kind: "notes",
    format: "markdown-v1",
    source: "# Private Note\n\nSynthetic private content.\n",
  });
  const whiteboardBlob = JSON.stringify({
    type: "excalidraw",
    version: 2,
    source: "synthetic-preview",
    elements: [{ id: "synthetic-rect", type: "rectangle", x: 10, y: 10, width: 80, height: 40 }],
    appState: {},
    files: {},
  });
  const diagramXml =
    '<mxfile host="Notable"><diagram id="synthetic-diagram" name="Diagram"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram></mxfile>';
  const diagramBlob = JSON.stringify({ kind: "drawio", xml: diagramXml });
  const siteManifest = JSON.stringify({
    kind: "static-site",
    version: 1,
    assets: ["index.html", "assets/style.css"],
  });
  const siteHtml =
    "<!doctype html><title>Synthetic preview site</title><link rel=stylesheet href=assets/style.css>";
  const siteCss = "body{color:#123456}";
  const uploadBody = "synthetic-upload-bytes\n";
  const trashedBlob = JSON.stringify({
    kind: "notes",
    format: "markdown-v1",
    source: "# Trashed Note\n\nSynthetic trashed content.\n",
  });

  const objects = [
    ["scenes/fil_formatted_note.json", noteBlob],
    ["committed/fil_formatted_note/s3.json", noteBlob],
    ["thumbs/fil_formatted_note.svg", THUMB_SVG],
    [NOTE_ATTACHMENT_KEY, SYNTHETIC_PNG],
    ["scenes/fil_private_note.json", privateNoteBlob],
    ["committed/fil_private_note/s1.json", privateNoteBlob],
    ["scenes/fil_whiteboard.json", whiteboardBlob],
    ["committed/fil_whiteboard/s2.json", whiteboardBlob],
    ["thumbs/fil_whiteboard.svg", THUMB_SVG],
    ["scenes/fil_diagram.json", diagramBlob],
    ["thumbs/fil_diagram.svg", THUMB_SVG],
    ["scenes/fil_site.json", siteManifest],
    ["thumbs/fil_site.svg", THUMB_SVG],
    ["static-sites/fil_site/index.html", siteHtml],
    ["static-sites/fil_site/assets/style.css", siteCss],
    ["scenes/fil_upload.json", uploadBody],
    ["scenes/fil_trashed_note.json", trashedBlob],
    ["thumbs/fil_trashed_note.svg", THUMB_SVG],
  ];
  const blobOf = (key) => bytesOf(objects.find(([candidate]) => candidate === key)?.[1] ?? "");
  const sizeOf = (key) => blobOf(key).length;

  const folders = [
    {
      id: "fld_preview_root",
      owner: OWNER_USER_ID,
      parent_id: null,
      name: "Preview Project",
      icon: "rocket",
      color: "orange",
      description: "Synthetic hosted preview workspace",
      status: "active",
      pinned_at: past(60_000),
      created_at: past(60_000),
      updated_at: past(50_000),
      deleted_at: null,
      trashed_via: null,
      starred_at: null,
    },
    {
      id: "fld_preview_nested",
      owner: OWNER_USER_ID,
      parent_id: "fld_preview_root",
      name: "Nested Design",
      icon: null,
      color: null,
      description: null,
      status: null,
      pinned_at: null,
      created_at: past(59_000),
      updated_at: past(49_000),
      deleted_at: null,
      trashed_via: null,
      starred_at: null,
    },
    {
      id: "fld_preview_deep",
      owner: OWNER_USER_ID,
      parent_id: "fld_preview_nested",
      name: "Deep Notes",
      icon: null,
      color: null,
      description: null,
      status: null,
      pinned_at: null,
      created_at: past(58_000),
      updated_at: past(48_000),
      deleted_at: null,
      trashed_via: null,
      starred_at: null,
    },
    {
      id: "fld_preview_trash",
      owner: OWNER_USER_ID,
      parent_id: "fld_preview_root",
      name: "Trashed Folder",
      icon: null,
      color: null,
      description: null,
      status: null,
      pinned_at: null,
      created_at: past(57_000),
      updated_at: past(47_000),
      deleted_at: past(4_000),
      trashed_via: null,
      starred_at: null,
    },
    {
      id: "fld_preview_trash_child",
      owner: OWNER_USER_ID,
      parent_id: "fld_preview_trash",
      name: "Trashed Child",
      icon: null,
      color: null,
      description: null,
      status: null,
      pinned_at: null,
      created_at: past(56_000),
      updated_at: past(46_000),
      deleted_at: past(4_000),
      trashed_via: "fld_preview_trash",
      starred_at: null,
    },
  ];

  const file = (row) => ({
    version: 1,
    has_thumb: 0,
    thumb_updated_at: 0,
    mime: null,
    committed_key: null,
    deleted_at: null,
    trashed_via: null,
    starred_at: null,
    created_at: past(55_000),
    updated_at: past(10_000),
    ...row,
    owner: OWNER_USER_ID,
  });
  const files = [
    file({
      id: "fil_formatted_note",
      folder_id: "fld_preview_deep",
      name: "Formatted Note",
      kind: "notes",
      version: 3,
      size_bytes: sizeOf("committed/fil_formatted_note/s3.json"),
      has_thumb: 1,
      thumb_updated_at: past(10_000),
      starred_at: past(9_000),
      committed_key: "committed/fil_formatted_note/s3.json",
    }),
    file({
      id: "fil_private_note",
      folder_id: "fld_preview_deep",
      name: "Private Note",
      kind: "notes",
      size_bytes: sizeOf("committed/fil_private_note/s1.json"),
      committed_key: "committed/fil_private_note/s1.json",
      updated_at: past(12_000),
    }),
    file({
      id: "fil_whiteboard",
      folder_id: "fld_preview_nested",
      name: "Whiteboard",
      kind: "excalidraw",
      version: 2,
      size_bytes: sizeOf("committed/fil_whiteboard/s2.json"),
      has_thumb: 1,
      thumb_updated_at: past(11_000),
      committed_key: "committed/fil_whiteboard/s2.json",
      updated_at: past(11_000),
    }),
    file({
      id: "fil_diagram",
      folder_id: "fld_preview_nested",
      name: "Diagram",
      kind: "drawio",
      size_bytes: sizeOf("scenes/fil_diagram.json"),
      has_thumb: 1,
      thumb_updated_at: past(12_000),
      updated_at: past(12_000),
    }),
    file({
      id: "fil_site",
      folder_id: "fld_preview_root",
      name: "HTML Site",
      kind: "static-site",
      size_bytes: sizeOf("scenes/fil_site.json"),
      has_thumb: 1,
      thumb_updated_at: past(13_000),
      starred_at: past(8_000),
      updated_at: past(13_000),
    }),
    file({
      id: "fil_upload",
      folder_id: "fld_preview_nested",
      name: "Sample Upload",
      kind: "file",
      size_bytes: sizeOf("scenes/fil_upload.json"),
      mime: "text/plain",
      updated_at: past(51_000),
    }),
    file({
      id: "fil_trashed_note",
      folder_id: "fld_preview_trash",
      name: "Trashed Note",
      kind: "notes",
      version: 2,
      size_bytes: sizeOf("scenes/fil_trashed_note.json"),
      has_thumb: 1,
      thumb_updated_at: past(20_000),
      deleted_at: past(4_000),
      trashed_via: "fld_preview_trash",
      updated_at: past(20_000),
    }),
  ];

  return {
    users: [
      {
        id: OWNER_USER_ID,
        email: "owner@preview.synthetic.invalid",
        password_hash: HOSTED_UNUSABLE_PASSWORD,
        first_name: "Synthetic",
        last_name: "Owner",
        is_admin: 1,
        disabled: 0,
        created_at: past(100_000),
        updated_at: past(100_000),
        last_login_at: null,
      },
    ],
    hosted_identities: [
      {
        user_id: OWNER_USER_ID,
        clerk_user_id: config.clerkUserId,
        github_id: config.githubId,
        github_login: OWNER_RESERVED_USERNAME,
        created_at: ts,
        updated_at: ts,
      },
    ],
    hosted_reserved_names: [
      { name: OWNER_RESERVED_USERNAME, user_id: OWNER_USER_ID, created_at: ts },
    ],
    folders,
    files,
    tags: [{ id: "tag_preview", owner: OWNER_USER_ID, name: "preview", created_at: past(45_000) }],
    taggings: [
      {
        tag_id: "tag_preview",
        target_type: "file",
        target_id: "fil_formatted_note",
        owner: OWNER_USER_ID,
        created_at: past(43_000),
      },
      {
        tag_id: "tag_preview",
        target_type: "folder",
        target_id: "fld_preview_root",
        owner: OWNER_USER_ID,
        created_at: past(41_000),
      },
    ],
    shares: [
      {
        token: "tok_synthetic_private_note_read",
        owner: OWNER_USER_ID,
        target_type: "file",
        target_id: "fil_private_note",
        permission: "read",
        allow_download: 0,
        label: "Synthetic private read-only share",
        created_at: past(30_000),
        expires_at: null,
        revoked_at: null,
        last_accessed_at: null,
      },
      {
        token: "tok_synthetic_diagram_revoked",
        owner: OWNER_USER_ID,
        target_type: "file",
        target_id: "fil_diagram",
        permission: "read",
        allow_download: 1,
        label: "Synthetic revoked share",
        created_at: past(28_000),
        expires_at: null,
        revoked_at: past(20_000),
        last_accessed_at: null,
      },
    ],
    hosted_publications: [
      {
        id: "pub_formatted_note",
        owner: OWNER_USER_ID,
        target_type: "file",
        target_id: "fil_formatted_note",
        slug: "formatted-note",
        allow_download: 1,
        source: "direct",
        public_pin: 1,
        public_position: 0,
        created_at: past(27_000),
        updated_at: past(27_000),
      },
      {
        id: "pub_whiteboard",
        owner: OWNER_USER_ID,
        target_type: "file",
        target_id: "fil_whiteboard",
        slug: "whiteboard",
        allow_download: 1,
        source: "direct",
        public_pin: null,
        public_position: 1,
        created_at: past(26_000),
        updated_at: past(26_000),
      },
      {
        id: "pub_site",
        owner: OWNER_USER_ID,
        target_type: "file",
        target_id: "fil_site",
        slug: "html-site",
        allow_download: 0,
        source: "direct",
        public_pin: null,
        public_position: 2,
        created_at: past(25_000),
        updated_at: past(25_000),
      },
    ],
    file_storage_bytes: [
      {
        file_id: "fil_formatted_note",
        thumb_bytes: sizeOf("thumbs/fil_formatted_note.svg"),
        attachment_bytes: sizeOf(NOTE_ATTACHMENT_KEY),
      },
      {
        file_id: "fil_whiteboard",
        thumb_bytes: sizeOf("thumbs/fil_whiteboard.svg"),
        attachment_bytes: 0,
      },
    ],
    objects,
  };
}
