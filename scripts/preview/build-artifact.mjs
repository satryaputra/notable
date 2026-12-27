#!/usr/bin/env node
/**
 * Build an immutable, unprivileged preview artifact from a PR merge commit.
 *
 * Inputs come exclusively from the validated gate outputs. No Cloudflare
 * credentials, secrets or persisted GitHub tokens are used here: this step
 * executes untrusted PR code only to produce files, and bundles the Worker
 * with `--dry-run` against a generated config that has no production bindings.
 *
 * Artifact layout:
 *   dist-hosted/          Hosted Vite build (VITE_PREVIEW_SHA = merge SHA) + draw.io
 *   worker/               Bundled Worker entry (index.js) from `wrangler --dry-run`
 *   migrations/           Copied D1 SQL migrations (`drizzle/`)
 *   preview-worker.toml   Portable binding-free config for the bundled entry
 *   manifest.json         PR/head/base/merge/run identity
 */
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { artifactName, validateMergeSha, writeOutputs } from "./build-gate.mjs";

export const PREVIEW_WORKER_NAME = "notable-preview";
export const BUNDLED_WORKER_ENTRY = "worker/index.js";
export const ARTIFACT_NAME_RE = /^notable-preview-[1-9][0-9]*-[1-9][0-9]*-[1-9][0-9]*$/;
const FORBIDDEN_CONFIG_TOKENS = [
  "[triggers]",
  "[vars]",
  "[env.",
  "[[d1_databases]]",
  "[[r2_buckets]]",
  "[[kv_namespaces]]",
  "[[routes]]",
  "[[services]]",
  "database_id",
  "bucket_name",
  "custom_domain",
  "notable.satryaputra.com",
  "notable-preview.satryaputra.com",
  "CLOUDFLARE",
  "CLERK",
  "SECRET",
  "TOKEN",
];

