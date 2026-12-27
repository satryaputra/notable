#!/usr/bin/env node
// Offline contract tests for the trusted PR preview publisher.
//
// The fake `api` mirrors account-relative Cloudflare D1/R2 REST endpoints and
// the injected `run` records Wrangler invocations. No network, no Wrangler, no
// GitHub Actions and no real deployment happens here.

import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { previewWorkerConfig } from "./build-artifact.mjs";
import { OWNER_REPO } from "./policy.mjs";
import {
  buildPreviewConfig,
  createCloudflareD1Adapter,
  createCloudflareR2Adapter,
  defaultRun,
  deriveSessionSecret,
  PublishError,
  publish,
} from "./publish.mjs";
import {
  applyMigrations,
  OWNER_USER_ID,
  previewResourceNames,
  seedPreviewWorkspace,
} from "./seed.mjs";

const DRIZZLE_DIR = path.resolve(import.meta.dirname, "../../drizzle");
const MERGE_SHA = "a".repeat(40);
const DATABASE_ID = "123e4567-e89b-42d3-a456-426614174000";

const temporaryDirs = [];
function makeTempDir(prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temporaryDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of temporaryDirs.splice(0).reverse()) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function stagedMigrations() {
  return readdirSync(DRIZZLE_DIR)
    .filter((name) => /^[0-9]{4}_[a-z0-9_]+\.sql$/.test(name))
    .sort();
}

function makeStaging({ extraMigration = false } = {}) {
  const dir = makeTempDir("notable-preview-stage-");
  mkdirSync(path.join(dir, "worker"));
  mkdirSync(path.join(dir, "dist-hosted"));
  mkdirSync(path.join(dir, "migrations"));
  writeFileSync(path.join(dir, "worker", "index.js"), "// bundled preview worker\n", "utf8");
  writeFileSync(
    path.join(dir, "dist-hosted", "index.html"),
    "<!doctype html><html><body>preview</body></html>\n",
    "utf8",
  );
  for (const name of stagedMigrations()) {
    copyFileSync(path.join(DRIZZLE_DIR, name), path.join(dir, "migrations", name));
  }
  if (extraMigration) {
    writeFileSync(path.join(dir, "migrations", "9999_unstaged.sql"), "SELECT 1;\n", "utf8");
  }
  return dir;
}

function validEnv(overrides = {}) {
  const issuer = "https://dev-preview.clerk.accounts.dev";
  return {
    CLERK_ISSUER: issuer,
    CLERK_SECRET_KEY: `sk_test_${"x".repeat(32)}`,
    CLERK_PUBLISHABLE_KEY: `pk_test_${Buffer.from("dev-preview.clerk.accounts.dev$").toString("base64")}`,
    CLERK_JWT_KEY:
      "-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END PUBLIC KEY-----\n",
    OWNER_GITHUB_ID: "9001",
    CLERK_USER_ID: "user_devowner42",
    SESSION_SECRET: "development-master-session-secret-0123456789",
    CLOUDFLARE_API_TOKEN: "cf-development-token",
    CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
    ...overrides,
  };
}

function validOptions(overrides = {}) {
  const prNumber = 42;
  const names = previewResourceNames(prNumber);
  const stagingDir = makeStaging();
  return {
    prNumber,
    stagingDir,
    workerConfig: previewWorkerConfig({
      main: "./worker/index.js",
      assetsDir: "./dist-hosted",
    }),
    expected: {
      pr_number: prNumber,
      merge_sha: MERGE_SHA,
      repository: OWNER_REPO,
    },
    resources: {
      databaseId: DATABASE_ID,
      bucketName: names.bucketName,
      host: names.host,
    },
    env: validEnv(),
    ...overrides,
  };
}

