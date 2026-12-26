#!/usr/bin/env node
// biome-ignore-all lint/suspicious/noConsole: CLI script reports to stdout
// Issue #22 acceptance: hosted Settings usage, dashboard storage warning,
// Trash retention, purge reclaim and account switch in a real browser.
//
// Self-contained local run (no root `.dev.vars`, no shared dev state):
//
//   node scripts/acceptance-22-hosted-usage.mjs
//
// Builds the SPA into a disposable temp assets directory, starts an isolated
// local Worker with synthetic Clerk credentials and a 1 MB storage limit so
// the 80% warning can be reached without an 80 MB fixture. Only its own temp
// directories/processes are cleaned up.
//
// Env:
//   ACCEPTANCE_22_SHOTS   Optional screenshot output directory (preserved).

import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { hostedUsageJourney } from "./lib/acceptance22-browser.mjs";
import {
  buildIsolatedAssets,
  createChecks,
  createLifecycle,
  createRedactor,
  createTempWorkspace,
  DEFAULT_CONFIG,
  d1Query,
  getFreePort,
  hasChildExited,
  installSignalHandlers,
  installWatchdog,
  localEnv,
  migrateLocal,
  prepareOutputDir,
  ROOT,
  redactText,
  request,
  stopChildProcess,
  syntheticCredentials,
  WRANGLER_BIN,
  writeEnvFile,
} from "./lib/harness.mjs";
import { HOSTED_OWNER_GITHUB_ID, startHostedClerkFixture } from "./lib/hosted-clerk-fixture.mjs";

const HTTP_ONLY = process.argv.includes("--http-only");
const MB = 1024 * 1024;

function seedHostedUser(sql, { id, email, firstName, lastName, admin }) {
  const ts = Date.now();
  sql(
    `INSERT INTO users (id, email, password_hash, first_name, last_name, is_admin, disabled, created_at, updated_at, last_login_at) VALUES ('${id}', '${email}', 'unusable-hosted-hash', '${firstName}', '${lastName}', ${admin ? 1 : 0}, 0, ${ts}, ${ts}, NULL)`,
  );
}

function notesBlob(source) {
  return { kind: "notes", format: "markdown-v1", source };
}

