#!/usr/bin/env node
/**
 * Trusted, fully offline validation of an extracted preview artifact.
 *
 * The artifact is produced by an unprivileged workflow from an untrusted PR
 * merge commit. This module never imports, evaluates or executes anything from
 * the artifact: files are inspected as bytes/text, identity is checked against
 * independently supplied expected facts, and only whitelisted files are copied
 * into a fresh sanitized staging tree.
 *
 * No network calls, deployments, secrets or Cloudflare bindings are used.
 */
import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertNoProductionBindings,
  BUNDLED_WORKER_ENTRY,
  buildManifest,
  previewWorkerConfig,
} from "./build-artifact.mjs";
import {
  ARTIFACT_PREFIX,
  isTrustedAuthor,
  parseEnabled,
  validateMergeSha,
  writeOutputs,
} from "./build-gate.mjs";
import { OWNER_REPO } from "./policy.mjs";

export const ARTIFACT_ROOT_ENTRIES = Object.freeze([
  "dist-hosted",
  "manifest.json",
  "migrations",
  "preview-worker.toml",
  "worker",
]);

export const SAFE_STATIC_EXTENSIONS = Object.freeze(
  new Set([
    ".avif",
    ".css",
    ".eot",
    ".gif",
    ".htm",
    ".html",
    ".ico",
    ".jpeg",
    ".jpg",
    ".js",
    ".json",
    ".md",
    ".mjs",
    ".otf",
    ".png",
    ".svg",
    ".ttf",
    ".txt",
    ".webmanifest",
    ".webp",
    ".woff",
    ".woff2",
    ".wasm",
    ".xml",
  ]),
);

const MAX_DEPTH = 16;
const MAX_FILES = 20_000;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 512 * 1024 * 1024;
const MAX_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_CONFIG_BYTES = 32 * 1024;
const MAX_WORKER_BYTES = 32 * 1024 * 1024;
const MIN_WORKER_BYTES = 32;
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
// Strictly allowlisted filename characters: draw.io ships names with spaces,
// commas and parentheses, but never shell metacharacters or whitespace tails.
const SAFE_SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9._+(), -]{0,199}$/;
const NUMBERED_SQL_RE = /^([0-9]{4})_[a-z0-9_]+\.sql$/;
const IGNORED_WORKER_FILES = new Set(["worker/README.md", "worker/index.js.map"]);

export class ArtifactValidationError extends Error {
  constructor(reason, detail = "") {
    super(detail ? `${reason}: ${detail}` : reason);
    this.name = "ArtifactValidationError";
    this.reason = reason;
  }
}

function fail(reason, detail = "") {
  throw new ArtifactValidationError(reason, detail);
}

function positiveInt(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function positiveIntString(value) {
  const n = positiveInt(value);
  return n === null ? null : String(n);
}

function isTrue(value) {
  return value === true || value === "true";
}

/** Reject absolute, traversing, hidden, backslash or control-character paths. */
export function assertSafeRelativePath(value) {
  if (typeof value !== "string" || value === "" || value.length > 512) {
    fail("unsafe-path", "invalid relative path");
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || value[i] === "\\") fail("unsafe-path", value);
  }
  const segments = value.split("/");
  for (const segment of segments) {
    if (
      segment === "" ||
      segment === "." ||
      segment === ".." ||
      segment.startsWith(".") ||
      !SAFE_SEGMENT_RE.test(segment) ||
      /[ .]$/.test(segment)
    ) {
      fail("unsafe-path", value);
    }
  }
  return value;
}

/**
 * Parse the trusted `public/.assetsignore` rules. Only the exact patterns used
 * by this repository are supported; any new pattern fails closed.
 */
export function parseAssetsIgnore(text) {
  const rules = [];
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (line.startsWith("**/*.") && /^[A-Za-z0-9]+$/.test(line.slice(5))) {
      const suffix = line.slice(4);
      rules.push({ kind: "suffix", value: suffix, exclude: (rel) => rel.endsWith(suffix) });
    } else if (
      line.startsWith("/") &&
      line.endsWith("/") &&
      line.length > 2 &&
      !/[?*[\]\\]/.test(line) &&
      !line.includes("..")
    ) {
      const prefix = line.slice(1);
      rules.push({ kind: "prefix", value: prefix, exclude: (rel) => rel.startsWith(prefix) });
    } else if (line.startsWith("/") && !/[?*[\]\\]/.test(line) && !line.includes("..")) {
      const exact = line.slice(1);
      rules.push({ kind: "exact", value: exact, exclude: (rel) => rel === exact });
    } else {
      fail("trusted-root-unavailable", `unsupported assetsignore rule: ${line}`);
    }
  }
  return rules;
}

