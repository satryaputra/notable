import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  applyMigrations,
  OWNER_RESERVED_USERNAME,
  OWNER_USER_ID,
  PREVIEW_BASE_DOMAIN,
  previewResourceNames,
  SeedError,
  seedPreviewWorkspace,
  validateSeedInput,
} from "./seed.mjs";

const DRIZZLE_DIR = path.resolve(import.meta.dirname, "../../drizzle");

function createMigratedDb() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  applyMigrations(db);
  return db;
}

function rows(db, sql) {
  return db
    .prepare(sql)
    .all()
    .map((row) => ({ ...row }));
}

async function bucketText(bucket, key) {
  const object = await bucket.get(key);
  return object ? await object.text() : null;
}

function createFakeBucket() {
  const objects = new Map();
  return {
    objects,
    async put(key, value) {
      const bytes =
        value instanceof Uint8Array ? new Uint8Array(value) : Buffer.from(String(value));
      objects.set(key, bytes);
    },
    async head(key) {
      const bytes = objects.get(key);
      return bytes ? { key, size: bytes.length } : null;
    },
    async get(key) {
      const bytes = objects.get(key);
      return bytes
        ? { key, body: bytes, size: bytes.length, text: async () => bytes.toString("utf8") }
        : null;
    },
    async list({ prefix = "" } = {}) {
      const keys = [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
      return {
        objects: keys.map((key) => ({ key, size: objects.get(key).length })),
        truncated: false,
      };
    },
    async delete(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
    },
  };
}

const PR = 62;
const DEV_CLERK_ISSUER = "https://preview-dev.clerk.accounts.dev";
const CLERK_SUBJECT = "user_2previewDevOwner123456";
const GITHUB_ID = "9001";

function validInput(overrides = {}) {
  const names = previewResourceNames(PR);
  return {
    prNumber: PR,
    expectedPrNumber: PR,
    host: names.host,
    databaseName: names.databaseName,
    bucketName: names.bucketName,
    clerkIssuer: DEV_CLERK_ISSUER,
    clerkUserId: CLERK_SUBJECT,
    githubId: GITHUB_ID,
    registrationEnabled: false,
    ...overrides,
  };
}

function expectSeedError(code, fn) {
  assert.throws(fn, (error) => error instanceof SeedError && error.code === code);
}

describe("preview resource names", () => {
  it("derives exact stable preview host, D1 database and R2 bucket names for a PR", () => {
    assert.deepEqual(previewResourceNames(PR), {
      prNumber: PR,
      host: `pr-${PR}.${PREVIEW_BASE_DOMAIN}`,
      databaseName: `notable-preview-pr-${PR}`,
      bucketName: `notable-preview-pr-${PR}`,
    });
  });

  it("rejects invalid PR numbers", () => {
    for (const pr of [0, -1, 1.5, "62", Number.MAX_SAFE_INTEGER + 1, undefined]) {
      expectSeedError("INVALID_PR", () => previewResourceNames(pr));
    }
  });
});

describe("seed input guard", () => {
  it("accepts explicit trusted PR and Development Clerk subject + GitHub id", () => {
    const validated = validateSeedInput(validInput());
    assert.equal(validated.prNumber, PR);
    assert.equal(validated.host, `pr-${PR}.${PREVIEW_BASE_DOMAIN}`);
    assert.equal(validated.databaseName, `notable-preview-pr-${PR}`);
    assert.equal(validated.bucketName, `notable-preview-pr-${PR}`);
    assert.equal(validated.clerkUserId, CLERK_SUBJECT);
    assert.equal(validated.githubId, GITHUB_ID);
  });

  it("requires an explicit expected PR that matches", () => {
    expectSeedError("UNTRUSTED_PR", () => validateSeedInput(validInput({ expectedPrNumber: 63 })));
    expectSeedError("UNTRUSTED_PR", () =>
      validateSeedInput(validInput({ expectedPrNumber: undefined })),
    );
  });

  it("guards exact preview database and bucket names with no production or localhost fallback", () => {
    const names = previewResourceNames(PR);
    for (const databaseName of [
      "notable",
      "notable-hosted-local",
      "notable-preview",
      "notable-preview-pr-63",
      "notable-preview-pr-62-local",
      "localhost",
      "",
      undefined,
    ]) {
      expectSeedError("INVALID_RESOURCE_NAME", () =>
        validateSeedInput(validInput({ databaseName })),
      );
    }
    for (const bucketName of ["notable", "notable-hosted-local", "notable-preview-pr-63", ""]) {
      expectSeedError("INVALID_RESOURCE_NAME", () => validateSeedInput(validInput({ bucketName })));
    }
    for (const host of [
      "notable.satryaputra.com",
      `pr-${PR}.notable.satryaputra.com`,
      "localhost:5113",
      `pr-${PR}.localhost`,
      `pr-63.${PREVIEW_BASE_DOMAIN}`,
      "",
      undefined,
    ]) {
      expectSeedError("INVALID_HOST", () => validateSeedInput(validInput({ host })));
    }
    assert.equal(names.databaseName, names.bucketName);
  });

  it("requires a Development Clerk issuer and refuses production or loopback issuers", () => {
    for (const clerkIssuer of [
      "https://notable.clerk.com",
      "https://clerk.satryaputra.com",
      "http://localhost:5113",
      "http://127.0.0.1:3000",
      "https://preview-dev.clerk.accounts.dev/",
      "",
      undefined,
    ]) {
      expectSeedError("INVALID_CLERK_ISSUER", () => validateSeedInput(validInput({ clerkIssuer })));
    }
  });

  it("requires an explicit Clerk subject and numeric GitHub provider ID", () => {
    for (const clerkUserId of [
      "user_",
      "user_test user",
      "satryaputra",
      "user_123!",
      "",
      undefined,
    ]) {
      expectSeedError("INVALID_CLERK_USER_ID", () =>
        validateSeedInput(validInput({ clerkUserId })),
      );
    }
    for (const githubId of ["", "0", "-9001", "9001.0", "satryaputra", 9001, undefined]) {
      expectSeedError("INVALID_GITHUB_ID", () => validateSeedInput(validInput({ githubId })));
    }
  });

  it("requires closed registration Owner invariant", () => {
    expectSeedError("REGISTRATION_OPEN", () =>
      validateSeedInput(validInput({ registrationEnabled: true })),
    );
    expectSeedError("INVALID_REGISTRATION", () =>
      validateSeedInput(validInput({ registrationEnabled: undefined })),
    );
  });
});

describe("synthetic preview seeding on real migrations and fake R2", () => {
  it("applies every repository migration to local node:sqlite", () => {
    const db = createMigratedDb();
    const migrations = readdirSync(DRIZZLE_DIR)
      .filter((name) => name.endsWith(".sql"))
      .sort();
    const applied = rows(db, "SELECT name FROM d1_migrations ORDER BY name").map((r) => r.name);
    assert.deepEqual(applied, migrations);
    assert.deepEqual(rows(db, "PRAGMA foreign_key_check"), []);
    db.close();
  });

  it("initializes the synthetic hosted Owner with linked development identity and reserved name", async () => {
    const db = createMigratedDb();
    const bucket = createFakeBucket();
    try {
      const result = await seedPreviewWorkspace({
        db,
        bucket,
        ...validInput(),
        now: 1_770_000_000_000,
      });
      assert.equal(result.ok, true);
      assert.equal(result.seeded, true);
      assert.equal(result.ownerUserId, OWNER_USER_ID);

      const users = rows(db, "SELECT * FROM users");
      assert.equal(users.length, 1);
      assert.equal(users[0].id, OWNER_USER_ID);
      assert.equal(users[0].is_admin, 1);
      assert.equal(users[0].disabled, 0);
      assert.equal(users[0].password_hash, "unusable-hosted-hash");
      assert.match(users[0].email, /\.invalid$/);

      const identities = rows(db, "SELECT * FROM hosted_identities");
      assert.equal(identities.length, 1);
      assert.equal(identities[0].user_id, OWNER_USER_ID);
      assert.equal(identities[0].clerk_user_id, CLERK_SUBJECT);
      assert.equal(identities[0].github_id, GITHUB_ID);
      assert.equal(identities[0].github_login, OWNER_RESERVED_USERNAME);

      const reserved = rows(db, "SELECT * FROM hosted_reserved_names");
      assert.deepEqual(reserved, [
        { name: OWNER_RESERVED_USERNAME, user_id: OWNER_USER_ID, created_at: 1_770_000_000_000 },
      ]);
      assert.deepEqual(rows(db, "SELECT * FROM hosted_usernames"), []);
      assert.deepEqual(rows(db, "PRAGMA foreign_key_check"), []);
    } finally {
      db.close();
    }
  });

  it("includes nested folders, formatted note, public/private, whiteboard, diagram, site, attachment, share and trash", async () => {
    const db = createMigratedDb();
    const bucket = createFakeBucket();
    try {
      const result = await seedPreviewWorkspace({
        db,
        bucket,
        ...validInput(),
        now: 1_770_000_000_000,
      });
      assert.equal(result.seeded, true);

      const folders = rows(db, "SELECT * FROM folders ORDER BY id");
      assert.equal(folders.length, 5);
      const byFolder = Object.fromEntries(folders.map((f) => [f.id, f]));
      assert.equal(byFolder.fld_preview_root.parent_id, null);
      assert.equal(byFolder.fld_preview_nested.parent_id, "fld_preview_root");
      assert.equal(byFolder.fld_preview_deep.parent_id, "fld_preview_nested");
      assert.equal(byFolder.fld_preview_root.icon, "rocket");
      assert.equal(byFolder.fld_preview_root.color, "orange");
      assert.equal(byFolder.fld_preview_root.status, "active");
      assert.equal(byFolder.fld_preview_root.pinned_at, 1_770_000_000_000 - 60_000);
      assert.equal(byFolder.fld_preview_trash.parent_id, "fld_preview_root");
      assert.equal(byFolder.fld_preview_trash.deleted_at, 1_770_000_000_000 - 4_000);
      assert.equal(byFolder.fld_preview_trash.trashed_via, null);
      assert.equal(byFolder.fld_preview_trash_child.parent_id, "fld_preview_trash");
      assert.equal(byFolder.fld_preview_trash_child.trashed_via, "fld_preview_trash");

      const files = rows(db, "SELECT * FROM files ORDER BY id");
      const byFile = Object.fromEntries(files.map((f) => [f.id, f]));
      assert.equal(files.length, 7);
      assert.equal(byFile.fil_formatted_note.kind, "notes");
      assert.equal(byFile.fil_formatted_note.folder_id, "fld_preview_deep");
      assert.equal(byFile.fil_formatted_note.committed_key, "committed/fil_formatted_note/s3.json");
      assert.equal(byFile.fil_private_note.kind, "notes");
      assert.equal(byFile.fil_whiteboard.kind, "excalidraw");
      assert.equal(byFile.fil_diagram.kind, "drawio");
      assert.equal(byFile.fil_site.kind, "static-site");
      assert.equal(byFile.fil_upload.kind, "file");
      assert.equal(byFile.fil_upload.mime, "text/plain");
      assert.equal(byFile.fil_trashed_note.deleted_at, 1_770_000_000_000 - 4_000);
      assert.equal(byFile.fil_trashed_note.trashed_via, "fld_preview_trash");
      assert.ok(files.every((f) => f.owner === OWNER_USER_ID && f.size_bytes > 0));

      const noteBlob = JSON.parse(
        await bucketText(bucket, byFile.fil_formatted_note.committed_key),
      );
      assert.match(noteBlob.source, /^# /);
      assert.match(noteBlob.source, /\*\*/);
      assert.match(noteBlob.source, /```/);
      assert.match(noteBlob.source, /\/api\/files\/fil_formatted_note\/attachments\/att_diagram/);
      assert.deepEqual(
        noteBlob,
        JSON.parse(await bucketText(bucket, "scenes/fil_formatted_note.json")),
      );

      const publications = rows(db, "SELECT * FROM hosted_publications ORDER BY slug");
      assert.deepEqual(
        publications.map((p) => p.slug),
        ["formatted-note", "html-site", "whiteboard"],
      );
      assert.ok(publications.every((p) => p.owner === OWNER_USER_ID && p.source === "direct"));
      const publishedTargets = new Set(publications.map((p) => `${p.target_type}:${p.target_id}`));
      assert.ok(publishedTargets.has("file:fil_formatted_note"));
      assert.ok(publishedTargets.has("file:fil_whiteboard"));
      assert.ok(publishedTargets.has("file:fil_site"));
      assert.ok(!publishedTargets.has("file:fil_private_note"));

      const shares = rows(db, "SELECT * FROM shares ORDER BY token");
      const active = shares.filter((s) => s.expires_at == null && s.revoked_at == null);
      assert.equal(active.length, 1);
      assert.equal(active[0].target_type, "file");
      assert.equal(active[0].target_id, "fil_private_note");
      assert.equal(active[0].permission, "read");
      assert.equal(active[0].allow_download, 0);
      assert.ok(active.every((s) => !publishedTargets.has(`${s.target_type}:${s.target_id}`)));
      assert.equal(shares.filter((s) => s.revoked_at != null).length, 1);

      const whiteboard = JSON.parse(await bucketText(bucket, "scenes/fil_whiteboard.json"));
      assert.ok(Array.isArray(whiteboard.elements));
      const diagram = await bucketText(bucket, "scenes/fil_diagram.json");
      assert.match(diagram, /<mxfile/);
      assert.match(diagram, /<mxGraphModel/);
      const siteManifest = JSON.parse(await bucketText(bucket, "scenes/fil_site.json"));
      assert.deepEqual(siteManifest.assets, ["index.html", "assets/style.css"]);
      assert.ok(
        (await bucketText(bucket, "static-sites/fil_site/index.html")).includes("<!doctype html>"),
      );
      assert.ok(
        (await bucketText(bucket, "static-sites/fil_site/assets/style.css")).includes("color"),
      );
      assert.ok((await bucket.get("note-attachments/fil_formatted_note/att_diagram")).size > 0);
      assert.equal(await bucketText(bucket, "scenes/fil_upload.json"), "synthetic-upload-bytes\n");

      for (const file of files.filter((f) => f.has_thumb === 1)) {
        const thumb = await bucketText(bucket, `thumbs/${file.id}.svg`);
        assert.ok(thumb?.includes("<svg"), `missing thumb for ${file.id}`);
      }
      const storage = rows(db, "SELECT * FROM file_storage_bytes ORDER BY file_id");
      assert.ok(storage.length >= 2);
      for (const row of storage) {
        if (row.thumb_bytes != null) {
          assert.equal(row.thumb_bytes, (await bucket.get(`thumbs/${row.file_id}.svg`)).size);
        }
        if (row.attachment_bytes > 0) {
          assert.equal(
            row.attachment_bytes,
            (await bucket.get("note-attachments/fil_formatted_note/att_diagram")).size,
          );
        }
      }
      assert.deepEqual(rows(db, "PRAGMA foreign_key_check"), []);
      assert.ok(result.objects >= 15);
    } finally {
      db.close();
    }
  });

  it("stores visible self-contained SVG thumbnails with exact byte accounting", async () => {
    const db = createMigratedDb();
    const bucket = createFakeBucket();
    try {
      const result = await seedPreviewWorkspace({
        db,
        bucket,
        ...validInput(),
        now: 1_770_000_000_000,
      });
      assert.equal(result.seeded, true);
      const thumbs = [...bucket.objects.keys()].filter((key) => /^thumbs\/[^/]+\.svg$/.test(key));
      assert.equal(thumbs.length, 5);
      for (const key of thumbs) {
        const svg = await bucketText(bucket, key);
        assert.match(svg, /^<svg\b/);
        assert.match(svg, /\bviewBox="0 0 \d+ \d+"/);
        assert.match(svg, /<rect\b[^>]*\bfill="#[0-9a-f]{6}"/i);
        assert.match(svg, /<text\b[^>]*\bx="-?\d+"[^>]*\by="-?\d+"[^>]*\bfill="#[0-9a-f]{6}"/i);
        assert.doesNotMatch(svg, /\b(?:href|xlink:href|src)\s*=|url\(|<script|@import/i);
        assert.equal((await bucket.get(key)).size, Buffer.byteLength(svg, "utf8"));
      }
      const storage = rows(db, "SELECT * FROM file_storage_bytes ORDER BY file_id");
      for (const row of storage.filter((r) => r.thumb_bytes != null)) {
        assert.ok(row.thumb_bytes > 0);
        assert.equal(
          row.thumb_bytes,
          Buffer.byteLength(await bucketText(bucket, `thumbs/${row.file_id}.svg`), "utf8"),
        );
      }
    } finally {
      db.close();
    }
  });
});

describe("preserve existing data and never re-seed on redeploy", () => {
  it("resumes only an exact interrupted synthetic upload and never rewrites its objects", async () => {
    const source = createMigratedDb(),
      db = createMigratedDb(),
      bucket = createFakeBucket();
    try {
      await seedPreviewWorkspace({ db: source, bucket, ...validInput() });
      const original = new Map(bucket.objects);
      const [key, body] = original.entries().next().value;
      bucket.objects.clear();
      bucket.objects.set(key, Buffer.alloc(body.length, 42));
      assert.equal((await seedPreviewWorkspace({ db, bucket, ...validInput() })).seeded, false);
      assert.equal(bucket.objects.size, 1);
      bucket.objects.set(key, body);
      const put = bucket.put;
      bucket.put = async (k, b) => {
        assert.notEqual(k, key);
        await put(k, b);
      };
      assert.equal((await seedPreviewWorkspace({ db, bucket, ...validInput() })).seeded, true);
      assert.deepEqual(bucket.objects, original);
      assert.equal(await countRows(db, "users"), 1);
    } finally {
      source.close();
      db.close();
    }
  });
  it("is idempotent on a second run against the same D1 and R2", async () => {
    const db = createMigratedDb();
    const bucket = createFakeBucket();
    try {
      const input = validInput({ now: 1_770_000_000_000 });
      const first = await seedPreviewWorkspace({ db, bucket, ...input });
      const tables = [
        "users",
        "hosted_identities",
        "hosted_reserved_names",
        "folders",
        "files",
        "shares",
        "hosted_publications",
      ];
      const beforeRows = tables.map((table) => rows(db, `SELECT * FROM "${table}" ORDER BY 1`));
      const beforeObjects = [...bucket.objects.entries()].sort();

      const second = await seedPreviewWorkspace({ db, bucket, ...input, now: 1_770_000_100_000 });
      assert.equal(second.ok, true);
      assert.equal(second.seeded, false);
      assert.equal(second.reason, "already-seeded");
      const afterRows = tables.map((table) => rows(db, `SELECT * FROM "${table}" ORDER BY 1`));
      assert.deepEqual(afterRows, beforeRows);
      assert.deepEqual([...bucket.objects.entries()].sort(), beforeObjects);
      assert.equal(first.seeded, true);
    } finally {
      db.close();
    }
  });

  it("does not write to D1 or R2 when D1 already has data", async () => {
    const db = createMigratedDb();
    const bucket = createFakeBucket();
    try {
      db.prepare(
        "INSERT INTO users (id, email, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      ).run("usr_existing", "existing@preview.synthetic.invalid", "unusable", 1, 1);
      const result = await seedPreviewWorkspace({ db, bucket, ...validInput() });
      assert.equal(result.seeded, false);
      assert.equal(result.reason, "already-seeded");
      assert.deepEqual(rows(db, "SELECT id FROM users"), [{ id: "usr_existing" }]);
      assert.equal(bucket.objects.size, 0);
    } finally {
      db.close();
    }
  });

  it("does not write to D1 or overwrite R2 when the bucket already has objects", async () => {
    const db = createMigratedDb();
    const bucket = createFakeBucket();
    try {
      await bucket.put("scenes/existing.json", "keep-me");
      const result = await seedPreviewWorkspace({ db, bucket, ...validInput() });
      assert.equal(result.seeded, false);
      assert.equal(result.reason, "already-seeded");
      assert.equal(await countRows(db, "users"), 0);
      assert.equal(await countRows(db, "files"), 0);
      assert.deepEqual([...bucket.objects.keys()], ["scenes/existing.json"]);
      assert.equal(await bucketText(bucket, "scenes/existing.json"), "keep-me");
    } finally {
      db.close();
    }
  });

  it("fails closed before any writes on invalid input or unmigrated D1", async () => {
    const db = createMigratedDb();
    const bucket = createFakeBucket();
    try {
      await assert.rejects(
        seedPreviewWorkspace({ db, bucket, ...validInput({ databaseName: "notable" }) }),
        (error) => error instanceof SeedError && error.code === "INVALID_RESOURCE_NAME",
      );
      assert.equal(await countRows(db, "users"), 0);
      assert.equal(bucket.objects.size, 0);

      const unmigrated = new DatabaseSync(":memory:");
      try {
        await assert.rejects(
          seedPreviewWorkspace({ db: unmigrated, bucket, ...validInput() }),
          (error) => error instanceof SeedError && error.code === "NOT_MIGRATED",
        );
      } finally {
        unmigrated.close();
      }
      assert.equal(bucket.objects.size, 0);
    } finally {
      db.close();
    }
  });

  it("rolls back D1 and only removes its own R2 keys if a bucket write fails", async () => {
    const db = createMigratedDb();
    const bucket = createFakeBucket();
    const originalPut = bucket.put;
    bucket.put = async (key, value) => {
      if (key === "static-sites/fil_site/index.html") throw new Error("simulated R2 failure");
      return originalPut(key, value);
    };
    try {
      await assert.rejects(
        seedPreviewWorkspace({ db, bucket, ...validInput() }),
        /simulated R2 failure/,
      );
      assert.equal(await countRows(db, "users"), 0);
      assert.equal(await countRows(db, "files"), 0);
      assert.equal(bucket.objects.size, 0);

      bucket.put = originalPut;
      const retry = await seedPreviewWorkspace({ db, bucket, ...validInput() });
      assert.equal(retry.seeded, true);
      assert.ok(bucket.objects.size >= 15);
    } finally {
      db.close();
    }
  });
});

describe("realistic D1-shaped binding", () => {
  function createD1Fake(db, { allOverride, batchHook } = {}) {
    let pending = 0;
    const prepareCalls = [];
    const batchCalls = [];
    let directWrites = 0;

    function execute(sql, params, kind) {
      if (pending > 0) throw new Error("D1 query started while another query is unawaited");
      if (kind === "run" && allOverride === undefined) directWrites++;
      pending++;
      return Promise.resolve().then(() => {
        try {
          const override = allOverride?.(sql);
          if (override !== undefined) return override;
          const stmt = db.prepare(sql);
          if (kind === "all") {
            const results = stmt.all(...params).map((row) => ({ ...row }));
            return { success: true, results, meta: { changes: 0, duration: 0 } };
          }
          const info = stmt.run(...params);
          return { success: true, meta: { changes: Number(info.changes), duration: 0 } };
        } finally {
          pending--;
        }
      });
    }

    const binding = {
      prepare(sql) {
        prepareCalls.push(sql);
        let params = [];
        const statement = {
          bind(...next) {
            params = next;
            return statement;
          },
          run: () => execute(sql, params, "run"),
          all: () => execute(sql, params, "all"),
        };
        return statement;
      },
      async batch(statements) {
        if (pending > 0) throw new Error("D1 batch started while a query is unawaited");
        batchCalls.push(statements.length);
        if (batchHook) return batchHook(statements);
        db.exec("BEGIN");
        try {
          const results = [];
          for (const statement of statements) results.push(await statement.all());
          db.exec("COMMIT");
          return results;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
      exec: async (query) => {
        db.exec(query);
        return { count: 1, duration: 0 };
      },
    };
    return {
      binding,
      prepareCalls,
      batchCalls,
      get directWrites() {
        return directWrites;
      },
    };
  }

  function appTables(db) {
    return db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'd1_migrations' ORDER BY name",
      )
      .all()
      .map((row) => row.name);
  }

  const PROBE_VALUES = { phase: "pending", target_type: "file", source: "direct" };

  function insertProbeRow(db, table) {
    if (table === "hosted_quota_reconcile_cursor") {
      db.prepare('UPDATE "hosted_quota_reconcile_cursor" SET last_owner = ? WHERE id = 1').run(
        "probe",
      );
      return;
    }
    db.exec("PRAGMA foreign_keys = OFF");
    try {
      const columns = db.prepare(`PRAGMA table_info("${table}")`).all();
      const values = columns.map((column) => {
        const isIntegerPk = column.pk > 0 && /INT/i.test(column.type);
        if (isIntegerPk) return undefined;
        if (!column.notnull) return null;
        if (column.name in PROBE_VALUES) return PROBE_VALUES[column.name];
        return /INT/i.test(column.type) ? 0 : "probe";
      });
      const names = columns
        .filter((_, index) => values[index] !== undefined)
        .map((c) => `"${c.name}"`);
      const args = values.filter((value) => value !== undefined);
      db.prepare(
        `INSERT INTO "${table}" (${names.join(", ")}) VALUES (${args.map(() => "?").join(", ")})`,
      ).run(...args);
    } finally {
      db.exec("PRAGMA foreign_keys = ON");
    }
  }

  it("skips the reserved D1 _cf_KV table when checking for existing user data", async () => {
    const db = createMigratedDb();
    try {
      db.exec("CREATE TABLE _cf_KV (k TEXT); INSERT INTO _cf_KV VALUES ('internal')");
      const d1 = createD1Fake(db);
      const result = await seedPreviewWorkspace({
        db: d1.binding,
        bucket: createFakeBucket(),
        ...validInput(),
      });
      assert.equal(result.seeded, true);
      assert.ok(!d1.prepareCalls.some((sql) => /FROM "_cf_KV"/i.test(sql)));
    } finally {
      db.close();
    }
  });

  it("writes all rows in one atomic batch without an unawaited SELECT probe", async () => {
    const db = createMigratedDb();
    const bucket = createFakeBucket();
    const d1 = createD1Fake(db);
    try {
      const result = await seedPreviewWorkspace({ db: d1.binding, bucket, ...validInput() });
      assert.equal(result.seeded, true);
      assert.equal(result.ownerUserId, OWNER_USER_ID);
      assert.equal(d1.batchCalls.length, 1);
      assert.ok(d1.batchCalls[0] > 20);
      assert.equal(d1.directWrites, 0);
      assert.ok(!d1.prepareCalls.some((sql) => /^SELECT 1\b/i.test(sql)));
      assert.deepEqual(rows(db, "SELECT id FROM users"), [{ id: OWNER_USER_ID }]);
      assert.equal(await countRows(db, "files"), 7);
      assert.ok(bucket.objects.size >= 15);
    } finally {
      db.close();
    }
  });

  it("recognizes existing D1 rows on redeploy instead of treating them as empty", async () => {
    const db = createMigratedDb();
    const bucket = createFakeBucket();
    const d1 = createD1Fake(db);
    try {
      const input = validInput({ now: 1_770_000_000_000 });
      const first = await seedPreviewWorkspace({ db: d1.binding, bucket, ...input });
      assert.equal(first.seeded, true);
      const beforeRows = appTables(db).map((table) =>
        db.prepare(`SELECT * FROM "${table}" ORDER BY 1`).all(),
      );
      const beforeObjects = [...bucket.objects.entries()].sort();
      const batchCalls = d1.batchCalls.length;

      const second = await seedPreviewWorkspace({
        db: d1.binding,
        bucket,
        ...input,
        now: 1_770_000_100_000,
      });
      assert.equal(second.ok, true);
      assert.equal(second.seeded, false);
      assert.equal(second.reason, "already-seeded");
      assert.equal(d1.batchCalls.length, batchCalls);
      assert.deepEqual(
        appTables(db).map((table) => db.prepare(`SELECT * FROM "${table}" ORDER BY 1`).all()),
        beforeRows,
      );
      assert.deepEqual([...bucket.objects.entries()].sort(), beforeObjects);
    } finally {
      db.close();
    }
  });

  it("detects pre-existing data in every app table before writing anything", async () => {
    const catalog = createMigratedDb();
    const tables = appTables(catalog);
    catalog.close();
    assert.ok(tables.length >= 15);
    for (const table of tables) {
      const db = createMigratedDb();
      const bucket = createFakeBucket();
      const d1 = createD1Fake(db);
      try {
        insertProbeRow(db, table);
        const result = await seedPreviewWorkspace({ db: d1.binding, bucket, ...validInput() });
        assert.equal(result.seeded, false, `table ${table} was not detected as populated`);
        assert.equal(result.reason, "already-seeded");
        assert.equal(d1.batchCalls.length, 0);
        assert.equal(bucket.objects.size, 0);
      } finally {
        db.close();
      }
    }
  });

  it("fails closed on malformed or failed D1 reads without writing", async () => {
    const badReads = [
      { success: false, error: "D1 read failed" },
      { results: [{ total: 0 }] },
      { success: true },
      { success: true, results: "not-an-array" },
      { success: true, results: [{}] },
      { success: true, results: [{ total: "not-a-number" }] },
      { success: true, results: [{ total: -1 }] },
    ];
    for (const bad of badReads) {
      const db = createMigratedDb();
      const bucket = createFakeBucket();
      const d1 = createD1Fake(db, {
        allOverride: (sql) => (/COUNT\(\*\)/i.test(sql) ? bad : undefined),
      });
      try {
        await assert.rejects(
          seedPreviewWorkspace({ db: d1.binding, bucket, ...validInput() }),
          (error) => error instanceof SeedError && error.code === "INVALID_DB_READ",
        );
        assert.equal(d1.batchCalls.length, 0);
        assert.equal(bucket.objects.size, 0);
      } finally {
        db.close();
      }
    }
  });

  it("requires a working bucket.list() and fails closed on malformed listings", async () => {
    const db = createMigratedDb();
    const bucket = createFakeBucket();
    const d1 = createD1Fake(db);
    try {
      await assert.rejects(
        seedPreviewWorkspace({ db: d1.binding, bucket: { put: bucket.put }, ...validInput() }),
        (error) => error instanceof SeedError && error.code === "INVALID_BUCKET",
      );
      for (const listed of [{}, { objects: "none" }, { objects: [], truncated: true }]) {
        await assert.rejects(
          seedPreviewWorkspace({
            db: d1.binding,
            bucket: { ...bucket, list: async () => listed },
            ...validInput(),
          }),
          (error) => error instanceof SeedError && error.code === "INVALID_BUCKET",
        );
      }
      assert.equal(d1.batchCalls.length, 0);
      assert.equal(bucket.objects.size, 0);
    } finally {
      db.close();
    }
  });

  it("requires batch() on a D1-like binding and fails closed without it", async () => {
    const db = createMigratedDb();
    const bucket = createFakeBucket();
    const d1 = createD1Fake(db);
    const { batch, ...noBatch } = d1.binding;
    try {
      await assert.rejects(
        seedPreviewWorkspace({ db: noBatch, bucket, ...validInput() }),
        (error) => error instanceof SeedError && error.code === "INVALID_DB",
      );
      assert.equal(bucket.objects.size, 0);
    } finally {
      db.close();
    }
  });

  it("never deletes R2 objects when the D1 batch commit outcome is ambiguous", async () => {
    for (const failure of [
      () => {
        throw new Error("ambiguous commit: connection lost");
      },
      () => [{ success: false, error: "batch rejected" }],
      () => ["malformed batch result"],
    ]) {
      const db = createMigratedDb();
      const bucket = createFakeBucket();
      let deleted = 0;
      bucket.delete = async (keys) => {
        deleted += Array.isArray(keys) ? keys.length : 1;
      };
      const d1 = createD1Fake(db, { batchHook: failure });
      try {
        await assert.rejects(seedPreviewWorkspace({ db: d1.binding, bucket, ...validInput() }));
        assert.equal(deleted, 0);
        assert.ok(bucket.objects.size >= 15);
      } finally {
        db.close();
      }
    }
  });
});

async function countRows(db, table) {
  return Number(db.prepare(`SELECT COUNT(*) AS total FROM "${table}"`).get().total);
}