// harness.startLocalWorker writes a fixed env set and drops MAX_* quota vars.
async function startHostedQuotaWorker({ persistDir, assetsDir, envDir, envVars, redactor }) {
  const port = await getFreePort();
  const resolvedVars = typeof envVars === "function" ? envVars(port) : envVars;
  mkdirSync(envDir, { recursive: true });
  const envFile = path.join(envDir, `worker-${port}.env`);
  writeEnvFile(envFile, resolvedVars);

  const child = spawn(
    process.execPath,
    [
      WRANGLER_BIN,
      "dev",
      "--config",
      DEFAULT_CONFIG,
      "--env-file",
      envFile,
      "--local",
      "--persist-to",
      persistDir,
      "--assets",
      assetsDir,
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--show-interactive-dev-session=false",
    ],
    {
      cwd: ROOT,
      env: localEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    },
  );

  let log = "";
  const append = (chunk) => {
    log = (log + String(chunk)).slice(-20000);
  };
  child.stdout?.on("data", append);
  child.stderr?.on("data", append);

  const base = `http://localhost:${port}`;
  const stop = () => stopChildProcess(child, { timeoutMs: 3000 });
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (hasChildExited(child)) {
      const safeLog = redactor ? redactor.text(log) : redactText(log);
      await stop();
      throw new Error(`local Worker exited early:\n${safeLog}`.slice(0, 4000));
    }
    try {
      const resp = await fetch(`${base}/api/me`);
      if (resp.status > 0) {
        await resp.arrayBuffer().catch(() => undefined);
        return { child, port, base, stop, log: () => log };
      }
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  await stop();
  const safeLog = redactor ? redactor.text(log) : redactText(log);
  throw new Error(`local Worker did not start on port ${port}:\n${safeLog}`.slice(0, 4000));
}

async function main() {
  const redactor = createRedactor();
  const lifecycle = createLifecycle();
  installSignalHandlers(lifecycle);
  const stopWatchdog = installWatchdog(900_000, lifecycle, { label: "ACCEPTANCE 22" });
  const checks = createChecks();
  const { check, checkStatus, summary } = checks;
  let clerkFixture = null;

  try {
    const workspace = createTempWorkspace("notable-22-");
    lifecycle.register(() => workspace.cleanup());
    let worker = null;
    lifecycle.register(() => worker?.stop());
    const assetsDir = workspace.path("assets");
    const envDir = workspace.path("env");
    const shotsDir = prepareOutputDir(process.env.ACCEPTANCE_22_SHOTS, "notable-22-shots");
    console.log(`Screenshots: ${shotsDir}`);

    buildIsolatedAssets(assetsDir, { redactor });

    const hostedPersist = workspace.path("hosted-state");
    migrateLocal({ config: DEFAULT_CONFIG, persistDir: hostedPersist, redactor });
    const sql = (command) =>
      d1Query({ config: DEFAULT_CONFIG, persistDir: hostedPersist, command, redactor });
    const creds = syntheticCredentials("usage");
    redactor.add(creds.sessionSecret);

    const hostedAccounts = [
      {
        clerkUserId: "user_owner",
        githubId: HOSTED_OWNER_GITHUB_ID,
        githubLogin: "satryaputra",
        imageUrl: "https://avatars.githubusercontent.test/u/9001",
      },
      {
        clerkUserId: "user_alice",
        githubId: "2201",
        githubLogin: "alice-github",
        imageUrl: "https://avatars.githubusercontent.test/u/2201",
      },
      {
        clerkUserId: "user_bob",
        githubId: "2202",
        githubLogin: "bob-github",
        imageUrl: "https://avatars.githubusercontent.test/u/2202",
      },
    ];
    clerkFixture = await startHostedClerkFixture(hostedAccounts);
    lifecycle.register(() => clerkFixture?.stop());

    const ids = {
      owner: "user-owner-usage",
      alice: "user-alice-usage",
      bob: "user-bob-usage",
    };
    seedHostedUser(sql, {
      id: ids.owner,
      email: "owner@hosted-usage.test",
      firstName: "Owner",
      lastName: "Workspace",
      admin: true,
    });
    seedHostedUser(sql, {
      id: ids.alice,
      email: "hosted.2201@users.noreply.notable.invalid",
      firstName: "alice-github",
      lastName: "",
      admin: false,
    });
    seedHostedUser(sql, {
      id: ids.bob,
      email: "hosted.2202@users.noreply.notable.invalid",
      firstName: "bob-github",
      lastName: "",
      admin: false,
    });
    const claimedAt = Date.now();
    sql(
      `INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at) VALUES ('${ids.owner}', 'user_owner', '${HOSTED_OWNER_GITHUB_ID}', 'satryaputra', ${claimedAt}, ${claimedAt})`,
    );
    sql(
      `INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at) VALUES ('${ids.alice}', 'user_alice', '2201', 'alice-github', ${claimedAt}, ${claimedAt})`,
    );
    sql(
      `INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at) VALUES ('${ids.bob}', 'user_bob', '2202', 'bob-github', ${claimedAt}, ${claimedAt})`,
    );
    sql(
      `INSERT INTO hosted_reserved_names (name, user_id, created_at) VALUES ('satryaputra', '${ids.owner}', ${claimedAt})`,
    );
    sql(
      `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('alice-notes', '${ids.alice}', NULL, ${claimedAt})`,
    );
    sql(
      `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('bob-notes', '${ids.bob}', NULL, ${claimedAt})`,
    );

    worker = await startHostedQuotaWorker({
      persistDir: hostedPersist,
      assetsDir,
      envDir,
      envVars: (port) => ({
        DEPLOYMENT_MODE: "hosted",
        HOSTED_DOMAIN: `http://localhost:${port}`,
        REGISTRATION_ENABLED: "false",
        OWNER_GITHUB_ID: HOSTED_OWNER_GITHUB_ID,
        SESSION_SECRET: creds.sessionSecret,
        CLERK_SECRET_KEY: clerkFixture.secret,
        CLERK_PUBLISHABLE_KEY: clerkFixture.publishableKey,
        CLERK_JWT_KEY: clerkFixture.jwtKey,
        CLERK_ISSUER: clerkFixture.issuer,
        CLERK_API_URL: clerkFixture.apiUrl,
        MAX_STORAGE_MB: "1",
      }),
      redactor,
    });
    clerkFixture.setOrigin(worker.base);

    const hostedHeaders = (clerkUserId) => ({
      authorization: `Bearer ${clerkFixture.sessionToken(clerkUserId)}`,
      origin: worker.base,
    });

    async function me(clerkUserId) {
      const result = await request(worker.base, "/api/me", { headers: hostedHeaders(clerkUserId) });
      if (result.status !== 200 || !result.json?.usage) {
        throw new Error(`/api/me failed: ${result.status} ${result.text}`);
      }
      return result.json;
    }

    async function createNote(clerkUserId, name) {
      const created = await request(worker.base, "/api/files", {
        method: "POST",
        headers: hostedHeaders(clerkUserId),
        json: { name, kind: "notes" },
      });
      if (created.status !== 200 || typeof created.json?.id !== "string") {
        throw new Error(`note create failed: ${created.status} ${created.text}`);
      }
      return created.json;
    }

    async function createFolder(clerkUserId, name) {
      const created = await request(worker.base, "/api/folders", {
        method: "POST",
        headers: hostedHeaders(clerkUserId),
        json: { name },
      });
      if (created.status !== 200 || typeof created.json?.id !== "string") {
        throw new Error(`folder create failed: ${created.status} ${created.text}`);
      }
      return created.json;
    }

    async function putNote(clerkUserId, fileId, source) {
      const saved = await request(worker.base, `/api/files/${fileId}`, {
        method: "PUT",
        headers: hostedHeaders(clerkUserId),
        json: notesBlob(source),
      });
      if (saved.status !== 200) {
        throw new Error(`note save failed: ${saved.status} ${saved.text}`);
      }
      return saved.json;
    }

    async function fillAliceNote(fileId, { minBytes, belowRatio, atOrAboveRatio }) {
      let sourceLen = Math.max(64, minBytes);
      for (let attempt = 0; attempt < 10; attempt++) {
        await putNote("user_alice", fileId, "x".repeat(sourceLen));
        const usage = (await me("user_alice")).usage;
        const ratio = usage.storageBytes / usage.limits.maxStorageBytes;
        const reachedMin = usage.storageBytes >= minBytes;
        const belowOk = belowRatio === undefined || ratio < belowRatio;
        const aboveOk = atOrAboveRatio === undefined || ratio >= atOrAboveRatio;
        if (reachedMin && belowOk && aboveOk) return usage;
        const target = atOrAboveRatio
          ? Math.ceil(usage.limits.maxStorageBytes * atOrAboveRatio) + 2048
          : Math.floor(usage.limits.maxStorageBytes * 0.55);
        sourceLen += Math.max(64, target - usage.storageBytes);
      }
      const usage = (await me("user_alice")).usage;
      throw new Error(
        `could not fill storage: ${usage.storageBytes}/${usage.limits.maxStorageBytes}`,
      );
    }

    const emptyAlice = await me("user_alice");
    check(
      "[hosted] /api/me reports configured storage, file and folder limits",
      emptyAlice.usage.storageBytes === 0 &&
        emptyAlice.usage.fileCount === 0 &&
        emptyAlice.usage.folderCount === 0 &&
        emptyAlice.usage.limits?.maxStorageBytes === MB &&
        emptyAlice.usage.limits?.maxFiles === 500 &&
        emptyAlice.usage.limits?.maxFolders === 100,
      JSON.stringify(emptyAlice.usage),
    );

    const probeNote = await createNote("user_alice", "Usage probe");
    await createFolder("user_alice", "Usage folder");
    const afterCreate = await me("user_alice");
    check(
      "[hosted] creating a file and folder increases /api/me usage",
      afterCreate.usage.fileCount === 1 &&
        afterCreate.usage.folderCount === 1 &&
        afterCreate.usage.storageBytes > 0,
      JSON.stringify(afterCreate.usage),
    );
    const laterRead = await me("user_alice");
    check(
      "[hosted] subsequent /api/me reads keep the same usage",
      laterRead.usage.storageBytes === afterCreate.usage.storageBytes &&
        laterRead.usage.fileCount === afterCreate.usage.fileCount &&
        laterRead.usage.folderCount === afterCreate.usage.folderCount,
      JSON.stringify(laterRead.usage),
    );

    const trashed = await request(worker.base, `/api/files/${probeNote.id}`, {
      method: "DELETE",
      headers: hostedHeaders("user_alice"),
    });
    checkStatus("[hosted] member can move a counted file to Trash", trashed, 200);
    const afterTrash = await me("user_alice");
    check(
      "[hosted] Trash still counts file and storage on /api/me",
      afterTrash.usage.fileCount === 1 &&
        afterTrash.usage.storageBytes === afterCreate.usage.storageBytes,
      JSON.stringify(afterTrash.usage),
    );

    const purged = await request(worker.base, "/api/items/purge", {
      method: "POST",
      headers: hostedHeaders("user_alice"),
      json: { items: [{ type: "file", id: probeNote.id }] },
    });
    checkStatus("[hosted] member can purge a trashed file", purged, 200);
    const afterPurge = await me("user_alice");
    check(
      "[hosted] purge reclaims file count and storage while the folder remains",
      afterPurge.usage.fileCount === 0 &&
        afterPurge.usage.storageBytes === 0 &&
        afterPurge.usage.folderCount === 1,
      JSON.stringify(afterPurge.usage),
    );

    await createNote("user_bob", "Bob usage note");
    const bobMe = await me("user_bob");
    const aliceAfterBob = await me("user_alice");
    check(
      "[hosted] Bob usage is isolated from Alice",
      bobMe.usage.fileCount === 1 &&
        bobMe.usage.folderCount === 0 &&
        aliceAfterBob.usage.fileCount === 0 &&
        aliceAfterBob.usage.folderCount === 1,
      `bob ${JSON.stringify(bobMe.usage)} alice ${JSON.stringify(aliceAfterBob.usage)}`,
    );

    async function resetAliceWorkspace() {
      sql(
        `DELETE FROM file_storage_bytes WHERE file_id IN (SELECT id FROM files WHERE owner = '${ids.alice}'); DELETE FROM files WHERE owner = '${ids.alice}'; DELETE FROM folders WHERE owner = '${ids.alice}'; DELETE FROM hosted_quota_holds WHERE user_id = '${ids.alice}'; DELETE FROM hosted_quota_usage WHERE user_id = '${ids.alice}'; DELETE FROM hosted_rate_limits WHERE key = 'write:${ids.alice}';`,
      );
    }

    const aliceFileName = "Alice counted note";
    async function createAliceCountedItems() {
      const file = await createNote("user_alice", aliceFileName);
      await createFolder("user_alice", "Alice counted folder");
      return { fileId: file.id, fileName: aliceFileName };
    }

    if (!HTTP_ONLY) {
      await hostedUsageJourney(
        worker.base,
        {
          alice: { clerkUserId: "user_alice", username: "alice-notes" },
          bob: { clerkUserId: "user_bob", username: "bob-notes" },
          resetAliceWorkspace,
          createAliceCountedItems,
        },
        clerkFixture,
        {
          check,
          shotsDir,
          redactor,
          lifecycle,
          fillBelow: (fileId) =>
            fillAliceNote(fileId, { minBytes: Math.floor(MB * 0.5), belowRatio: 0.8 }),
          fillAtOrAbove: (fileId) =>
            fillAliceNote(fileId, {
              minBytes: Math.ceil(MB * 0.8),
              atOrAboveRatio: 0.8,
            }),
        },
      );
    }
  } catch (error) {
    check("acceptance-22 script completed without unexpected errors", false, redactor.error(error));
  } finally {
    stopWatchdog();
    await lifecycle.run();
  }

  const total = summary();
  console.log("");
  console.log(`Acceptance 22 checks: ${total.passed}/${total.total} passed`);
  if (total.failed.length) {
    console.log("Failures:");
    for (const failure of total.failed) {
      console.log(`- ${failure.name} (${redactor.text(failure.detail)})`);
    }
    process.exitCode = 1;
  }
}

await main();
