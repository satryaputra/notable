import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildManifest, previewWorkerConfig } from "./build-artifact.mjs";
import {
  ARTIFACT_ROOT_ENTRIES,
  assertSafeRelativePath,
  parseAssetsIgnore,
  validateArtifact,
} from "./validate-artifact.mjs";

const HEAD = "1111111111111111111111111111111111111111";
const BASE = "2222222222222222222222222222222222222222";
const MERGE = "3333333333333333333333333333333333333333";
const REPO = "satryaputra/notable";
const PR = 62;
const RUN_ID = "12345";
const RUN_ATTEMPT = "1";
const ARTIFACT_NAME = `notable-preview-${PR}-${RUN_ID}-${RUN_ATTEMPT}`;
const ASSETS_IGNORE = `# Ignore development maps and drawio server files
**/*.map
/drawio/WEB-INF/
/drawio/META-INF/
/drawio/INKWELL_DRAWIO_VERSION.txt
`;
const WORKER_JS = `"use strict";\nexport default { fetch() { return new Response("preview"); } };\n`;
const SQL_0 = "CREATE TABLE files (id TEXT PRIMARY KEY);\n";
const SQL_1 = "ALTER TABLE files ADD COLUMN kind TEXT;\n";
const DRAWIO_HTML = `<!doctype html><html><body><script src="js/main.js"></script>
<script src="/drawio-bootstrap.js"></script></body></html>
`;

function write(file, data) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, data, "utf8");
}

function expected(overrides = {}) {
  return {
    repository: REPO,
    pr_number: PR,
    head_sha: HEAD,
    base_sha: BASE,
    merge_sha: MERGE,
    run_id: RUN_ID,
    run_attempt: RUN_ATTEMPT,
    artifact_name: ARTIFACT_NAME,
    workflow_conclusion: "success",
    trusted: true,
    eligible: true,
    enabled: "true",
    ...overrides,
  };
}