/** Mandatory exclusions, enforced even if the trusted assetsignore is weakened. */
const MANDATORY_EXCLUSIONS = parseAssetsIgnore(
  ["**/*.map", "/drawio/WEB-INF/", "/drawio/META-INF/", "/drawio/INKWELL_DRAWIO_VERSION.txt"].join(
    "\n",
  ),
);

function isIgnored(rel, rules) {
  return [...MANDATORY_EXCLUSIONS, ...rules].some((rule) => rule.exclude(rel));
}

function lstatOrFail(full, reason = "artifact-unavailable") {
  try {
    return lstatSync(full);
  } catch {
    fail(reason, full);
  }
}

function readTextOrFail(full, maxBytes, reason) {
  const stat = lstatOrFail(full);
  if (!stat.isFile() || stat.size > maxBytes) fail(reason, full);
  const buf = readFileSync(full);
  if (buf.includes(0)) fail(reason, full);
  return buf.toString("utf8");
}

/** Walk a directory without following links, collecting safe regular files and dirs. */
function walkTree(root, { allowHiddenFile = null } = {}) {
  const files = [];
  const dirs = [];
  let totalBytes = 0;

  function walk(current, prefix = "") {
    const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(current, entry.name);
      const stat = lstatOrFail(full);
      if (stat.isSymbolicLink()) fail("symlink", rel);
      if (!stat.isFile() && !stat.isDirectory()) fail("unsafe-file-type", rel);
      if (entry.name.startsWith(".")) {
        if (stat.isFile() && allowHiddenFile === rel) {
          files.push({ rel, full, size: stat.size, ignored: true });
          continue;
        }
        fail("hidden-file", rel);
      }
      assertSafeRelativePath(rel);
      if (rel.split("/").length > MAX_DEPTH) fail("unsafe-path", rel);
      if (stat.isDirectory()) {
        dirs.push(rel);
        walk(full, rel);
      } else {
        if (stat.size > MAX_FILE_BYTES) fail("file-too-large", rel);
        totalBytes += stat.size;
        if (totalBytes > MAX_TOTAL_BYTES) fail("file-too-large", rel);
        if (files.length >= MAX_FILES) fail("too-many-files", rel);
        files.push({ rel, full, size: stat.size, ignored: false });
      }
    }
  }

  walk(root);
  return { files, dirs, totalBytes };
}

function loadTrustedRoot(trustedRoot) {
  if (!existsSync(trustedRoot)) fail("trusted-root-unavailable", trustedRoot);
  const rootStat = lstatOrFail(trustedRoot, "trusted-root-unavailable");
  if (!rootStat.isDirectory()) fail("trusted-root-unavailable", trustedRoot);

  const assetsIgnorePath = path.join(trustedRoot, "public", ".assetsignore");
  let rules;
  let publicTree;
  let drizzleTree;
  try {
    rules = parseAssetsIgnore(
      readTextOrFail(assetsIgnorePath, MAX_TEXT_BYTES, "trusted-root-unavailable"),
    );
    publicTree = walkTree(path.join(trustedRoot, "public"), {
      allowHiddenFile: ".assetsignore",
    });
    drizzleTree = walkTree(path.join(trustedRoot, "drizzle"));
  } catch (error) {
    if (error instanceof ArtifactValidationError) fail("trusted-root-unavailable", error.message);
    fail("trusted-root-unavailable", error.message);
  }

  const publicFiles = new Set(
    publicTree.files.filter((file) => !file.ignored).map((file) => file.rel),
  );
  const publicDirs = new Set(publicTree.dirs);
  const trustedMigrations = new Map();
  for (const file of drizzleTree.files) {
    if (NUMBERED_SQL_RE.test(file.rel) && file.rel.split("/").length === 1) {
      trustedMigrations.set(file.rel, readFileSync(file.full));
    }
  }
  if (trustedMigrations.size === 0) fail("trusted-root-unavailable", "no trusted migrations");
  return { rules, publicFiles, publicDirs, trustedMigrations };
}

