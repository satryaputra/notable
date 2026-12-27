import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  assertNoProductionBindings,
  buildManifest,
  prepareArtifact,
  previewWorkerConfig,
} from "./build-artifact.mjs";

const HEAD = "1111111111111111111111111111111111111111";
const BASE = "2222222222222222222222222222222222222222";
const MERGE = "3333333333333333333333333333333333333333";
const ROOT = "/repo";
const STAGE = "/stage/preview";

function identity(overrides = {}) {
  return {
    pr_number: "62",
    head_sha: HEAD,
    base_sha: BASE,
    merge_sha: MERGE,
    run_id: "12345",
    run_attempt: "1",
    repository: "satryaputra/notable",
    artifact_name: "notable-preview-62-12345-1",
    ...overrides,
  };
}

function stubIo(overrides = {}) {
  return {
    mkdirSync() {},
    cpSync() {},
    writeFileSync() {},
    rmSync() {},
    existsSync: () => true,
    readFileSync: (file) =>
      file.endsWith("wrangler.toml")
        ? 'name = "notable-preview"\nmain = "worker/index.ts"\n'
        : '<script src="/drawio-bootstrap.js"></script>',
    ...overrides,
  };
}

describe("preview artifact manifest", () => {
  it("records PR, head, base, merge and run identity plus the Vite preview SHA", () => {
    const manifest = buildManifest(identity());
    assert.equal(manifest.pr_number, 62);
    assert.equal(manifest.head_sha, HEAD);
    assert.equal(manifest.base_sha, BASE);
    assert.equal(manifest.merge_sha, MERGE);
    assert.equal(manifest.vite_preview_sha, MERGE);
    assert.equal(manifest.run_id, "12345");
    assert.equal(manifest.run_attempt, "1");
    assert.equal(manifest.repository, "satryaputra/notable");
    assert.equal(manifest.artifact_name, "notable-preview-62-12345-1");
    assert.equal(manifest.build_mode, "hosted");
    assert.equal(manifest.drawio_assets, true);
    assert.equal(manifest.worker_entry, "worker/index.js");
    assert.deepEqual(manifest.paths, {
      spa: "dist-hosted",
      worker: "worker",
      migrations: "migrations",
      wrangler_config: "preview-worker.toml",
    });
  });

  it("rejects invalid SHAs, run identity, repositories or artifact names", () => {
    assert.throws(() =>
      buildManifest(identity({ merge_sha: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" })),
    );
    assert.throws(() => buildManifest(identity({ head_sha: "abc123" })));
    assert.throws(() => buildManifest(identity({ run_attempt: "0" })));
    assert.throws(() => buildManifest(identity({ repository: "../notable" })));
    assert.throws(() => buildManifest(identity({ artifact_name: "notable-preview-62" })));
  });

  it("enforces exact artifact identity for build-only reruns with a newer run attempt", () => {
    const rerun = identity({ run_attempt: "2", artifact_name: "notable-preview-62-12345-2" });
    const manifest = buildManifest(rerun);
    assert.equal(manifest.run_attempt, "2");
    assert.equal(manifest.artifact_name, "notable-preview-62-12345-2");

    for (const stale of [
      "notable-preview-62-12345-1",
      "notable-preview-99-12345-2",
      "notable-preview-62-99999-2",
      "notable-preview-62-12345-3",
    ]) {
      assert.throws(
        () => buildManifest(identity({ run_attempt: "2", artifact_name: stale })),
        /artifact name/,
        `must reject stale or mismatched artifact name ${stale}`,
      );
    }
  });
});

describe("binding-free Worker bundle configuration", () => {
  it("uses relative paths for the isolated preview Worker and rejects bindings", () => {
    const config = previewWorkerConfig({ main: "worker/index.ts", assetsDir: "./dist-hosted" });
    assert.equal(assertNoProductionBindings(config), true);
    assert.match(config, /name = "notable-preview"/);
    assert.match(config, /main = "worker\/index\.ts"/);
    assert.match(config, /directory = "\.\/dist-hosted"/);
    assert.match(config, /workers_dev = false/);
    assert.match(config, /preview_urls = false/);
    assert.match(config, /compatibility_flags = \["nodejs_compat"\]/);
  });

  it("rejects absolute or parent-traversing paths", () => {
    assert.throws(() => previewWorkerConfig({ main: "/repo/worker/index.ts" }));
    assert.throws(() => previewWorkerConfig({ main: "C:\\repo\\worker\\index.ts" }));
    assert.throws(() => previewWorkerConfig({ main: "../worker/index.ts" }));
    assert.throws(() => previewWorkerConfig({ main: "worker/index.ts", assetsDir: "/tmp/dist" }));
    assert.throws(() =>
      previewWorkerConfig({ main: "worker/index.ts", assetsDir: "../../dist-hosted" }),
    );
  });

  it("fails closed on database, storage, route, cron or secret bindings", () => {
    for (const forbidden of [
      '[[d1_databases]]\ndatabase_id = "0488cecf-9f79-4338-b01b-0df1821cdb05"',
      '[[r2_buckets]]\nbucket_name = "notable"',
      '[[routes]]\npattern = "notable.satryaputra.com"',
      '[triggers]\ncrons = ["0 4 * * *"]',
      '[vars]\nDEPLOYMENT_MODE = "hosted"',
      'CLERK_SECRET_KEY = "sk_live_..."',
    ]) {
      assert.throws(() => assertNoProductionBindings(`name = "notable-preview"\n${forbidden}`));
    }
    assert.throws(() => assertNoProductionBindings('name = "notable"'));
  });
});

describe("artifact preparation", () => {
  it("builds hosted with VITE_PREVIEW_SHA, dry-run bundles Worker and writes manifest", () => {
    const commands = [];
    const writes = new Map();
    const copies = [];
    const removed = [];
    const checked = [];
    const buildConfig = path.join(ROOT, ".preview-worker-build.toml");
    const artifactConfig = path.join(STAGE, "preview-worker.toml");

    const result = prepareArtifact({
      identity: identity(),
      root: ROOT,
      stageDir: STAGE,
      runCommand: (command, args, options) => commands.push({ command, args, options }),
      io: stubIo({
        cpSync: (from, to, options) => copies.push({ from, to, options }),
        writeFileSync: (file, data) => writes.set(file, data),
        rmSync: (file) => removed.push(file),
        existsSync: (file) => {
          checked.push(file);
          return true;
        },
      }),
    });

    assert.equal(commands.length, 2);
    assert.equal(commands[0].command, "pnpm");
    assert.deepEqual(commands[0].args, ["build:hosted"]);
    assert.equal(commands[0].options.env.VITE_PREVIEW_SHA, MERGE);

    assert.equal(commands[1].command, "pnpm");
    assert.deepEqual(commands[1].args, [
      "exec",
      "wrangler",
      "deploy",
      "--dry-run",
      "--outdir",
      path.join(STAGE, "worker"),
      "--config",
      buildConfig,
    ]);
    assert.equal(commands[1].options.cwd, ROOT);

    assert.deepEqual(copies, [
      {
        from: path.join(ROOT, "dist-hosted"),
        to: path.join(STAGE, "dist-hosted"),
        options: { recursive: true },
      },
      {
        from: path.join(ROOT, "drizzle"),
        to: path.join(STAGE, "migrations"),
        options: { recursive: true },
      },
    ]);
    assert.deepEqual(removed, [buildConfig]);
    assert.ok(checked.includes(path.join(ROOT, "dist-hosted", "drawio", "index.html")));
    assert.ok(checked.includes(path.join(ROOT, "dist-hosted", "drawio-bootstrap.js")));
    assert.ok(checked.includes(path.join(STAGE, "worker", "index.js")));

    assert.equal(writes.size, 3);
    assert.match(writes.get(buildConfig), /main = "worker\/index\.ts"/);
    assert.match(writes.get(artifactConfig), /main = "\.\/worker\/index\.js"/);
    assert.match(writes.get(artifactConfig), /directory = "\.\/dist-hosted"/);
    assert.equal(assertNoProductionBindings(writes.get(buildConfig)), true);
    assert.equal(assertNoProductionBindings(writes.get(artifactConfig)), true);

    const manifest = JSON.parse(writes.get(result.manifestPath));
    assert.equal(manifest.merge_sha, MERGE);
    assert.equal(manifest.worker_entry, "worker/index.js");
    assert.equal(result.manifestPath, path.join(STAGE, "manifest.json"));
  });

  it("fails closed when draw.io assets are missing from the hosted build", () => {
    assert.throws(
      () =>
        prepareArtifact({
          identity: identity(),
          root: ROOT,
          stageDir: STAGE,
          runCommand: () => {},
          io: stubIo({
            existsSync: (file) => !file.includes("drawio"),
          }),
        }),
      /draw\.io/,
    );
  });

  it("fails closed when the bundled Worker entry is missing after dry-run", () => {
    assert.throws(
      () =>
        prepareArtifact({
          identity: identity(),
          root: ROOT,
          stageDir: STAGE,
          runCommand: () => {},
          io: stubIo({
            existsSync: (file) => !file.endsWith(path.join("worker", "index.js")),
          }),
        }),
      /bundled Worker entry/,
    );
  });

  it("refuses to build when identity is invalid", () => {
    assert.throws(
      () =>
        prepareArtifact({
          identity: identity({ merge_sha: "" }),
          root: ROOT,
          stageDir: STAGE,
          runCommand: () => {
            throw new Error("must not run");
          },
          io: stubIo(),
        }),
      /invalid merge_sha/,
    );
  });

  it("writes the current rerun identity and refuses a stale gate artifact name", () => {
    const writes = new Map();
    const commands = [];
    const result = prepareArtifact({
      identity: identity({ run_attempt: "2", artifact_name: "notable-preview-62-12345-2" }),
      root: ROOT,
      stageDir: STAGE,
      runCommand: (command, args) => commands.push({ command, args }),
      io: stubIo({ writeFileSync: (file, data) => writes.set(file, data) }),
    });
    const manifest = JSON.parse(writes.get(result.manifestPath));
    assert.equal(manifest.run_attempt, "2");
    assert.equal(manifest.artifact_name, "notable-preview-62-12345-2");

    assert.throws(
      () =>
        prepareArtifact({
          identity: identity({ run_attempt: "2", artifact_name: "notable-preview-62-12345-1" }),
          root: ROOT,
          stageDir: STAGE,
          runCommand: () => {
            throw new Error("must not run");
          },
          io: stubIo(),
        }),
      /artifact name/,
    );
  });
});

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

describe("preview test and workflow wiring", () => {
  it("runs all preview node suites alongside the existing harness in pnpm test", () => {
    const { scripts } = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    assert.ok(scripts.test.includes("worker/preview-private.test.mjs"));
    assert.match(scripts.test, /node --test scripts\/lib\/harness\.timeout\.test\.mjs/);
    assert.match(scripts.test, /node --test scripts\/preview\/\*\.test\.mjs/);
    assert.match(scripts.test, /vitest run/);
  });

  it("derives upload and manifest artifact names from the current build identity", () => {
    const workflow = readFileSync(
      path.join(REPO_ROOT, ".github", "workflows", "preview-build.yml"),
      "utf8",
    );
    const buildJob = workflow.slice(workflow.indexOf("  build:"));
    const identityStep = buildJob.slice(
      buildJob.indexOf("id: build-identity"),
      buildJob.indexOf("- name:", buildJob.indexOf("id: build-identity")),
    );
    assert.match(identityStep, /PR_NUMBER: \$\{\{ needs\.gate\.outputs\.pr_number \}\}/);
    assert.match(identityStep, /RUN_ID: \$\{\{ github\.run_id \}\}/);
    assert.match(identityStep, /RUN_ATTEMPT: \$\{\{ github\.run_attempt \}\}/);
    assert.match(
      identityStep,
      /artifact_name=notable-preview-\$\{PR_NUMBER\}-\$\{RUN_ID\}-\$\{RUN_ATTEMPT\}/,
    );
    assert.match(
      buildJob,
      /PREVIEW_ARTIFACT_NAME: \$\{\{ steps\.build-identity\.outputs\.artifact_name \}\}/,
    );
    assert.match(buildJob, /name: \$\{\{ steps\.build-identity\.outputs\.artifact_name \}\}/);
    assert.doesNotMatch(buildJob, /needs\.gate\.outputs\.artifact_name/);
  });
});