function makeApi({ databaseId = DATABASE_ID, bucketName = "notable-preview-pr-42" } = {}) {
  const db = new DatabaseSync(":memory:");
  applyMigrations(db);
  const objects = new Map();
  const calls = [];

  async function api(method, requestPath, body, headers) {
    calls.push({ method, path: requestPath, body, headers });
    const [pathname, query = ""] = requestPath.split("?");

    if (method === "POST" && pathname === `/d1/database/${databaseId}/query`) {
      if (Array.isArray(body?.batch)) {
        const results = [];
        db.exec("BEGIN");
        try {
          for (const item of body.batch) {
            const statement = db.prepare(item.sql);
            const params = item.params ?? [];
            const rows = statement.all(...params).map((row) => ({ ...row }));
            results.push({ success: true, results: rows, meta: { changes: 0 } });
          }
          db.exec("COMMIT");
          return results;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      }
      if (typeof body?.sql !== "string") throw new Error("missing sql");
      const statement = db.prepare(body.sql);
      const params = body.params ?? [];
      const isRead = /^\s*(SELECT|PRAGMA|WITH)\b/i.test(body.sql);
      if (isRead) {
        const results = statement.all(...params).map((row) => ({ ...row }));
        return [{ success: true, results, meta: {} }];
      }
      const info = statement.run(...params);
      return [{ success: true, results: [], meta: { changes: Number(info.changes) } }];
    }

    const r2Prefix = `/r2/buckets/${bucketName}/objects`;
    if (method === "GET" && pathname === r2Prefix) {
      const params = new URLSearchParams(query);
      const limit = Number(params.get("per_page") ?? "20");
      const keys = [...objects.keys()].sort();
      const page = keys.slice(0, limit).map((key) => ({
        key,
        size: objects.get(key).length,
      }));
      return page;
    }
    if (method === "GET" && pathname.startsWith(`${r2Prefix}/`)) {
      return objects.get(decodeURIComponent(pathname.slice(r2Prefix.length + 1)));
    }
    if (method === "PUT" && pathname.startsWith(`${r2Prefix}/`)) {
      const key = decodeURIComponent(pathname.slice(r2Prefix.length + 1));
      objects.set(key, Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8"));
      return { key, size: objects.get(key).length };
    }
    if (method === "DELETE" && pathname === r2Prefix) {
      if (!Array.isArray(body)) throw new Error("expected key array");
      for (const key of body) objects.delete(key);
      return null;
    }
    throw new Error(`unexpected Cloudflare API call: ${method} ${requestPath}`);
  }

  api.db = db;
  api.objects = objects;
  api.calls = calls;
  api.close = () => db.close();
  return api;
}

function makeRun({ failOn } = {}) {
  const calls = [];
  async function run(executable, args, options = {}) {
    const snapshot = { executable, args, options };
    if (options?.cwd && existsSync(options.cwd)) {
      snapshot.configs = readdirSync(options.cwd).map((name) => {
        const full = path.join(options.cwd, name);
        return {
          name,
          mode: lstatSync(full).mode & 0o777,
          text: readFileSync(full, "utf8"),
        };
      });
    }
    calls.push(snapshot);
    if (failOn && args.includes(failOn)) {
      throw new Error("simulated wrangler failure with SECRET-DO-NOT-LOG");
    }
    return { ok: true };
  }
  run.calls = calls;
  return run;
}

function readSnapshotFile(call, name) {
  const config = call.configs.find((entry) => entry.name === name);
  assert.ok(config, `missing generated file ${name}`);
  return config;
}

function assertPrivateFileMode(mode) {
  if (process.platform !== "win32") assert.equal(mode, 0o600);
  else assert.notEqual(mode & 0o200, 0);
}

function tomlValue(text, key) {
  const match = new RegExp(`^${key}\\s*=\\s*"([^"]*)"$`, "m").exec(text);
  assert.ok(match, `missing TOML key ${key}`);
  return JSON.parse(`"${match[1]}"`);
}

describe("publish preview deployment", () => {
  it("generates preview-only config, applies staged migrations, seeds once and deploys pr-N", async () => {
    const api = makeApi();
    const run = makeRun();
    const options = validOptions({ api, run });
    try {
      const result = await publish(options);

      assert.equal(result.ok, true);
      assert.equal(result.prNumber, 42);
      assert.equal(result.previewName, "pr-42");
      assert.equal(result.workerName, "notable-preview");
      assert.equal(result.host, "pr-42.notable-preview.satryaputra.com");
      assert.equal(result.mergeSha, MERGE_SHA);
      assert.equal(result.seeded, true);
      assert.equal(result.databaseId, DATABASE_ID);
      assert.equal(result.bucketName, "notable-preview-pr-42");

      assert.equal(run.calls.length, 2);
      const [migrate, deploy] = run.calls;

      assert.equal(migrate.executable, "wrangler");
      assert.equal(migrate.args[0], "d1");
      assert.equal(migrate.args[1], "migrations");
      assert.equal(migrate.args[2], "apply");
      assert.equal(migrate.args[3], "DB");
      assert.ok(migrate.args.includes("--remote"));
      assert.ok(!migrate.args.includes("--force"));
      assert.equal(
        migrate.args[migrate.args.indexOf("--config") + 1],
        path.join(migrate.options.cwd, "wrangler.preview-migrations.toml"),
      );
      assert.equal(migrate.options.cwd, deploy.options.cwd);

      const migrationConfig = readSnapshotFile(migrate, "wrangler.preview-migrations.toml");
      assertPrivateFileMode(migrationConfig.mode & 0o777);
      assert.match(migrationConfig.text, /^\[\[d1_databases\]\]$/m);
      assert.match(migrationConfig.text, /^binding = "DB"$/m);
      assert.equal(tomlValue(migrationConfig.text, "database_id"), DATABASE_ID);
      assert.equal(tomlValue(migrationConfig.text, "database_name"), "notable-preview-pr-42");
      assert.equal(
        tomlValue(migrationConfig.text, "migrations_dir"),
        path.join(options.stagingDir, "migrations"),
      );

      assert.equal(deploy.executable, "wrangler");
      assert.equal(deploy.args[0], "preview");
      assert.ok(deploy.args.includes("--name"));
      assert.equal(deploy.args[deploy.args.indexOf("--name") + 1], "pr-42");
      assert.ok(deploy.args.includes("--worker-name"));
      assert.equal(deploy.args[deploy.args.indexOf("--worker-name") + 1], "notable-preview");
      assert.ok(deploy.args.includes("--ignore-base-config"));
      const secretsPath = deploy.args[deploy.args.indexOf("--secrets-file") + 1];
      assert.equal(path.dirname(secretsPath), deploy.options.cwd);
      assert.equal(path.basename(secretsPath), "secrets.json");
      const previewConfig = readSnapshotFile(deploy, "wrangler.preview.toml");
      assert.equal(
        deploy.args[deploy.args.indexOf("--config") + 1],
        path.join(deploy.options.cwd, "wrangler.preview.toml"),
      );

      // Preview-only bindings: top-level assets, preview-scoped vars and resources.
      assert.match(previewConfig.text, /^name = "notable-preview"$/m);
      assert.equal(
        tomlValue(previewConfig.text, "main"),
        path.join(options.stagingDir, "worker/index.js"),
      );
      assert.match(previewConfig.text, /^\[assets\]$/m);
      assert.equal(
        tomlValue(previewConfig.text, "directory"),
        path.join(options.stagingDir, "dist-hosted"),
      );
      assert.match(previewConfig.text, /^\[previews\.vars\]$/m);
      assert.match(previewConfig.text, /^DEPLOYMENT_MODE = "hosted"$/m);
      assert.equal(
        tomlValue(previewConfig.text, "HOSTED_DOMAIN"),
        "https://pr-42.notable-preview.satryaputra.com",
      );
      assert.match(previewConfig.text, /^REGISTRATION_ENABLED = "false"$/m);
      assert.equal(tomlValue(previewConfig.text, "PREVIEW_SHA"), MERGE_SHA);
      assert.equal(tomlValue(previewConfig.text, "MAX_STORAGE_MB"), "100");
      assert.match(previewConfig.text, /^\[\[previews\.d1_databases\]\]$/m);
      assert.equal(tomlValue(previewConfig.text, "database_id"), DATABASE_ID);
      assert.match(previewConfig.text, /^\[\[previews\.r2_buckets\]\]$/m);
      assert.equal(tomlValue(previewConfig.text, "bucket_name"), "notable-preview-pr-42");
      assert.doesNotMatch(
        previewConfig.text,
        /^\[vars\]|^\[triggers\]|^\[\[routes\]\]|^\[\[d1_databases\]\]|^\[\[r2_buckets\]\]/m,
      );
      assert.doesNotMatch(previewConfig.text, /notable\.satryaputra\.com|sk_test_|sk_live_/);

      const secrets = JSON.parse(readSnapshotFile(deploy, "secrets.json").text);
      assert.deepEqual(Object.keys(secrets).sort(), [
        "CLERK_ISSUER",
        "CLERK_JWT_KEY",
        "CLERK_PUBLISHABLE_KEY",
        "CLERK_SECRET_KEY",
        "OWNER_GITHUB_ID",
        "SESSION_SECRET",
      ]);
      assert.equal(secrets.CLERK_SECRET_KEY, options.env.CLERK_SECRET_KEY);
      assert.equal(secrets.CLERK_ISSUER, options.env.CLERK_ISSUER);
      assert.equal(secrets.OWNER_GITHUB_ID, "9001");
      assert.notEqual(secrets.SESSION_SECRET, options.env.SESSION_SECRET);
      assert.equal(
        secrets.SESSION_SECRET,
        deriveSessionSecret(options.env.SESSION_SECRET, 42, MERGE_SHA),
      );
      assertPrivateFileMode(readSnapshotFile(deploy, "secrets.json").mode & 0o777);
      assert.doesNotMatch(deploy.options.cwd && JSON.stringify(deploy.options.env), /sk_test_/);
      assert.equal(deploy.options.env.CLOUDFLARE_API_TOKEN, "cf-development-token");

      // Private temp directory (including secrets) is always cleaned up.
      assert.equal(existsSync(deploy.options.cwd), false);
    } finally {
      api.close();
    }
  });

  it("seeds D1 atomically in one batch and uploads synthetic R2 fixtures", async () => {
    const api = makeApi();
    const run = makeRun();
    try {
      const result = await publish(validOptions({ api, run }));
      assert.equal(result.seeded, true);
      assert.equal(result.objects, 18);
      assert.equal(result.folders, 5);
      assert.equal(result.files, 7);
      assert.equal(result.ownerUserId, OWNER_USER_ID);

      const batchCalls = api.calls.filter(
        (call) => call.method === "POST" && Array.isArray(call.body?.batch),
      );
      assert.equal(batchCalls.length, 1);
      assert.ok(batchCalls[0].body.batch.length > 20);
      assert.equal(
        api.calls.filter(
          (call) =>
            call.method === "POST" &&
            call.path.endsWith("/query") &&
            !call.body?.batch &&
            /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(call.body?.sql ?? ""),
        ).length,
        0,
      );
      assert.equal(api.objects.size, 18);
      assert.match(api.objects.get("thumbs/fil_formatted_note.svg").toString("utf8"), /^<svg\b/);

      const users = api.db.prepare("SELECT * FROM users WHERE id = ?").all(OWNER_USER_ID);
      assert.equal(users.length, 1);
      const identities = api.db.prepare("SELECT * FROM hosted_identities").all();
      assert.equal(identities.length, 1);
      assert.equal(identities[0].clerk_user_id, "user_devowner42");
      assert.equal(identities[0].github_id, "9001");
    } finally {
      api.close();
    }
  });

  it("refuses to publish unrelated D1 and R2 data without resetting it", async () => {
    const api = makeApi();
    const run = makeRun();
    const options = validOptions({ api, run });
    try {
      api.db
        .prepare(
          "INSERT INTO users (id, email, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run("usr_live", "live@preview.synthetic.invalid", "unusable", 1, 1);
      await api(
        "PUT",
        `/r2/buckets/${options.resources.bucketName}/objects/scenes/existing.json`,
        "keep-me",
      );
      const callsBefore = api.calls.length;

      await assert.rejects(publish(options), /Owner identity/);
      assert.deepEqual(
        api.db
          .prepare("SELECT id FROM users ORDER BY id")
          .all()
          .map((row) => ({ ...row })),
        [{ id: "usr_live" }],
      );
      assert.equal(api.objects.get("scenes/existing.json").toString("utf8"), "keep-me");
      assert.equal(api.objects.size, 1);
      assert.equal(
        api.calls.slice(callsBefore).filter((call) => Array.isArray(call.body?.batch)).length,
        0,
      );
      assert.equal(run.calls.length, 1);
    } finally {
      api.close();
    }
  });

  it("fails closed on production or incomplete Development credentials", async () => {
    const badEnvs = [
      { CLERK_ISSUER: "https://clerk.notable.satryaputra.com" },
      { CLERK_ISSUER: "https://prod-instance.clerk.accounts.com" },
      { CLERK_SECRET_KEY: `sk_live_${"x".repeat(32)}` },
      {
        CLERK_PUBLISHABLE_KEY: `pk_live_${Buffer.from("clerk.notable.satryaputra.com$").toString("base64")}`,
      },
      { CLERK_PUBLISHABLE_KEY: "pk_test_not-development-instance" },
      { CLERK_USER_ID: "user_" },
      { OWNER_GITHUB_ID: "0" },
      { SESSION_SECRET: "" },
      { CLERK_JWT_KEY: undefined },
    ];
    for (const override of badEnvs) {
      const api = makeApi();
      const run = makeRun();
      try {
        await assert.rejects(
          publish(validOptions({ api, run, env: validEnv(override) })),
          (error) => error instanceof PublishError && error.code === "INVALID_ENV",
        );
        assert.equal(api.calls.length, 0);
        assert.equal(run.calls.length, 0);
      } finally {
        api.close();
      }
    }
  });

  it("rejects untrusted PR/resource identity, config and staged migrations before side effects", async () => {
    const cases = [
      { prNumber: 0 },
      { prNumber: 42, expected: { pr_number: 43, merge_sha: MERGE_SHA } },
      { expected: { pr_number: 42, merge_sha: "not-a-sha" } },
      {
        resources: {
          databaseId: "not-a-uuid",
          bucketName: "notable-preview-pr-42",
          host: "pr-42.notable-preview.satryaputra.com",
        },
      },
      {
        resources: {
          databaseId: DATABASE_ID,
          bucketName: "notable",
          host: "pr-42.notable-preview.satryaputra.com",
        },
      },
      {
        resources: {
          databaseId: DATABASE_ID,
          bucketName: "notable-preview-pr-42",
          host: "notable.satryaputra.com",
        },
      },
      { workerConfig: 'name = "notable"\n' },
      { stagingDir: path.join(makeStaging(), "missing") },
      { stagingDir: makeStaging({ extraMigration: true }) },
    ];
    for (const override of cases) {
      const api = makeApi();
      const run = makeRun();
      try {
        await assert.rejects(publish(validOptions({ api, run, ...override })), PublishError);
        assert.equal(api.calls.length, 0);
        assert.equal(run.calls.length, 0);
      } finally {
        api.close();
      }
    }
  });

  it("rejects symlinks/junctions in the trusted staging tree", async () => {
    const api = makeApi();
    const run = makeRun();
    const stagingDir = makeStaging();
    rmSync(path.join(stagingDir, "migrations"), { recursive: true, force: true });
    symlinkSync(
      DRIZZLE_DIR,
      path.join(stagingDir, "migrations"),
      process.platform === "win32" ? "junction" : "dir",
    );
    try {
      await assert.rejects(
        publish(validOptions({ api, run, stagingDir })),
        (error) => error instanceof PublishError && error.code === "INVALID_STAGING",
      );
      assert.equal(api.calls.length, 0);
      assert.equal(run.calls.length, 0);
    } finally {
      api.close();
    }
  });

  it("cleans the private temp dir and hides logs when wrangler fails", async () => {
    const api = makeApi();
    const run = makeRun({ failOn: "preview" });
    try {
      await assert.rejects(
        publish(validOptions({ api, run })),
        (error) =>
          error instanceof PublishError &&
          error.code === "RUN_FAILED" &&
          !/SECRET-DO-NOT-LOG|sk_test_/.test(error.message),
      );
      for (const call of run.calls) {
        assert.equal(existsSync(call.options.cwd), false);
      }
    } finally {
      api.close();
    }
  });

  it("cleans the private temp dir when an API call fails", async () => {
    const api = makeApi();
    const run = makeRun();
    const failingApi = (method, requestPath, body, headers) => {
      if (method === "GET" && requestPath.includes("/r2/buckets/")) {
        throw new Error("API token expired");
      }
      return api(method, requestPath, body, headers);
    };
    try {
      await assert.rejects(
        publish(validOptions({ api: failingApi, run })),
        (error) =>
          error instanceof PublishError &&
          error.code === "API_FAILED" &&
          !/API token expired/.test(error.message),
      );
      assert.equal(run.calls.length, 1);
      assert.ok(!run.calls[0].args.includes("preview"));
      assert.equal(existsSync(run.calls[0].options.cwd), false);
    } finally {
      api.close();
    }
  });

  for (const committed of [false, true]) {
    it(`recovers after a lost D1 response (committed=${committed}) without overwriting R2`, async () => {
      const api = makeApi(),
        run = makeRun();
      try {
        const interrupted = async (...args) => {
          if (!args[2]?.batch) return api(...args);
          if (committed) await api(...args);
          throw Error("lost response");
        };
        await assert.rejects(publish(validOptions({ api: interrupted, run })));
        assert.equal(api.objects.size, 18);
        const before = api.calls.length;
        const retry = await publish(validOptions({ api, run }));
        assert.equal(retry.seeded, !committed);
        assert.equal(api.calls.slice(before).filter((c) => c.method === "PUT").length, 0);
        assert.equal(api.db.prepare("SELECT count(*) AS n FROM hosted_identities").get().n, 1);
      } finally {
        api.close();
      }
    });
  }

  it("provides pure, reusable D1 and R2 Cloudflare API adapters", async () => {
    const api = makeApi();
    const databaseId = DATABASE_ID;
    const bucketName = "notable-preview-pr-42";
    try {
      const d1 = createCloudflareD1Adapter({ api, databaseId });
      const r2 = createCloudflareR2Adapter({ api, bucketName });

      const read = await seedPreviewWorkspace({
        db: d1,
        bucket: r2,
        prNumber: 42,
        expectedPrNumber: 42,
        databaseName: "notable-preview-pr-42",
        bucketName,
        host: "pr-42.notable-preview.satryaputra.com",
        clerkIssuer: "https://dev-preview.clerk.accounts.dev",
        clerkUserId: "user_devowner42",
        githubId: "9001",
        registrationEnabled: false,
        now: 1_770_000_000_000,
      });
      assert.equal(read.seeded, true);
      assert.equal(
        api.calls.filter((call) => call.method === "POST" && Array.isArray(call.body?.batch))
          .length,
        1,
      );
      await assert.rejects(
        d1.prepare("INSERT INTO users (id) VALUES ('x')").bind().run(),
        (error) => error instanceof PublishError && error.code === "NON_ATOMIC_D1_WRITE",
      );
      assert.deepEqual(
        api.calls.find((call) => call.method === "GET").path,
        `/r2/buckets/${bucketName}/objects?per_page=${api.objects.size + 2}`,
      );
    } finally {
      api.close();
    }
  });

  it("defaultRun executes without a shell and never exposes captured logs", async () => {
    await assert.rejects(
      defaultRun(process.execPath, [
        "-e",
        "process.stdout.write('PUBLIC OUTPUT'); process.stderr.write('SENSITIVE-LOG'); process.exit(2);",
      ]),
      (error) =>
        error instanceof PublishError &&
        error.code === "RUN_FAILED" &&
        !/SENSITIVE-LOG|PUBLIC OUTPUT/.test(error.message),
    );
  });

  it("builds an isolated preview config without production bindings", () => {
    const stagingDir = makeStaging();
    const config = buildPreviewConfig({
      stagingDir,
      prNumber: 42,
      databaseId: DATABASE_ID,
      databaseName: "notable-preview-pr-42",
      bucketName: "notable-preview-pr-42",
      host: "pr-42.notable-preview.satryaputra.com",
      mergeSha: MERGE_SHA,
    });
    assert.match(config, /^name = "notable-preview"$/m);
    assert.doesNotMatch(config, /\[vars\]|\[triggers\]|\[\[routes\]\]|notable\.satryaputra\.com/);
    assert.match(config, /PREVIEW_SHA/);
    assert.equal(tomlValue(config, "PREVIEW_SHA"), MERGE_SHA);
  });
});

import { execFileSync } from "node:child_process";
import { automate, verifyDeployment } from "./automation.mjs";
import { buildManifest } from "./build-artifact.mjs";
import { ARTIFACT_ID, BASE, expectedShape, fakeGithub, PR, REPO } from "./github-fixture.mjs";

const versionHost = "abc123ef.notable-preview.satryaputra.com";
function deployment({ host, bucketName }) {
  return {
    env: {
      DB: { type: "d1", database_id: DATABASE_ID },
      R2: { type: "r2_bucket", bucket_name: bucketName },
      PREVIEW_SHA: { text: expectedShape().merge_sha },
      HOSTED_DOMAIN: { text: `https://${host}` },
    },
    urls: [`https://${versionHost}`],
  };
}

it("rejects stale deployments, unrelated bindings and unexpected version URLs", () => {
  const bindings = { ...previewResourceNames(PR), databaseId: DATABASE_ID };
  const check = (result) => verifyDeployment(result, bindings, expectedShape().merge_sha);
  for (const key of ["DB", "R2", "PREVIEW_SHA", "HOSTED_DOMAIN"]) {
    const result = deployment(bindings);
    delete result.env[key];
    assert.throws(() => check(result));
  }
  assert.throws(() => check({ ...deployment(bindings), urls: ["https://abc123ef.example.org"] }));
});

it("reconciles a zipped merge build through Access, D1, R2 and a single edited PR comment", async (t) => {
  const gh = fakeGithub();
  const dir = makeStaging(),
    zip = path.join(makeTempDir("notable-zip-"), "test.zip");
  writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(buildManifest(expectedShape())));
  writeFileSync(
    path.join(dir, "preview-worker.toml"),
    previewWorkerConfig({ main: "./worker/index.js", assetsDir: "./dist-hosted" }),
  );
  writeFileSync(
    path.join(dir, "worker/index.js"),
    "export default {fetch(){return new Response('preview')}}",
  );
  mkdirSync(path.join(dir, "dist-hosted/drawio"));
  writeFileSync(
    path.join(dir, "dist-hosted/drawio/index.html"),
    '<script src="/drawio-bootstrap.js"></script>',
  );
  writeFileSync(path.join(dir, "dist-hosted/drawio/app.js"), "//draw");
  writeFileSync(path.join(dir, "dist-hosted/drawio-bootstrap.js"), "//boot");
  execFileSync(process.platform === "win32" ? "python" : "python3", [
    "-I",
    "-c",
    "import shutil,sys;shutil.make_archive(sys.argv[1][:-4],'zip',sys.argv[2])",
    zip,
    dir,
  ]);
  const { databaseName, bucketName, host } = previewResourceNames(PR);
  const api = makeApi({ bucketName });
  t.after(() => api.close());
  let ledger = [],
    worker = false,
    dbExists = true,
    bucketExists = true,
    zipDownloads = 0;
  const calls = [],
    comments = [],
    events = [];
  const env = validEnv({
    PREVIEW_ENABLED: "true",
    GITHUB_REF: "refs/heads/main",
    GITHUB_REPOSITORY: REPO,
    GITHUB_SHA: BASE,
    GH_TOKEN: "offline",
  });
  const ok = (result) => Response.json({ success: true, result });
  t.mock.method(globalThis, "fetch", async (input, opts) => {
    const u = new URL(input),
      method = opts.method ?? "GET";
    if (u.hostname === host || u.hostname === versionHost)
      return Response.redirect(
        `https://satryaputra.cloudflareaccess.com/cdn-cgi/access/login/${u.hostname}`,
        302,
      );
    if (u.hostname === "download.invalid") {
      assert.equal(opts.headers, undefined);
      zipDownloads++;
      events.push("download");
      return new Response(readFileSync(zip));
    }
    if (u.hostname === "api.github.com") {
      const route = u.pathname.slice(`/repos/${REPO}`.length);
      if (route === "/pulls") return Response.json([gh.state.prRecord]);
      if (route === `/actions/artifacts/${ARTIFACT_ID}/zip`)
        return Response.redirect("https://download.invalid/archive", 302);
      if (route === `/issues/${PR}/comments`) {
        if (method === "POST")
          comments.push({
            id: 8,
            user: { login: "github-actions[bot]" },
            ...JSON.parse(opts.body),
          });
        return Response.json(comments);
      }
      if (route === "/issues/comments/8" && method === "PATCH") {
        Object.assign(comments[0], JSON.parse(opts.body));
        return Response.json(comments[0]);
      }
      return Response.json(await gh.request(route + u.search));
    }
    assert.equal(u.hostname, "api.cloudflare.com");
    const route = u.pathname.split(env.CLOUDFLARE_ACCOUNT_ID)[1];
    if (route === "/r2/buckets/notable-preview-control/objects/state-v1.json") {
      if (method === "GET") return Response.json(ledger);
      ledger = JSON.parse(opts.body);
      return ok({});
    }
    const db = { uuid: DATABASE_ID, name: databaseName };
    if (route === "/d1/database") {
      if (method === "POST") {
        dbExists = true;
        return ok(db);
      }
      return ok(dbExists ? [db] : []);
    }
    if (route === `/d1/database/${DATABASE_ID}`) {
      if (method === "DELETE") {
        dbExists = false;
        return ok({});
      }
      if (!dbExists) return Response.json({ success: false }, { status: 404 });
      return ok(db);
    }
    if (route === `/r2/buckets/${bucketName}`) {
      if (method === "PUT" || method === "DELETE") {
        bucketExists = method === "PUT";
        return ok(method === "PUT" ? { name: bucketName } : {});
      }
      if (!bucketExists) return Response.json({ success: false }, { status: 404 });
      return ok({ name: bucketName });
    }
    if (route === `/workers/workers/notable-preview/previews/pr-${PR}`) {
      if (method === "DELETE") {
        worker = false;
        events.push("cleanup");
        return ok({});
      }
      if (!worker) return Response.json({ success: false }, { status: 404 });
      return ok({ name: `pr-${PR}` });
    }
    if (route === `/workers/workers/notable-preview/previews/pr-${PR}/deployments/latest` && worker)
      return ok(deployment({ host, bucketName }));
    const parsedBody =
      route.startsWith("/d1/") ||
      (method === "DELETE" && route === `/r2/buckets/${bucketName}/objects`)
        ? JSON.parse(opts.body)
        : opts.body;
    return ok(await api(method, route + u.search, parsedBody));
  });
  const run = async (_exe, args) => {
    assert.equal(ledger[0].status, "provisioning");
    calls.push(args[0]);
    if (args[0] === "preview") worker = true;
  };
  await automate(env, run);
  await automate(env, run);
  assert.deepEqual(calls, ["d1", "preview"]);
  assert.equal(api.objects.size, 18);
  assert.equal(ledger[0].status, "active");
  assert.ok(comments[0].body.includes(`https://${host}`));
  await automate({ ...env, PREVIEW_ACTION: "pause", PREVIEW_PR: String(PR) }, run);
  assert.equal(comments.length, 1);
  assert.match(comments[0].body, /paused/);
  const callsBeforeReset = calls.length;
  await automate(
    {
      ...env,
      PREVIEW_ACTION: "reset",
      PREVIEW_PR: String(PR),
      PREVIEW_CONFIRM: `pr-${PR}`,
    },
    run,
  );
  assert.equal(ledger[0].status, "active");
  assert.equal(comments.length, 1);
  assert.match(comments[0].body, /active/);
  assert.equal(zipDownloads, 2, "reset reuses the validated replacement artifact");
  const lastDownload = events.lastIndexOf("download");
  const cleanupEvent = events.indexOf("cleanup");
  assert.ok(cleanupEvent > lastDownload, "artifact validation precedes destructive cleanup");
  assert.deepEqual(calls.slice(callsBeforeReset), ["d1", "preview"]);
});

it("reset refuses to tear down existing resources when the replacement artifact cannot be staged", async (t) => {
  const gh = fakeGithub();
  const active = {
    prNumber: PR,
    sha: expectedShape().merge_sha,
    head: expectedShape().head_sha,
    revision: "pilot",
    status: "active",
    createdAt: 1,
    lastRedeployAt: 1,
    expiresAt: Date.now() + 24 * 60 * 60 * 1000,
    warnedAt: null,
    comment: "",
  };
  let ledger = [active];
  let ledgerWrites = 0;
  const cloudCalls = [];
  const env = validEnv({
    PREVIEW_ENABLED: "true",
    GITHUB_REF: "refs/heads/main",
    GITHUB_REPOSITORY: REPO,
    GITHUB_SHA: BASE,
    GH_TOKEN: "offline",
  });
  const ok = (result) => Response.json({ success: true, result });
  t.mock.method(globalThis, "fetch", async (input, opts) => {
    const u = new URL(input),
      method = opts.method ?? "GET";
    if (u.hostname === "download.invalid") return new Response("not a zip archive");
    if (u.hostname === "api.github.com") {
      const route = u.pathname.slice(`/repos/${REPO}`.length);
      if (route === "/pulls") return Response.json([gh.state.prRecord]);
      if (route === `/actions/artifacts/${ARTIFACT_ID}/zip`)
        return Response.redirect("https://download.invalid/archive", 302);
      return Response.json(await gh.request(route + u.search));
    }
    assert.equal(u.hostname, "api.cloudflare.com");
    const route = u.pathname.split(env.CLOUDFLARE_ACCOUNT_ID)[1];
    if (route === "/r2/buckets/notable-preview-control/objects/state-v1.json") {
      if (method === "GET") return Response.json(ledger);
      ledgerWrites++;
      ledger = JSON.parse(opts.body);
      return ok({});
    }
    cloudCalls.push(`${method} ${route}`);
    if (route === "/d1/database") return ok([]);
    return Response.json({ success: false }, { status: 404 });
  });
  await assert.rejects(
    automate(
      {
        ...env,
        PREVIEW_ACTION: "reset",
        PREVIEW_PR: String(PR),
        PREVIEW_CONFIRM: `pr-${PR}`,
      },
      async () => {},
    ),
  );
  assert.deepEqual(cloudCalls, []);
  assert.equal(ledgerWrites, 0);
  assert.deepEqual(ledger, [active]);
});