function assertExpected(expected) {
  const repository = expected?.repository;
  const prNumber = positiveInt(expected?.pr_number);
  const runId = positiveIntString(expected?.run_id);
  const runAttempt = positiveIntString(expected?.run_attempt);
  if (
    typeof repository !== "string" ||
    !REPO_RE.test(repository) ||
    !prNumber ||
    !runId ||
    !runAttempt ||
    !validateMergeSha(expected?.head_sha) ||
    !validateMergeSha(expected?.base_sha) ||
    !validateMergeSha(expected?.merge_sha)
  ) {
    fail("invalid-expected-identity");
  }

  const artifactName = `${ARTIFACT_PREFIX}-${prNumber}-${runId}-${runAttempt}`;
  if (expected.artifact_name !== undefined && expected.artifact_name !== artifactName) {
    fail("identity-mismatch", "artifact name");
  }
  if (repository !== OWNER_REPO) fail("identity-mismatch", "repository");

  let trusted = isTrue(expected.trusted);
  if (expected.author_association !== undefined || expected.author !== undefined) {
    const authorTrusted = isTrustedAuthor(expected.author_association, expected.author);
    if (expected.trusted === undefined) trusted = authorTrusted;
    else if (trusted !== authorTrusted) fail("untrusted-eligibility", "author association");
  }
  if (
    expected.workflow_conclusion !== "success" ||
    parseEnabled(expected.enabled) !== true ||
    !isTrue(expected.eligible) ||
    !trusted
  ) {
    fail("untrusted-eligibility");
  }

  const manifest = buildManifest({
    pr_number: prNumber,
    head_sha: expected.head_sha,
    base_sha: expected.base_sha,
    merge_sha: expected.merge_sha,
    run_id: runId,
    run_attempt: runAttempt,
    repository,
    artifact_name: artifactName,
  });
  return { manifest, artifactName };
}

function assertManifest(artifactDir, expected, manifest) {
  const text = readTextOrFail(
    path.join(artifactDir, "manifest.json"),
    MAX_CONFIG_BYTES,
    "manifest-mismatch",
  );
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    fail("manifest-mismatch", "invalid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail("manifest-mismatch", "invalid manifest object");
  }
  const identity = {
    repository: expected.repository,
    pr_number: manifest.pr_number,
    head_sha: expected.head_sha,
    base_sha: expected.base_sha,
    merge_sha: expected.merge_sha,
    run_id: manifest.run_id,
    run_attempt: manifest.run_attempt,
    artifact_name: manifest.artifact_name,
    vite_preview_sha: expected.merge_sha,
  };
  for (const [key, value] of Object.entries(identity)) {
    if (parsed[key] !== value) fail("identity-mismatch", key);
  }
  try {
    assert.deepEqual(parsed, manifest);
  } catch (error) {
    fail("manifest-mismatch", error.message);
  }
}

function assertConfigs(artifactDir, workerConfig) {
  const artifactConfig = readTextOrFail(
    path.join(artifactDir, "preview-worker.toml"),
    MAX_CONFIG_BYTES,
    "invalid-worker-config",
  );
  if (artifactConfig !== workerConfig) fail("invalid-worker-config", "preview-worker.toml");
  assertNoProductionBindings(artifactConfig);

  const metadataPath = path.join(artifactDir, "worker", "wrangler.toml");
  if (existsSync(metadataPath)) {
    const metadata = readTextOrFail(metadataPath, MAX_CONFIG_BYTES, "invalid-worker-config");
    try {
      assertNoProductionBindings(metadata);
    } catch (error) {
      fail("invalid-worker-config", error.message);
    }
  }
  return workerConfig;
}

function assertWorkerEntry(artifactDir, files, dirs) {
  const entry = path.join(artifactDir, BUNDLED_WORKER_ENTRY);
  if (!files.some((file) => file.rel === BUNDLED_WORKER_ENTRY)) {
    fail("missing-required-file", BUNDLED_WORKER_ENTRY);
  }
  const ignored = [];
  for (const file of files) {
    if (!file.rel.startsWith("worker/") || file.rel === BUNDLED_WORKER_ENTRY) continue;
    if (file.rel === "worker/wrangler.toml") {
      ignored.push(file.rel);
      continue;
    }
    if (IGNORED_WORKER_FILES.has(file.rel)) {
      // Wrangler --dry-run emits a README and a source map beside the bundle.
      // Inspect them as inert text, never stage them.
      const maxBytes = file.rel.endsWith(".map") ? MAX_WORKER_BYTES : MAX_CONFIG_BYTES;
      readTextOrFail(file.full, maxBytes, "unexpected-worker-file");
      ignored.push(file.rel);
      continue;
    }
    fail("unexpected-worker-file", file.rel);
  }
  for (const dir of dirs) {
    if (dir.startsWith("worker/")) fail("unexpected-worker-file", dir);
  }
  const stat = lstatOrFail(entry);
  if (!stat.isFile() || stat.size < MIN_WORKER_BYTES || stat.size > MAX_WORKER_BYTES) {
    fail("invalid-worker-entry", BUNDLED_WORKER_ENTRY);
  }
  const content = readFileSync(entry);
  if (content.includes(0)) fail("invalid-worker-entry", BUNDLED_WORKER_ENTRY);
  return { rel: BUNDLED_WORKER_ENTRY, full: entry, ignored };
}