/** Create a trusted checkout plus a faithful extracted preview artifact. */
function makeFixture(t, overrides = {}) {
  const base = mkdtempSync(path.join(tmpdir(), "notable-validate-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const trustedRoot = path.join(base, "trusted");
  const artifactDir = path.join(base, "artifact");
  const stagingDir = path.join(base, "staging");

  write(path.join(trustedRoot, "public", ".assetsignore"), ASSETS_IGNORE);
  write(path.join(trustedRoot, "public", "favicon.svg"), "<svg/>");
  write(path.join(trustedRoot, "public", "manifest.webmanifest"), "{}");
  write(path.join(trustedRoot, "public", "drawio-bootstrap.js"), "// bootstrap\n");
  write(path.join(trustedRoot, "drizzle", "0000_init.sql"), SQL_0);
  write(path.join(trustedRoot, "drizzle", "0001_scene_kind.sql"), SQL_1);
  write(path.join(trustedRoot, "drizzle", "meta", "_journal.json"), "{}");

  const manifest = buildManifest(expected());
  write(path.join(artifactDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  write(
    path.join(artifactDir, "preview-worker.toml"),
    previewWorkerConfig({ main: "./worker/index.js", assetsDir: "./dist-hosted" }),
  );
  write(path.join(artifactDir, "worker", "index.js"), WORKER_JS);
  write(
    path.join(artifactDir, "worker", "wrangler.toml"),
    'name = "notable-preview"\nmain = "worker/index.js"\n',
  );
  write(path.join(artifactDir, "migrations", "0000_init.sql"), SQL_0);
  write(path.join(artifactDir, "migrations", "0001_scene_kind.sql"), SQL_1);
  write(path.join(artifactDir, "migrations", "meta", "_journal.json"), "{}");

  const dist = path.join(artifactDir, "dist-hosted");
  write(path.join(dist, "index.html"), "<!doctype html><html><body>preview</body></html>\n");
  write(path.join(dist, "favicon.svg"), "<svg/>");
  write(path.join(dist, "manifest.webmanifest"), "{}");
  write(path.join(dist, "drawio-bootstrap.js"), "// bootstrap\n");
  write(path.join(dist, ".assetsignore"), ASSETS_IGNORE);
  write(path.join(dist, "assets", "index-abc.js"), "// bundle\n");
  write(path.join(dist, "assets", "index-abc.css"), "body{}\n");
  write(path.join(dist, "assets", "index-abc.js.map"), "{}");
  write(path.join(dist, "drawio", "index.html"), DRAWIO_HTML);
  write(path.join(dist, "drawio", "js", "main.js"), "// drawio\n");
  write(path.join(dist, "drawio", "js", "main.js.map"), "{}");
  write(path.join(dist, "drawio", "WEB-INF", "web.xml"), "<web-app/>");
  write(path.join(dist, "drawio", "META-INF", "MANIFEST.MF"), "Manifest-Version: 1.0\n");
  write(path.join(dist, "drawio", "INKWELL_DRAWIO_VERSION.txt"), "drawio 5dc0133\n");

  return { base, trustedRoot, artifactDir, stagingDir, dist, ...overrides };
}

it("stages the repository's complete SQL history including gaps in migration numbers", (t) => {
  const { trustedRoot, artifactDir, stagingDir } = makeFixture(t);
  const source = fileURLToPath(new URL("../../drizzle/", import.meta.url));
  const names = readdirSync(source)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  for (const name of names) {
    const sql = readFileSync(path.join(source, name));
    write(path.join(trustedRoot, "drizzle", name), sql);
    write(path.join(artifactDir, "migrations", name), sql);
  }
  validateArtifact({ artifactDir, trustedRoot, stagingDir, expected: expected() });
  assert.deepEqual(collectFiles(path.join(stagingDir, "migrations")), names);
  for (const name of names) {
    assert.deepEqual(
      readFileSync(path.join(stagingDir, "migrations", name)),
      readFileSync(path.join(source, name)),
    );
  }
});

function collectFiles(dir) {
  const files = [];
  function walk(current, prefix = "") {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else files.push(rel);
    }
  }
  walk(dir);
  return files.sort();
}

function expectFailure(fn, reason) {
  assert.throws(fn, (error) => {
    assert.equal(error.reason, reason, `expected ${reason}, got ${error.reason}: ${error.message}`);
    return true;
  });
}

function assertEmptyOrMissing(dir) {
  if (existsSync(dir)) assert.deepEqual(readdirSync(dir), []);
}

function createSymlink(target, link, type) {
  try {
    symlinkSync(target, link, type);
    return true;
  } catch (error) {
    if (process.platform === "win32" && error.code === "EPERM") return false;
    throw error;
  }
}

describe("safe relative path checks", () => {
  it("accepts ordinary relative POSIX paths", () => {
    for (const value of ["index.html", "dist-hosted/assets/index-abc.js", "worker/index.js"]) {
      assert.equal(assertSafeRelativePath(value), value);
    }
  });

  it("rejects absolute, traversing, hidden, backslash and control paths", () => {
    for (const value of [
      "",
      "/abs",
      "C:\\repo\\file",
      "../escape",
      "dist/../escape",
      "dist/./file",
      "dist//file",
      ".env",
      "dist/.hidden/file",
      "a\\b",
      "a\0b",
      "a\nb",
    ]) {
      assert.throws(() => assertSafeRelativePath(value));
    }
  });
});

describe("trusted static asset exclusion rules", () => {
  it("parses the repository assetsignore patterns", () => {
    const rules = parseAssetsIgnore(ASSETS_IGNORE);
    assert.equal(
      rules.some((rule) => rule.exclude("assets/index.js.map")),
      true,
    );
    assert.equal(
      rules.some((rule) => rule.exclude("drawio/WEB-INF/web.xml")),
      true,
    );
    assert.equal(
      rules.some((rule) => rule.exclude("drawio/META-INF/MANIFEST.MF")),
      true,
    );
    assert.equal(
      rules.some((rule) => rule.exclude("drawio/INKWELL_DRAWIO_VERSION.txt")),
      true,
    );
    assert.equal(
      rules.some((rule) => rule.exclude("drawio/js/main.js")),
      false,
    );
  });

  it("fails closed on unsupported assetsignore patterns", () => {
    for (const rule of ["*.php", "/assets/*.js", "/drawio/?/", "/[ab].js"])
      assert.throws(() => parseAssetsIgnore(rule), /unsupported/i);
  });
});

describe("trusted offline artifact validation", () => {
  for (const rel of [
    "worker/index.js",
    "dist-hosted/assets/index-abc.css",
    "dist-hosted/assets/index-abc.js",
  ]) {
    it(`rejects embedded source maps in ${rel}`, (t) => {
      const { trustedRoot, artifactDir, stagingDir } = makeFixture(t);
      write(
        path.join(artifactDir, rel),
        `${WORKER_JS}/*# sourceMappingURL=data:application/json;base64,e30= */`,
      );
      expectFailure(
        () => validateArtifact({ trustedRoot, artifactDir, stagingDir, expected: expected() }),
        "inline-source-map",
      );
    });
  }

  it("stages only the worker entry, numbered SQL and whitelisted static assets", (t) => {
    const { trustedRoot, artifactDir, stagingDir } = makeFixture(t);
    const result = validateArtifact({
      artifactDir,
      trustedRoot,
      expected: expected(),
      stagingDir,
    });

    assert.equal(result.ok, true);
    assert.equal(result.reason, "valid");
    assert.equal(result.stagingDir, stagingDir);
    assert.equal(result.manifest.merge_sha, MERGE);
    assert.match(result.workerConfig, /name = "notable-preview"/);
    assert.match(result.workerConfig, /main = "\.\/worker\/index\.js"/);

    assert.deepEqual(collectFiles(stagingDir), [
      "dist-hosted/assets/index-abc.css",
      "dist-hosted/assets/index-abc.js",
      "dist-hosted/drawio-bootstrap.js",
      "dist-hosted/drawio/index.html",
      "dist-hosted/drawio/js/main.js",
      "dist-hosted/favicon.svg",
      "dist-hosted/index.html",
      "dist-hosted/manifest.webmanifest",
      "migrations/0000_init.sql",
      "migrations/0001_scene_kind.sql",
      "worker/index.js",
    ]);
    assert.equal(readFileSync(path.join(stagingDir, "worker", "index.js"), "utf8"), WORKER_JS);
    assert.equal(
      readFileSync(path.join(stagingDir, "migrations", "0001_scene_kind.sql"), "utf8"),
      SQL_1,
    );
    assert.equal(
      readFileSync(path.join(stagingDir, "dist-hosted", "index.html"), "utf8"),
      readFileSync(path.join(artifactDir, "dist-hosted", "index.html"), "utf8"),
    );
    assert.equal(lstatSync(path.join(stagingDir, "worker", "index.js")).isSymbolicLink(), false);
    assert.deepEqual(ARTIFACT_ROOT_ENTRIES, [
      "dist-hosted",
      "manifest.json",
      "migrations",
      "preview-worker.toml",
      "worker",
    ]);
  });

  it("honours additional exclusion rules from the trusted repository", (t) => {
    const { trustedRoot, artifactDir, stagingDir, dist } = makeFixture(t);
    write(
      path.join(trustedRoot, "public", ".assetsignore"),
      `${ASSETS_IGNORE}/drawio/js/main.js\n`,
    );
    write(path.join(dist, "drawio", "css", "ignored.css"), "body{}\n");

    const result = validateArtifact({
      artifactDir,
      trustedRoot,
      expected: expected(),
      stagingDir,
    });
    assert.equal(collectFiles(stagingDir).includes("dist-hosted/drawio/js/main.js"), false);
    assert.equal(result.ignoredFiles.includes("dist-hosted/drawio/js/main.js"), true);
  });
});

describe("identity and trusted eligibility", () => {
  for (const [field, value] of [
    ["repository", "other/notable"],
    ["pr_number", 63],
    ["head_sha", "4".repeat(40)],
    ["base_sha", "5".repeat(40)],
    ["merge_sha", "6".repeat(40)],
    ["run_id", "99999"],
    ["run_attempt", "2"],
    ["artifact_name", "notable-preview-62-12345-2"],
  ]) {
    it(`rejects mismatched expected ${field}`, (t) => {
      const { trustedRoot, artifactDir, stagingDir } = makeFixture(t);
      expectFailure(
        () =>
          validateArtifact({
            artifactDir,
            trustedRoot,
            expected: expected({ [field]: value }),
            stagingDir,
          }),
        "identity-mismatch",
      );
      assertEmptyOrMissing(stagingDir);
    });
  }

  it("rejects malformed SHAs, run identity and repository slugs", (t) => {
    const { trustedRoot, artifactDir, stagingDir } = makeFixture(t);
    for (const overrides of [
      { merge_sha: "A".repeat(40) },
      { head_sha: "abc" },
      { pr_number: "0" },
      { run_id: "0" },
      { repository: "../notable" },
    ]) {
      expectFailure(
        () =>
          validateArtifact({
            artifactDir,
            trustedRoot,
            expected: expected(overrides),
            stagingDir,
          }),
        "invalid-expected-identity",
      );
    }
  });

  it("requires the trusted workflow conclusion and eligibility facts", (t) => {
    const { trustedRoot, artifactDir, stagingDir } = makeFixture(t);
    for (const overrides of [
      { workflow_conclusion: "failure" },
      { workflow_conclusion: "skipped" },
      { workflow_conclusion: undefined },
      { trusted: false },
      { trusted: undefined },
      { eligible: false },
      { enabled: "TRUE" },
      { author_association: "CONTRIBUTOR", author: { login: "stranger", type: "User" } },
      { author_association: "MEMBER", author: { login: "dependabot[bot]", type: "Bot" } },
    ]) {
      expectFailure(
        () =>
          validateArtifact({
            artifactDir,
            trustedRoot,
            expected: expected(overrides),
            stagingDir,
          }),
        "untrusted-eligibility",
      );
    }
  });

  it("derives trusted authorship from association and user when explicitly supplied", (t) => {
    const { trustedRoot, artifactDir, stagingDir } = makeFixture(t);
    const result = validateArtifact({
      artifactDir,
      trustedRoot,
      expected: expected({
        trusted: undefined,
        author_association: "MEMBER",
        author: { login: "satryaputra", type: "User" },
      }),
      stagingDir,
    });
    assert.equal(result.ok, true);
  });

  it("rejects tampered or unexpected manifest fields", (t) => {
    const { trustedRoot, artifactDir, stagingDir } = makeFixture(t);
    for (const { mutate, reason } of [
      {
        mutate: (m) => {
          m.vite_preview_sha = HEAD;
        },
        reason: "identity-mismatch",
      },
      {
        mutate: (m) => {
          m.paths.spa = "../dist-hosted";
        },
        reason: "manifest-mismatch",
      },
      {
        mutate: (m) => {
          m.worker_entry = "worker/evil.js";
        },
        reason: "manifest-mismatch",
      },
      {
        mutate: (m) => {
          m.worker_name = "notable";
        },
        reason: "manifest-mismatch",
      },
      {
        mutate: (m) => {
          m.build_mode = "self-hosted";
        },
        reason: "manifest-mismatch",
      },
      {
        mutate: (m) => {
          m.drawio_assets = false;
        },
        reason: "manifest-mismatch",
      },
      {
        mutate: (m) => {
          m.schema = 2;
        },
        reason: "manifest-mismatch",
      },
      {
        mutate: (m) => {
          m.extra = "smuggled";
        },
        reason: "manifest-mismatch",
      },
    ]) {
      const manifest = buildManifest(expected());
      mutate(manifest);
      write(path.join(artifactDir, "manifest.json"), JSON.stringify(manifest));
      expectFailure(
        () => validateArtifact({ artifactDir, trustedRoot, expected: expected(), stagingDir }),
        reason,
      );
    }
  });
});

describe("artifact structure, paths and required files", () => {
  it("rejects unexpected root entries and missing root entries", (t) => {
    const { trustedRoot, artifactDir, stagingDir } = makeFixture(t);
    write(path.join(artifactDir, "evil.txt"), "payload");
    expectFailure(
      () => validateArtifact({ artifactDir, trustedRoot, expected: expected(), stagingDir }),
      "unexpected-root-entry",
    );

    const second = makeFixture(t);
    rmSync(path.join(second.artifactDir, "preview-worker.toml"));
    expectFailure(
      () =>
        validateArtifact({
          artifactDir: second.artifactDir,
          trustedRoot: second.trustedRoot,
          expected: expected(),
          stagingDir: second.stagingDir,
        }),
      "unexpected-root-entry",
    );
  });

  it("rejects symlinks anywhere in the artifact", (t) => {
    const { trustedRoot, artifactDir, stagingDir, dist } = makeFixture(t);
    assert.equal(
      createSymlink(path.join(trustedRoot, "public"), path.join(dist, "linked"), "junction"),
      true,
    );
    expectFailure(
      () => validateArtifact({ artifactDir, trustedRoot, expected: expected(), stagingDir }),
      "symlink",
    );

    const fileLink = makeFixture(t);
    write(path.join(fileLink.dist, "outside.txt"), "secret");
    rmSync(path.join(fileLink.dist, "favicon.svg"));
    if (
      createSymlink(
        path.join(fileLink.dist, "outside.txt"),
        path.join(fileLink.dist, "favicon.svg"),
      )
    ) {
      expectFailure(
        () =>
          validateArtifact({
            artifactDir: fileLink.artifactDir,
            trustedRoot: fileLink.trustedRoot,
            expected: expected(),
            stagingDir: fileLink.stagingDir,
          }),
        "symlink",
      );
    }

    const nested = makeFixture(t);
    rmSync(path.join(nested.artifactDir, "worker", "index.js"));
    if (
      createSymlink(
        path.join(nested.trustedRoot, "public", "drawio-bootstrap.js"),
        path.join(nested.artifactDir, "worker", "index.js"),
      )
    ) {
      expectFailure(
        () =>
          validateArtifact({
            artifactDir: nested.artifactDir,
            trustedRoot: nested.trustedRoot,
            expected: expected(),
            stagingDir: nested.stagingDir,
          }),
        "symlink",
      );
    }
  });

  it("rejects a symlinked artifact root", (t) => {
    const { trustedRoot, artifactDir, base, stagingDir } = makeFixture(t);
    const link = path.join(base, "artifact-link");
    symlinkSync(artifactDir, link, "junction");
    expectFailure(
      () => validateArtifact({ artifactDir: link, trustedRoot, expected: expected(), stagingDir }),
      "symlink",
    );
  });

  it("rejects hidden files outside the ignored assetsignore entry", (t) => {
    const { trustedRoot, artifactDir, stagingDir, dist } = makeFixture(t);
    write(path.join(dist, ".env"), "SECRET=1");
    expectFailure(
      () => validateArtifact({ artifactDir, trustedRoot, expected: expected(), stagingDir }),
      "hidden-file",
    );
  });

  it("requires a real worker entry and rejects extra files in worker/", (t) => {
    const { trustedRoot, artifactDir, stagingDir } = makeFixture(t);
    rmSync(path.join(artifactDir, "worker", "index.js"));
    expectFailure(
      () => validateArtifact({ artifactDir, trustedRoot, expected: expected(), stagingDir }),
      "missing-required-file",
    );

    const empty = makeFixture(t);
    write(path.join(empty.artifactDir, "worker", "index.js"), "");
    expectFailure(
      () =>
        validateArtifact({
          artifactDir: empty.artifactDir,
          trustedRoot: empty.trustedRoot,
          expected: expected(),
          stagingDir: empty.stagingDir,
        }),
      "invalid-worker-entry",
    );

    const extra = makeFixture(t);
    write(path.join(extra.artifactDir, "worker", "evil.js"), "throw new Error('boom')");
    expectFailure(
      () =>
        validateArtifact({
          artifactDir: extra.artifactDir,
          trustedRoot: extra.trustedRoot,
          expected: expected(),
          stagingDir: extra.stagingDir,
        }),
      "unexpected-worker-file",
    );
  });

  it("requires real hosted index.html, drawio index and bootstrap", (t) => {
    const cases = [
      {
        mutate: (dist) => rmSync(path.join(dist, "index.html")),
        reason: "missing-required-file",
      },
      {
        mutate: (dist) => write(path.join(dist, "index.html"), "not html"),
        reason: "invalid-index-html",
      },
      {
        mutate: (dist) => rmSync(path.join(dist, "drawio", "index.html")),
        reason: "missing-required-file",
      },
      {
        mutate: (dist) =>
          write(path.join(dist, "drawio", "index.html"), "<html>no bootstrap</html>"),
        reason: "invalid-drawio-assets",
      },
      {
        mutate: (dist) => rmSync(path.join(dist, "drawio-bootstrap.js")),
        reason: "missing-required-file",
      },
      {
        mutate: (dist) => write(path.join(dist, "drawio-bootstrap.js"), ""),
        reason: "invalid-drawio-assets",
      },
    ];
    for (const { mutate, reason } of cases) {
      const { trustedRoot, artifactDir, stagingDir, dist } = makeFixture(t);
      mutate(dist);
      expectFailure(
        () => validateArtifact({ artifactDir, trustedRoot, expected: expected(), stagingDir }),
        reason,
      );
    }
  });

  it("requires the exact numbered migrations matching the trusted repository", (t) => {
    const cases = [
      {
        mutate: (dir) => rmSync(path.join(dir, "migrations", "0000_init.sql")),
        reason: "invalid-migrations",
      },
      {
        mutate: (dir) => write(path.join(dir, "migrations", "0002_extra.sql"), SQL_0),
        reason: "invalid-migrations",
      },
      {
        mutate: (dir) => write(path.join(dir, "migrations", "0000_init.sql"), "DROP TABLE files;"),
        reason: "invalid-migrations",
      },
      {
        mutate: (dir) => write(path.join(dir, "migrations", "notes.txt"), "untrusted"),
        reason: "invalid-migrations",
      },
    ];
    for (const { mutate, reason } of cases) {
      const { trustedRoot, artifactDir, stagingDir } = makeFixture(t);
      mutate(artifactDir);
      expectFailure(
        () => validateArtifact({ artifactDir, trustedRoot, expected: expected(), stagingDir }),
        reason,
      );
    }
  });
});

describe("config and static asset whitelist", () => {
  it("rejects artifact configs with production bindings or altered contents", (t) => {
    const { trustedRoot, artifactDir, stagingDir } = makeFixture(t);
    write(
      path.join(artifactDir, "preview-worker.toml"),
      'name = "notable-preview"\n[[d1_databases]]\ndatabase_id = "abc"\n',
    );
    expectFailure(
      () => validateArtifact({ artifactDir, trustedRoot, expected: expected(), stagingDir }),
      "invalid-worker-config",
    );

    const metadata = makeFixture(t);
    write(
      path.join(metadata.artifactDir, "worker", "wrangler.toml"),
      'name = "notable-preview"\n[triggers]\ncrons = ["0 4 * * *"]\n',
    );
    expectFailure(
      () =>
        validateArtifact({
          artifactDir: metadata.artifactDir,
          trustedRoot: metadata.trustedRoot,
          expected: expected(),
          stagingDir: metadata.stagingDir,
        }),
      "invalid-worker-config",
    );
  });

  it("rejects static assets outside the trusted whitelist", (t) => {
    const cases = [
      { file: "evil.js", data: "// untrusted", reason: "unwhitelisted-static-asset" },
      { file: "assets/evil.php", data: "<?php", reason: "unwhitelisted-static-asset" },
      { file: "drawio/shell.sh", data: "rm -rf /", reason: "unwhitelisted-static-asset" },
      { file: "extra/nested.svg", data: "<svg/>", reason: "unwhitelisted-static-asset" },
    ];
    for (const { file, data, reason } of cases) {
      const { trustedRoot, artifactDir, stagingDir, dist } = makeFixture(t);
      write(path.join(dist, file), data);
      expectFailure(
        () => validateArtifact({ artifactDir, trustedRoot, expected: expected(), stagingDir }),
        reason,
      );
    }
  });

  it("fails closed when the trusted repository has no assetsignore or unsupported rules", (t) => {
    const missing = makeFixture(t);
    rmSync(path.join(missing.trustedRoot, "public", ".assetsignore"));
    expectFailure(
      () =>
        validateArtifact({
          artifactDir: missing.artifactDir,
          trustedRoot: missing.trustedRoot,
          expected: expected(),
          stagingDir: missing.stagingDir,
        }),
      "trusted-root-unavailable",
    );

    const unsupported = makeFixture(t);
    write(path.join(unsupported.trustedRoot, "public", ".assetsignore"), "*.php\n");
    expectFailure(
      () =>
        validateArtifact({
          artifactDir: unsupported.artifactDir,
          trustedRoot: unsupported.trustedRoot,
          expected: expected(),
          stagingDir: unsupported.stagingDir,
        }),
      "trusted-root-unavailable",
    );
  });
});

describe("staging tree hygiene", () => {
  it("refuses to stage inside the artifact or into a non-empty directory", (t) => {
    const { trustedRoot, artifactDir, stagingDir } = makeFixture(t);
    expectFailure(
      () =>
        validateArtifact({
          artifactDir,
          trustedRoot,
          expected: expected(),
          stagingDir: path.join(artifactDir, "staging"),
        }),
      "unsafe-staging-dir",
    );

    write(path.join(stagingDir, "existing.txt"), "old");
    expectFailure(
      () => validateArtifact({ artifactDir, trustedRoot, expected: expected(), stagingDir }),
      "unsafe-staging-dir",
    );
  });

  it("accepts real drawio asset names with spaces and safe punctuation", () => {
    for (const value of [
      "drawio/img/lib/allied_telesis/computer_and_terminals/Personal Computer Wireless.svg",
      "drawio/img/lib/mscae/Azure API for FHIR.svg",
      "drawio/img/lib/azure2/other/Cloud_Services_(extended_support).svg",
      "drawio/img/lib/sap/SAP_BTP,_ABAP_environment.svg",
    ]) {
      assert.equal(assertSafeRelativePath(value), value);
    }
    for (const value of [
      "drawio/Personal Computer.svg ",
      "drawio/evil;svg",
      "drawio/$(whoami).svg",
      "drawio/file'name.svg",
      "drawio/..hidden.svg",
    ]) {
      assert.throws(() => assertSafeRelativePath(value), /unsafe-path/);
    }
  });

  it("writes sanitized outputs from the CLI without executing artifact code", (t) => {
    const { trustedRoot, artifactDir, stagingDir } = makeFixture(t);
    write(
      path.join(artifactDir, "worker", "index.js"),
      "process.exit(99);\n// Must never be imported or executed by the validator.\n",
    );
    const outputFile = path.join(trustedRoot, "outputs.txt");
    const script = fileURLToPath(new URL("./validate-artifact.mjs", import.meta.url));
    const result = spawnSync(process.execPath, [script], {
      encoding: "utf8",
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !key.startsWith("PREVIEW_")),
        ),
        PREVIEW_ARTIFACT_DIR: artifactDir,
        PREVIEW_TRUSTED_ROOT: trustedRoot,
        PREVIEW_STAGING_DIR: stagingDir,
        PREVIEW_EXPECTED_REPOSITORY: REPO,
        PREVIEW_PR_NUMBER: String(PR),
        PREVIEW_HEAD_SHA: HEAD,
        PREVIEW_BASE_SHA: BASE,
        PREVIEW_MERGE_SHA: MERGE,
        PREVIEW_RUN_ID: RUN_ID,
        PREVIEW_RUN_ATTEMPT: RUN_ATTEMPT,
        PREVIEW_ARTIFACT_NAME: ARTIFACT_NAME,
        PREVIEW_WORKFLOW_CONCLUSION: "success",
        PREVIEW_TRUSTED: "true",
        PREVIEW_ELIGIBLE: "true",
        PREVIEW_ENABLED: "true",
        GITHUB_OUTPUT: outputFile,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const outputs = readFileSync(outputFile, "utf8");
    assert.match(outputs, /validated=true/);
    assert.match(outputs, /merge_sha=3333333333333333333333333333333333333333/);
    assert.equal(collectFiles(stagingDir).includes("worker/index.js"), true);
  });
});

describe("staging path ownership and physical overlap", () => {
  it("rejects an output inside the artifact even when its name starts with two dots", (t) => {
    const { trustedRoot, artifactDir } = makeFixture(t);
    const stagingDir = path.join(artifactDir, "..stage");
    expectFailure(
      () => validateArtifact({ artifactDir, trustedRoot, stagingDir, expected: expected() }),
      "unsafe-staging-dir",
    );
    assert.equal(existsSync(stagingDir), false);
  });

  it("rejects a staging parent junction that resolves inside the artifact", (t) => {
    const { trustedRoot, artifactDir, base } = makeFixture(t);
    const artifactFiles = collectFiles(artifactDir);
    const link = path.join(base, "artifact-link");
    assert.equal(createSymlink(artifactDir, link, "junction"), true);
    const linkedStaging = path.join(link, "staging");

    expectFailure(
      () =>
        validateArtifact({
          artifactDir,
          trustedRoot,
          expected: expected(),
          stagingDir: linkedStaging,
        }),
      "unsafe-staging-dir",
    );
    assert.equal(existsSync(linkedStaging), false);
    assert.equal(readdirSync(artifactDir).includes("staging"), false);
    assert.deepEqual(collectFiles(artifactDir), artifactFiles);
  });

  it("rejects an artifact physically inside a junction-resolved staging ancestor", (t) => {
    const { trustedRoot, artifactDir, base } = makeFixture(t);
    const stageHost = mkdtempSync(path.join(tmpdir(), "notable-validate-host-"));
    t.after(() => rmSync(stageHost, { recursive: true, force: true }));
    const movedArtifact = path.join(stageHost, "staging", "artifact");
    mkdirSync(path.dirname(movedArtifact), { recursive: true });
    renameSync(artifactDir, movedArtifact);
    const link = path.join(base, "stage-link");
    assert.equal(createSymlink(stageHost, link, "junction"), true);
    const stagingDir = path.join(link, "staging");

    expectFailure(
      () =>
        validateArtifact({
          artifactDir: movedArtifact,
          trustedRoot,
          expected: expected(),
          stagingDir,
        }),
      "unsafe-staging-dir",
    );
    assert.equal(existsSync(path.join(stageHost, "staging", "staging")), false);
  });

  it("removes a fresh private staging directory when a copy fails", (t) => {
    const { trustedRoot, artifactDir } = makeFixture(t);
    let privateDir;
    let copies = 0;
    expectFailure(
      () =>
        validateArtifact({
          artifactDir,
          trustedRoot,
          expected: expected(),
          copyFile: (src, dest) => {
            copies += 1;
            if (copies === 1) privateDir = path.dirname(path.dirname(dest));
            if (copies === 3) throw new Error("simulated copy failure");
            copyFileSync(src, dest);
          },
        }),
      "staging-failed",
    );
    assert.equal(copies, 3);
    assert.ok(privateDir);
    assert.equal(existsSync(privateDir), false);
  });

  it("never recursively cleans unowned paths or caller files when staging fails", (t) => {
    const { trustedRoot, artifactDir, base, stagingDir } = makeFixture(t);
    const artifactFiles = collectFiles(artifactDir);
    write(path.join(base, "caller.txt"), "caller-owned");
    let copies = 0;
    expectFailure(
      () =>
        validateArtifact({
          artifactDir,
          trustedRoot,
          expected: expected(),
          stagingDir,
          copyFile: (src, dest) => {
            copies += 1;
            if (copies === 2) {
              write(dest, "partial");
              throw new Error("simulated copy failure");
            }
            copyFileSync(src, dest);
          },
        }),
      "staging-failed",
    );
    assert.equal(copies, 2);
    assert.equal(existsSync(stagingDir), true);
    assert.deepEqual(readdirSync(stagingDir), []);
    assert.equal(readFileSync(path.join(base, "caller.txt"), "utf8"), "caller-owned");
    assert.deepEqual(collectFiles(artifactDir), artifactFiles);
  });
});

describe("real hosted artifact compatibility", () => {
  const REAL_FIXTURE = process.env.PREVIEW_TEST_ARTIFACT;
  const REAL_EXPECTED = {
    repository: "satryaputra/notable",
    pr_number: 63,
    head_sha: "b".repeat(40),
    base_sha: "a".repeat(40),
    merge_sha: "c".repeat(40),
    run_id: "1",
    run_attempt: "1",
    enabled: "true",
    eligible: true,
    trusted: true,
    workflow_conclusion: "success",
  };
  const REAL_STAGED_COUNT = 3875;
  const REAL_IGNORED_COUNT = 446;

  function assertSanitizedStaging(stagingDir) {
    const staged = collectFiles(stagingDir);
    assert.equal(staged.length, REAL_STAGED_COUNT);
    for (const rel of staged) {
      assert.equal(rel.endsWith(".map"), false, `source map staged: ${rel}`);
      assert.equal(
        !rel.startsWith("worker/") || rel === "worker/index.js",
        true,
        `unexpected worker file staged: ${rel}`,
      );
      assert.equal(rel.includes("/WEB-INF/"), false, `server file staged: ${rel}`);
      assert.equal(rel.includes("/META-INF/"), false, `server file staged: ${rel}`);
      assert.equal(
        rel.endsWith("INKWELL_DRAWIO_VERSION.txt"),
        false,
        `version file staged: ${rel}`,
      );
      assert.equal(/secret|client_id|dropbox_client/i.test(rel), false, `secret staged: ${rel}`);
      assert.equal(/\.(jar|properties|mf)$/i.test(rel), false, `server bundle staged: ${rel}`);
    }
    assert.equal(
      staged.includes(
        "dist-hosted/drawio/img/lib/allied_telesis/computer_and_terminals/Personal Computer Wireless.svg",
      ),
      true,
    );
    assert.equal(staged.includes("dist-hosted/drawio/img/LICENSE"), true);
    assert.equal(staged.includes("dist-hosted/index.html"), true);
    assert.equal(staged.includes("worker/index.js"), true);
    assert.equal(staged.includes("migrations/0020_files_committed_blob.sql"), true);
  }

  it("ignores wrangler dry-run extras in worker/ without staging them", (t) => {
    const { trustedRoot, artifactDir, stagingDir } = makeFixture(t);
    write(path.join(artifactDir, "worker", "README.md"), "wrangler build output notes\n");
    write(path.join(artifactDir, "worker", "index.js.map"), '{"version":3}\n');

    const result = validateArtifact({
      artifactDir,
      trustedRoot,
      expected: expected(),
      stagingDir,
    });
    assert.equal(result.ok, true);
    assert.equal(result.stagedFiles.includes("worker/index.js"), true);
    assert.equal(result.stagedFiles.includes("worker/README.md"), false);
    assert.equal(result.stagedFiles.includes("worker/index.js.map"), false);
    assert.equal(result.ignoredFiles.includes("worker/README.md"), true);
    assert.equal(result.ignoredFiles.includes("worker/index.js.map"), true);
    assert.equal(collectFiles(stagingDir).includes("worker/README.md"), false);
    assert.equal(collectFiles(stagingDir).includes("worker/index.js.map"), false);
  });

  it("accepts numbered migrations with gaps when they match the trusted SQL exactly", (t) => {
    const { trustedRoot, artifactDir, stagingDir } = makeFixture(t);
    write(path.join(artifactDir, "migrations", "0009_hosted_quota.sql"), SQL_1);
    write(path.join(trustedRoot, "drizzle", "0009_hosted_quota.sql"), SQL_1);

    const result = validateArtifact({
      artifactDir,
      trustedRoot,
      expected: expected(),
      stagingDir,
    });
    assert.deepEqual(
      result.stagedFiles.filter((rel) => rel.startsWith("migrations/")),
      [
        "migrations/0000_init.sql",
        "migrations/0001_scene_kind.sql",
        "migrations/0009_hosted_quota.sql",
      ],
    );

    write(path.join(artifactDir, "migrations", "0009_hosted_quota.sql"), "DROP TABLE files;\n");
    expectFailure(
      () => validateArtifact({ artifactDir, trustedRoot, expected: expected(), stagingDir }),
      "invalid-migrations",
    );
  });

  it("stages real hosted extensions, spaces, docs and licenses while rejecting server bundles", (t) => {
    const { trustedRoot, artifactDir, stagingDir, dist } = makeFixture(t);
    write(path.join(dist, "drawio", "img", "lib", "Personal Computer Wireless.svg"), "<svg/>");
    write(path.join(dist, "drawio", "img", "LICENSE"), "Apache-2.0\n");
    write(path.join(dist, "drawio", "js", "README.md"), "# drawio\n");
    write(path.join(dist, "drawio", "stencils", "basic.xml"), "<mxlibrary/>");
    write(path.join(dist, "drawio", "images", "wait.gif"), "GIF89a");
    write(path.join(dist, "drawio", "WEB-INF", "lib", "servlet.jar"), "PK");
    write(path.join(dist, "drawio", "WEB-INF", "logging.properties"), "level=INFO\n");
    write(path.join(dist, "drawio", "META-INF", "MANIFEST.MF"), "Manifest-Version: 1.0\n");

    const result = validateArtifact({
      artifactDir,
      trustedRoot,
      expected: expected(),
      stagingDir,
    });
    const staged = collectFiles(stagingDir);
    assert.equal(
      staged.includes("dist-hosted/drawio/img/lib/Personal Computer Wireless.svg"),
      true,
    );
    assert.equal(staged.includes("dist-hosted/drawio/img/LICENSE"), true);
    assert.equal(staged.includes("dist-hosted/drawio/js/README.md"), true);
    assert.equal(staged.includes("dist-hosted/drawio/stencils/basic.xml"), true);
    assert.equal(staged.includes("dist-hosted/drawio/images/wait.gif"), true);
    assert.equal(staged.includes("dist-hosted/drawio/WEB-INF/lib/servlet.jar"), false);
    assert.equal(staged.includes("dist-hosted/drawio/WEB-INF/logging.properties"), false);
    assert.equal(staged.includes("dist-hosted/drawio/META-INF/MANIFEST.MF"), false);
    assert.equal(result.ignoredFiles.includes("dist-hosted/.assetsignore"), true);
  });

  it("validates a locally built hosted artifact read-only", { skip: !REAL_FIXTURE }, (t) => {
    const before = collectFiles(REAL_FIXTURE).map((rel) => {
      const stat = lstatSync(path.join(REAL_FIXTURE, rel));
      return `${rel}:${stat.size}:${stat.mtimeMs}`;
    });
    const trustedRoot = process.cwd();
    const stagingDir = mkdtempSync(path.join(tmpdir(), "notable-real-hosted-"));
    t.after(() => rmSync(stagingDir, { recursive: true, force: true }));
    const result = validateArtifact({
      artifactDir: REAL_FIXTURE,
      trustedRoot,
      expected: REAL_EXPECTED,
      stagingDir,
    });
    assert.equal(result.ok, true);
    assert.equal(result.reason, "valid");
    assert.equal(result.stagedFiles.length, REAL_STAGED_COUNT);
    assert.equal(result.ignoredFiles.length, REAL_IGNORED_COUNT);
    assert.equal(collectFiles(stagingDir).length, REAL_STAGED_COUNT);
    assertSanitizedStaging(stagingDir);
    assert.deepEqual(
      collectFiles(REAL_FIXTURE).map((rel) => {
        const stat = lstatSync(path.join(REAL_FIXTURE, rel));
        return `${rel}:${stat.size}:${stat.mtimeMs}`;
      }),
      before,
    );
  });
});