function positiveInt(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function tomlString(value) {
  return JSON.stringify(String(value));
}

function assertRelativePath(value, label) {
  if (
    typeof value !== "string" ||
    value === "" ||
    /^([A-Za-z]:)?[\\/]/.test(value) ||
    value.split(/[\\/]/).includes("..")
  ) {
    throw new Error(`${label} must be a relative path inside the build`);
  }
  return value;
}

/** Generate a Worker config with only relative paths and no production bindings. */
export function previewWorkerConfig({ main, assetsDir = "./dist-hosted" }) {
  const mainPath = assertRelativePath(main, "main");
  const assets = assertRelativePath(assetsDir, "assetsDir");
  const config = [
    `# Generated for an unprivileged preview artifact build for ${PREVIEW_WORKER_NAME}.`,
    "# No production bindings, routes, cron triggers or environment secrets.",
    `name = ${tomlString(PREVIEW_WORKER_NAME)}`,
    `main = ${tomlString(mainPath)}`,
    'compatibility_date = "2024-09-23"',
    'compatibility_flags = ["nodejs_compat"]',
    "",
    "workers_dev = false",
    "preview_urls = false",
    "",
    "[assets]",
    `directory = ${tomlString(assets)}`,
    'binding = "ASSETS"',
    'not_found_handling = "single-page-application"',
    "run_worker_first = true",
    "",
  ].join("\n");
  assertNoProductionBindings(config);
  return config;
}

/** Fail closed if a generated config could target production resources. */
export function assertNoProductionBindings(config) {
  const text = String(config ?? "");
  for (const token of FORBIDDEN_CONFIG_TOKENS) {
    if (text.includes(token)) throw new Error(`forbidden preview config token: ${token}`);
  }
  if (!text.includes(`name = "${PREVIEW_WORKER_NAME}"`)) {
    throw new Error("preview Worker name must be isolated from production");
  }
  return true;
}

/** Produce the identity manifest embedded with the artifact. */
export function buildManifest(identity = {}) {
  const {
    pr_number,
    head_sha,
    base_sha,
    merge_sha,
    run_id,
    run_attempt,
    repository,
    artifact_name,
  } = identity;
  const pr = positiveInt(pr_number);
  const runId = positiveInt(run_id);
  const runAttempt = positiveInt(run_attempt);
  if (!pr || !runId || !runAttempt) throw new Error("invalid PR/run identity");
  for (const [label, sha] of [
    ["head_sha", head_sha],
    ["base_sha", base_sha],
    ["merge_sha", merge_sha],
  ]) {
    if (!validateMergeSha(sha)) throw new Error(`invalid ${label}`);
  }
  if (
    typeof repository !== "string" ||
    repository.includes("..") ||
    !/^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(repository)
  ) {
    throw new Error("invalid repository");
  }
  if (typeof artifact_name !== "string" || !ARTIFACT_NAME_RE.test(artifact_name)) {
    throw new Error("invalid artifact name");
  }
  // Build-only reruns increment github.run_attempt without re-running the gate,
  // so the gate's artifact_name can be stale. The manifest must match the
  // current build's PR, run id and run attempt exactly.
  const expectedName = artifactName(pr, runId, runAttempt);
  if (artifact_name !== expectedName) {
    throw new Error(`artifact name does not match current build identity (${expectedName})`);
  }
  return {
    kind: "notable-preview-build",
    schema: 1,
    pr_number: pr,
    head_sha,
    base_sha,
    merge_sha,
    run_id: String(runId),
    run_attempt: String(runAttempt),
    repository,
    artifact_name,
    vite_preview_sha: merge_sha,
    build_mode: "hosted",
    drawio_assets: true,
    worker_entry: BUNDLED_WORKER_ENTRY,
    worker_name: PREVIEW_WORKER_NAME,
    paths: {
      spa: "dist-hosted",
      worker: "worker",
      migrations: "migrations",
      wrangler_config: "preview-worker.toml",
    },
  };
}

function defaultRunCommand(command, args, options) {
  const result = spawnSync(command, args, { ...options, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited with ${result.status}`);
}

function assertDrawioAssets(root, io) {
  const index = path.join(root, "dist-hosted", "drawio", "index.html");
  const bootstrap = path.join(root, "dist-hosted", "drawio-bootstrap.js");
  if (!io.existsSync(index) || !io.existsSync(bootstrap)) {
    throw new Error("draw.io assets missing from hosted build");
  }
  const html = String(io.readFileSync(index, "utf8"));
  if (!html.includes("/drawio-bootstrap.js")) {
    throw new Error("draw.io bootstrap injection missing from hosted build");
  }
}

/**
 * Run the hosted build, bundle the Worker without production bindings, copy
 * migrations and write the identity manifest into `stageDir`.
 */
export function prepareArtifact({
  identity,
  root,
  stageDir,
  runCommand = defaultRunCommand,
  io = { mkdirSync, cpSync, writeFileSync, rmSync, existsSync, readFileSync },
}) {
  const manifest = buildManifest(identity);
  const distDir = path.join(stageDir, "dist-hosted");
  const workerDir = path.join(stageDir, "worker");
  const migrationsDir = path.join(stageDir, "migrations");
  const manifestPath = path.join(stageDir, "manifest.json");
  const artifactConfigPath = path.join(stageDir, "preview-worker.toml");
  const buildConfigPath = path.join(root, ".preview-worker-build.toml");

  io.mkdirSync(stageDir, { recursive: true });

  runCommand("pnpm", ["build:hosted"], {
    cwd: root,
    env: { ...process.env, VITE_PREVIEW_SHA: manifest.merge_sha },
  });
  assertDrawioAssets(root, io);
  io.cpSync(path.join(root, "dist-hosted"), distDir, { recursive: true });

  // Write the temporary build config only after untrusted build code has
  // finished, and remove it immediately after bundling.
  io.writeFileSync(
    buildConfigPath,
    previewWorkerConfig({ main: "worker/index.ts", assetsDir: "./dist-hosted" }),
    "utf8",
  );
  try {
    runCommand(
      "pnpm",
      [
        "exec",
        "wrangler",
        "deploy",
        "--dry-run",
        "--outdir",
        workerDir,
        "--config",
        buildConfigPath,
      ],
      { cwd: root },
    );
  } finally {
    io.rmSync(buildConfigPath, { force: true });
  }

  const bundledEntry = path.join(workerDir, "index.js");
  if (!io.existsSync(bundledEntry)) {
    throw new Error("missing bundled Worker entry (worker/index.js)");
  }
  const metadata = path.join(workerDir, "wrangler.toml");
  if (io.existsSync(metadata)) {
    assertNoProductionBindings(io.readFileSync(metadata, "utf8"));
  }

  io.writeFileSync(
    artifactConfigPath,
    previewWorkerConfig({ main: `./${BUNDLED_WORKER_ENTRY}`, assetsDir: "./dist-hosted" }),
    "utf8",
  );
  io.cpSync(path.join(root, "drizzle"), migrationsDir, { recursive: true });
  io.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return { stageDir, manifestPath, manifest };
}

function main() {
  const identity = {
    pr_number: process.env.PREVIEW_PR_NUMBER,
    head_sha: process.env.PREVIEW_HEAD_SHA,
    base_sha: process.env.PREVIEW_BASE_SHA,
    merge_sha: process.env.PREVIEW_MERGE_SHA,
    run_id: process.env.PREVIEW_RUN_ID,
    run_attempt: process.env.PREVIEW_RUN_ATTEMPT,
    repository: process.env.GITHUB_REPOSITORY,
    artifact_name: process.env.PREVIEW_ARTIFACT_NAME,
  };
  const root = process.env.GITHUB_WORKSPACE || process.cwd();
  const stageDir = mkdtempSync(path.join(tmpdir(), "notable-preview-artifact-"));
  const { manifestPath } = prepareArtifact({ identity, root, stageDir });
  if (process.env.GITHUB_OUTPUT) {
    writeOutputs(
      { artifact_dir: stageDir, manifest_path: manifestPath },
      process.env.GITHUB_OUTPUT,
    );
  }
  process.stdout.write(`preview artifact ready: ${manifestPath}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`preview artifact build failed: ${error.message}\n`);
    process.exitCode = 1;
  }
}