function assertMigrations(files, dirs, trustedMigrations) {
  const sqlFiles = files.filter((file) => file.rel.startsWith("migrations/"));
  const migrationDirs = dirs.filter((dir) => dir.startsWith("migrations/"));
  for (const dir of migrationDirs) {
    if (dir !== "migrations/meta") fail("invalid-migrations", dir);
  }

  const staged = [];
  const ignored = [];
  for (const file of sqlFiles) {
    const rel = file.rel.slice("migrations/".length);
    if (rel.split("/").length !== 1) {
      if (!rel.startsWith("meta/") || !rel.endsWith(".json")) {
        fail("invalid-migrations", file.rel);
      }
      ignored.push(file.rel);
      continue;
    }
    if (!NUMBERED_SQL_RE.test(rel)) fail("invalid-migrations", file.rel);
    const content = readFileSync(file.full);
    const trusted = trustedMigrations.get(rel);
    if (!trusted || !content.equals(trusted) || content.includes(0)) {
      fail("invalid-migrations", file.rel);
    }
    staged.push({ rel: file.rel, full: file.full });
  }
  // Every filename and byte sequence matched above. Historical IDs have gaps.
  if (staged.length !== trustedMigrations.size) {
    fail("invalid-migrations", "incomplete migration set");
  }
  return { staged, ignored };
}

function isSafeStaticAsset(rel, publicFiles, publicDirs) {
  const segments = rel.split("/");
  const ext = path.posix.extname(rel);
  if (ext === ".map") return false;
  const isLicense = ext === "" && segments[segments.length - 1] === "LICENSE";
  if (!isLicense && !SAFE_STATIC_EXTENSIONS.has(ext)) return false;
  for (const segment of segments) {
    if (!SAFE_SEGMENT_RE.test(segment) || /[ .]$/.test(segment)) return false;
  }
  if (isLicense) return segments[0] === "drawio" && segments.length > 1;
  if (rel === "index.html") return true;
  if (segments.length === 1) return publicFiles.has(rel);
  if (segments[0] === "assets" || segments[0] === "drawio") return true;
  return publicDirs.has(segments[0]) && publicFiles.has(rel);
}

function assertStaticAssets(files, dirs, { rules, publicFiles, publicDirs }) {
  const prefix = "dist-hosted/";
  for (const dir of dirs) {
    if (!dir.startsWith(prefix)) continue;
    const rel = dir.slice(prefix.length);
    const top = rel.split("/")[0];
    if (top !== "assets" && top !== "drawio" && !publicDirs.has(top)) {
      fail("unwhitelisted-static-asset", dir);
    }
  }

  const staged = [];
  const ignored = [];
  for (const file of files) {
    if (!file.rel.startsWith(prefix)) continue;
    if (file.ignored) {
      ignored.push(file.rel);
      continue;
    }
    const rel = file.rel.slice(prefix.length);
    if (isIgnored(rel, rules)) {
      ignored.push(file.rel);
      continue;
    }
    if (!isSafeStaticAsset(rel, publicFiles, publicDirs)) {
      fail("unwhitelisted-static-asset", file.rel);
    }
    staged.push(file);
  }

  const byRel = new Map(staged.map((file) => [file.rel, file]));
  const index = byRel.get("dist-hosted/index.html");
  if (!index) fail("missing-required-file", "dist-hosted/index.html");
  const html = readTextOrFail(index.full, MAX_TEXT_BYTES, "invalid-index-html");
  if (!/<!doctype\s+html|<html[\s>]/i.test(html)) fail("invalid-index-html");

  const drawioIndex = byRel.get("dist-hosted/drawio/index.html");
  const bootstrap = byRel.get("dist-hosted/drawio-bootstrap.js");
  if (!drawioIndex || !bootstrap) fail("missing-required-file", "dist-hosted assets");
  const drawioHtml = readTextOrFail(drawioIndex.full, MAX_TEXT_BYTES, "invalid-drawio-assets");
  if (!drawioHtml.includes("/drawio-bootstrap.js")) fail("invalid-drawio-assets", "bootstrap tag");
  const bootstrapStat = lstatOrFail(bootstrap.full);
  if (bootstrapStat.size === 0) fail("invalid-drawio-assets", "empty bootstrap");
  readTextOrFail(bootstrap.full, MAX_TEXT_BYTES, "invalid-drawio-assets");
  if (staged.filter((file) => file.rel.startsWith("dist-hosted/drawio/")).length < 2) {
    fail("invalid-drawio-assets", "drawio webapp assets");
  }
  return { staged, ignored };
}

function isInside(child, parent) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * Resolve the physical path of a directory, including existing ancestors, so
 * symlinks and Windows junctions cannot disguise a staging/artifact overlap.
 */
function physicalPath(target) {
  const absolute = path.resolve(target);
  const pending = [];
  let current = absolute;
  while (true) {
    try {
      return path.join(realpathSync(current), ...pending);
    } catch (error) {
      try {
        lstatSync(current);
        // Exists as a broken link or inaccessible entry: never traverse it.
        fail("unsafe-staging-dir", target);
      } catch (statError) {
        if (statError instanceof ArtifactValidationError) throw statError;
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") {
          fail("unsafe-staging-dir", target);
        }
      }
      const parent = path.dirname(current);
      const name = path.basename(current);
      if (parent === current || !name) fail("unsafe-staging-dir", target);
      pending.unshift(name);
      current = parent;
    }
  }
}

function prepareStaging(stagingDir, artifactDir) {
  const physicalArtifact = physicalPath(artifactDir);
  const owned = stagingDir === undefined || stagingDir === null;
  const target = owned ? mkdtempSync(path.join(tmpdir(), "notable-preview-staging-")) : stagingDir;
  if (typeof target !== "string" || target === "") fail("unsafe-staging-dir", target);
  const physicalTarget = physicalPath(target);
  if (isInside(physicalTarget, physicalArtifact) || isInside(physicalArtifact, physicalTarget)) {
    if (owned) rmSync(physicalTarget, { recursive: true, force: true });
    fail("unsafe-staging-dir", target);
  }
  const stat = existsSync(target) ? lstatOrFail(target, "unsafe-staging-dir") : null;
  if (stat) {
    if (stat.isSymbolicLink() || !stat.isDirectory()) fail("unsafe-staging-dir", target);
    if (readdirSync(target).length > 0) fail("unsafe-staging-dir", target);
  }
  return { target, owned, physicalTarget };
}

function stageFiles(target, staged, copy = copyFileSync) {
  mkdirSync(target, { recursive: true });
  const createdFiles = [];
  const createdDirs = [];
  function ensureDir(dir) {
    if (existsSync(dir)) return;
    const parent = path.dirname(dir);
    if (parent !== dir) ensureDir(parent);
    mkdirSync(dir);
    createdDirs.push(dir);
  }
  try {
    for (const file of staged) {
      const dest = path.join(target, ...file.rel.split("/"));
      ensureDir(path.dirname(dest));
      createdFiles.push(dest);
      copy(file.full, dest);
    }
  } catch (error) {
    // Remove only entries staged by this attempt; never recursively delete
    // caller-owned paths.
    for (const dest of createdFiles) {
      try {
        rmSync(dest, { force: true });
      } catch {}
    }
    for (let i = createdDirs.length - 1; i >= 0; i -= 1) {
      try {
        rmdirSync(createdDirs[i]);
      } catch {}
    }
    throw error;
  }
}

/**
 * Validate an extracted preview artifact against independent trusted facts and
 * return a sanitized staging tree. Throws `ArtifactValidationError` on failure.
 */
export function validateArtifact({
  artifactDir,
  trustedRoot = process.cwd(),
  expected = {},
  stagingDir = null,
  copyFile = copyFileSync,
} = {}) {
  const { manifest } = assertExpected(expected);
  const workerConfig = previewWorkerConfig({
    main: `./${BUNDLED_WORKER_ENTRY}`,
    assetsDir: "./dist-hosted",
  });

  if (!artifactDir || !existsSync(artifactDir)) fail("artifact-unavailable", artifactDir);
  const rootStat = lstatOrFail(artifactDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) fail("symlink", artifactDir);

  const trusted = loadTrustedRoot(trustedRoot);
  const { files, dirs } = walkTree(artifactDir, { allowHiddenFile: "dist-hosted/.assetsignore" });
  const rootEntries = readdirSync(artifactDir).sort();
  const allowedRoots = [...ARTIFACT_ROOT_ENTRIES].sort();
  for (const entry of rootEntries) {
    if (!allowedRoots.includes(entry)) fail("unexpected-root-entry", entry);
  }
  for (const entry of allowedRoots) {
    if (!rootEntries.includes(entry)) fail("unexpected-root-entry", `missing ${entry}`);
  }

  assertManifest(artifactDir, expected, manifest);
  assertConfigs(artifactDir, workerConfig);
  const worker = assertWorkerEntry(artifactDir, files, dirs);
  const migrations = assertMigrations(files, dirs, trusted.trustedMigrations);
  const assets = assertStaticAssets(files, dirs, trusted);

  const staged = [worker, ...migrations.staged, ...assets.staged];
  for (const file of staged) {
    if (!/\.(?:m?js|css|html)$/i.test(file.rel)) continue;
    if (/sourceMappingURL\s*=\s*data:/i.test(readFileSync(file.full, "utf8"))) {
      fail("inline-source-map", file.rel);
    }
  }
  const ignored = [...worker.ignored, ...migrations.ignored, ...assets.ignored].sort();
  const { target, owned, physicalTarget } = prepareStaging(stagingDir, artifactDir);
  try {
    stageFiles(physicalTarget, staged, copyFile);
  } catch (error) {
    // Only a freshly created private staging tree may be removed recursively.
    if (owned) rmSync(physicalTarget, { recursive: true, force: true });
    fail("staging-failed", error.message);
  }

  return {
    ok: true,
    reason: "valid",
    manifest,
    stagingDir: target,
    workerConfig,
    stagedFiles: staged.map((file) => file.rel).sort(),
    ignoredFiles: ignored,
  };
}

function main() {
  const env = process.env;
  const expected = {
    repository: env.PREVIEW_EXPECTED_REPOSITORY ?? env.GITHUB_REPOSITORY,
    pr_number: env.PREVIEW_PR_NUMBER,
    head_sha: env.PREVIEW_HEAD_SHA,
    base_sha: env.PREVIEW_BASE_SHA,
    merge_sha: env.PREVIEW_MERGE_SHA,
    run_id: env.PREVIEW_RUN_ID,
    run_attempt: env.PREVIEW_RUN_ATTEMPT,
    artifact_name: env.PREVIEW_ARTIFACT_NAME,
    workflow_conclusion: env.PREVIEW_WORKFLOW_CONCLUSION,
    trusted: env.PREVIEW_TRUSTED,
    eligible: env.PREVIEW_ELIGIBLE,
    enabled: env.PREVIEW_ENABLED,
    author_association: env.PREVIEW_AUTHOR_ASSOCIATION,
    author: env.PREVIEW_AUTHOR_LOGIN
      ? { login: env.PREVIEW_AUTHOR_LOGIN, type: env.PREVIEW_AUTHOR_TYPE }
      : undefined,
  };
  const outputs = {
    validated: "false",
    reason: "validation-failed",
    staging_dir: "",
    merge_sha: "",
    artifact_name: "",
    pr_number: "",
  };
  try {
    const result = validateArtifact({
      artifactDir: env.PREVIEW_ARTIFACT_DIR,
      trustedRoot: env.PREVIEW_TRUSTED_ROOT || process.cwd(),
      expected,
      stagingDir: env.PREVIEW_STAGING_DIR || null,
    });
    if (env.PREVIEW_WORKER_CONFIG) {
      writeFileSync(env.PREVIEW_WORKER_CONFIG, result.workerConfig, "utf8");
    }
    Object.assign(outputs, {
      validated: "true",
      reason: result.reason,
      staging_dir: result.stagingDir,
      merge_sha: result.manifest.merge_sha,
      artifact_name: result.manifest.artifact_name,
      pr_number: String(result.manifest.pr_number),
    });
    writeOutputs(outputs, env.GITHUB_OUTPUT);
    process.stdout.write(`preview artifact validated: ${result.stagingDir}\n`);
  } catch (error) {
    outputs.reason = error instanceof ArtifactValidationError ? error.reason : "validation-failed";
    if (env.GITHUB_OUTPUT) writeOutputs(outputs, env.GITHUB_OUTPUT);
    process.stderr.write(`preview artifact validation failed: ${outputs.reason}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
