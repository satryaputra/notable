#!/usr/bin/env node
// biome-ignore-all lint/suspicious/noConsole: CLI script reports to stdout
// Issues #20 and #21 acceptance: hosted username onboarding and member
// create/import restrictions in the real UI against a local Worker.
//
// Self-contained local run (no root `.dev.vars`, no shared dev state):
//
//   node scripts/acceptance-20-21-onboarding-and-imports.mjs
//
// Builds the SPA into a disposable temp assets directory, starts isolated
// local Workers with synthetic credentials, seeds fixtures, and exercises
// Playwright journeys. Only its own temp directories/processes are cleaned up.
//
// Env:
//   ACCEPTANCE_20_21_SHOTS   Optional screenshot output directory (preserved).

import process from "node:process";
import {
  hostedClosedRegistrationJourney,
  hostedOnboardingAndImportJourney,
  selfHostedCreateMenuJourney,
} from "./lib/acceptance20-21-browser.mjs";
import {
  buildIsolatedAssets,
  createChecks,
  createLifecycle,
  createRedactor,
  createTempWorkspace,
  DEFAULT_CONFIG,
  d1Query,
  installSignalHandlers,
  installWatchdog,
  login,
  migrateLocal,
  prepareOutputDir,
  request,
  startLocalWorker,
  syntheticCredentials,
} from "./lib/harness.mjs";
import { HOSTED_OWNER_GITHUB_ID, startHostedClerkFixture } from "./lib/hosted-clerk-fixture.mjs";

const HTTP_ONLY = process.argv.includes("--http-only");

function seedHostedUser(sql, { id, email, firstName, lastName, admin }) {
  const ts = Date.now();
  sql(
    `INSERT INTO users (id, email, password_hash, first_name, last_name, is_admin, disabled, created_at, updated_at, last_login_at) VALUES ('${id}', '${email}', 'unusable-hosted-hash', '${firstName}', '${lastName}', ${admin ? 1 : 0}, 0, ${ts}, ${ts}, NULL)`,
  );
}

function countUsers(sql) {
  const rows = sql("SELECT COUNT(*) AS n FROM users");
  return Number(rows[0]?.n ?? 0);
}

async function main() {
  const redactor = createRedactor();
  const lifecycle = createLifecycle();
  installSignalHandlers(lifecycle);
  const stopWatchdog = installWatchdog(900_000, lifecycle, { label: "ACCEPTANCE 20-21" });
  const checks = createChecks();
  const { check, checkStatus, summary } = checks;
  let clerkFixture = null;

  try {
    const workspace = createTempWorkspace("notable-20-21-");
    lifecycle.register(() => workspace.cleanup());
    let worker = null;
    lifecycle.register(() => worker?.stop());
    const assetsDir = workspace.path("assets");
    const envDir = workspace.path("env");
    const shotsDir = prepareOutputDir(process.env.ACCEPTANCE_20_21_SHOTS, "notable-20-21-shots");
    console.log(`Screenshots: ${shotsDir}`);

    buildIsolatedAssets(assetsDir, { redactor });

    const selfPersist = workspace.path("self-state");
    migrateLocal({ config: DEFAULT_CONFIG, persistDir: selfPersist, redactor });
    const adminCreds = syntheticCredentials("onboard-admin");
    redactor.add(adminCreds.password);
    redactor.add(adminCreds.sessionSecret);

    worker = await startLocalWorker({
      config: DEFAULT_CONFIG,
      persistDir: selfPersist,
      assetsDir,
      envDir,
      envVars: {
        SUPER_ADMIN_EMAIL: adminCreds.email,
        SUPER_ADMIN_PASSWORD: adminCreds.password,
        SESSION_SECRET: adminCreds.sessionSecret,
      },
      redactor,
    });
    const adminLogin = await login(worker.base, adminCreds.email, adminCreds.password);
    const selfMe = await request(worker.base, "/api/me", { cookie: adminLogin.cookie });
    check(
      "[self-hosted] /api/me keeps local identity without a hosted username",
      selfMe.status === 200 && selfMe.json?.email === adminCreds.email && !selfMe.json?.username,
      `status ${selfMe.status}`,
    );
    if (!HTTP_ONLY) {
      await selfHostedCreateMenuJourney(
        worker.base,
        { admin: { email: adminCreds.email, password: adminCreds.password } },
        { check, shotsDir, redactor, lifecycle },
      );
    }
    await worker.stop();
    worker = null;

    const hostedPersist = workspace.path("hosted-state");
    migrateLocal({ config: DEFAULT_CONFIG, persistDir: hostedPersist, redactor });
    const sql = (command) =>
      d1Query({ config: DEFAULT_CONFIG, persistDir: hostedPersist, command, redactor });

    const hostedAccounts = [
      {
        clerkUserId: "user_owner",
        githubId: HOSTED_OWNER_GITHUB_ID,
        githubLogin: "satryaputra",
        imageUrl: "https://avatars.githubusercontent.test/u/9001",
      },
      {
        clerkUserId: "user_alice",
        githubId: "2001",
        githubLogin: "alice-github",
        imageUrl: "https://avatars.githubusercontent.test/u/2001",
      },
      {
        clerkUserId: "user_new",
        githubId: "3001",
        githubLogin: "New-Member",
        imageUrl: "https://avatars.githubusercontent.test/u/3001",
      },
    ];
    clerkFixture = await startHostedClerkFixture(hostedAccounts);
    lifecycle.register(() => clerkFixture?.stop());

    const ids = {
      owner: "user-owner-onboard",
      alice: "user-alice-onboard",
    };
    seedHostedUser(sql, {
      id: ids.owner,
      email: "owner@hosted-onboard.test",
      firstName: "Owner",
      lastName: "Workspace",
      admin: true,
    });
    seedHostedUser(sql, {
      id: ids.alice,
      email: "hosted.2001@users.noreply.notable.invalid",
      firstName: "alice-github",
      lastName: "",
      admin: false,
    });
    const claimedAt = Date.now();
    sql(
      `INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at) VALUES ('${ids.owner}', 'user_owner', '${HOSTED_OWNER_GITHUB_ID}', 'satryaputra', ${claimedAt}, ${claimedAt})`,
    );
    sql(
      `INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at) VALUES ('${ids.alice}', 'user_alice', '2001', 'alice-github', ${claimedAt}, ${claimedAt})`,
    );
    sql(
      `INSERT INTO hosted_reserved_names (name, user_id, created_at) VALUES ('satryaputra', '${ids.owner}', ${claimedAt})`,
    );
    sql(
      `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('alice-notes', '${ids.alice}', NULL, ${claimedAt})`,
    );

    worker = await startLocalWorker({
      config: DEFAULT_CONFIG,
      persistDir: hostedPersist,
      assetsDir,
      envDir,
      envVars: (port) => ({
        DEPLOYMENT_MODE: "hosted",
        HOSTED_DOMAIN: `http://localhost:${port}`,
        REGISTRATION_ENABLED: "true",
        OWNER_GITHUB_ID: HOSTED_OWNER_GITHUB_ID,
        SESSION_SECRET: adminCreds.sessionSecret,
        CLERK_SECRET_KEY: clerkFixture.secret,
        CLERK_PUBLISHABLE_KEY: clerkFixture.publishableKey,
        CLERK_JWT_KEY: clerkFixture.jwtKey,
        CLERK_ISSUER: clerkFixture.issuer,
        CLERK_API_URL: clerkFixture.apiUrl,
      }),
      redactor,
    });
    clerkFixture.setOrigin(worker.base);

    const hostedHeaders = (clerkUserId) => ({
      authorization: `Bearer ${clerkFixture.sessionToken(clerkUserId)}`,
      origin: worker.base,
    });

    const usersBefore = countUsers(sql);
    const newMe = await request(worker.base, "/api/me", { headers: hostedHeaders("user_new") });
    check(
      "[hosted] open registration creates an incomplete regular member",
      newMe.status === 200 &&
        newMe.json?.isAdmin === false &&
        newMe.json?.onboardingComplete === false &&
        newMe.json?.username == null &&
        newMe.json?.suggestedUsername === "new-member",
      `status ${newMe.status} suggested ${newMe.json?.suggestedUsername}`,
    );
    check(
      "[hosted] open registration adds exactly one workspace user",
      countUsers(sql) === usersBefore + 1,
      `before ${usersBefore} after ${countUsers(sql)}`,
    );
    const blockedFiles = await request(worker.base, "/api/files", {
      headers: hostedHeaders("user_new"),
    });
    checkStatus("[hosted] incomplete member cannot list private files", blockedFiles, 403);

    const hostedFx = {
      owner: { clerkUserId: "user_owner", username: "satryaputra" },
      alice: { clerkUserId: "user_alice", username: "alice-notes" },
      newMember: {
        clerkUserId: "user_new",
        suggestedUsername: "new-member",
        username: "new-member",
      },
      takenUsername: "alice-notes",
      previewHost: worker.base.replace(/^https?:\/\//, ""),
    };

    if (!HTTP_ONLY) {
      await hostedOnboardingAndImportJourney(worker.base, hostedFx, clerkFixture, {
        check,
        shotsDir,
        redactor,
        lifecycle,
        importDir: workspace.path("imports"),
      });
    } else {
      const claim = await request(worker.base, "/api/usernames/claim", {
        method: "POST",
        headers: hostedHeaders("user_new"),
        json: { username: "new-member" },
      });
      checkStatus("[hosted] incomplete member can claim a username over HTTP", claim, 200);
    }

    const claimedMe = await request(worker.base, "/api/me", { headers: hostedHeaders("user_new") });
    check(
      "[hosted] claimed username completes onboarding",
      claimedMe.status === 200 &&
        claimedMe.json?.onboardingComplete === true &&
        claimedMe.json?.username === "new-member",
      `status ${claimedMe.status} username ${claimedMe.json?.username}`,
    );
    const openFiles = await request(worker.base, "/api/files", {
      headers: hostedHeaders("user_new"),
    });
    checkStatus("[hosted] claimed member can list private files", openFiles, 200);
    const interruptAgain = await request(worker.base, "/api/me", {
      headers: hostedHeaders("user_new"),
    });
    check(
      "[hosted] resumed account keeps the same claimed identity",
      interruptAgain.status === 200 && interruptAgain.json?.id === claimedMe.json?.id,
    );

    await worker.stop();
    worker = null;
    await clerkFixture.stop();
    clerkFixture = null;

    const closedPersist = workspace.path("closed-state");
    migrateLocal({ config: DEFAULT_CONFIG, persistDir: closedPersist, redactor });
    const closedSql = (command) =>
      d1Query({ config: DEFAULT_CONFIG, persistDir: closedPersist, command, redactor });
    const closedAccounts = [
      {
        clerkUserId: "user_owner",
        githubId: HOSTED_OWNER_GITHUB_ID,
        githubLogin: "satryaputra",
        imageUrl: "https://avatars.githubusercontent.test/u/9001",
      },
      {
        clerkUserId: "user_alice",
        githubId: "2001",
        githubLogin: "alice-github",
        imageUrl: "https://avatars.githubusercontent.test/u/2001",
      },
      {
        clerkUserId: "user_stranger",
        githubId: "4001",
        githubLogin: "stranger-github",
        imageUrl: "https://avatars.githubusercontent.test/u/4001",
      },
    ];
    clerkFixture = await startHostedClerkFixture(closedAccounts);
    seedHostedUser(closedSql, {
      id: ids.owner,
      email: "owner@hosted-closed.test",
      firstName: "Owner",
      lastName: "Workspace",
      admin: true,
    });
    seedHostedUser(closedSql, {
      id: ids.alice,
      email: "hosted.2001@users.noreply.notable.invalid",
      firstName: "alice-github",
      lastName: "",
      admin: false,
    });
    closedSql(
      `INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at) VALUES ('${ids.owner}', 'user_owner', '${HOSTED_OWNER_GITHUB_ID}', 'satryaputra', ${claimedAt}, ${claimedAt})`,
    );
    closedSql(
      `INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at) VALUES ('${ids.alice}', 'user_alice', '2001', 'alice-github', ${claimedAt}, ${claimedAt})`,
    );
    closedSql(
      `INSERT INTO hosted_reserved_names (name, user_id, created_at) VALUES ('satryaputra', '${ids.owner}', ${claimedAt})`,
    );
    closedSql(
      `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('alice-notes', '${ids.alice}', NULL, ${claimedAt})`,
    );

    worker = await startLocalWorker({
      config: DEFAULT_CONFIG,
      persistDir: closedPersist,
      assetsDir,
      envDir,
      envVars: (port) => ({
        DEPLOYMENT_MODE: "hosted",
        HOSTED_DOMAIN: `http://localhost:${port}`,
        REGISTRATION_ENABLED: "false",
        OWNER_GITHUB_ID: HOSTED_OWNER_GITHUB_ID,
        SESSION_SECRET: adminCreds.sessionSecret,
        CLERK_SECRET_KEY: clerkFixture.secret,
        CLERK_PUBLISHABLE_KEY: clerkFixture.publishableKey,
        CLERK_JWT_KEY: clerkFixture.jwtKey,
        CLERK_ISSUER: clerkFixture.issuer,
        CLERK_API_URL: clerkFixture.apiUrl,
      }),
      redactor,
    });
    clerkFixture.setOrigin(worker.base);
    const closedHeaders = (clerkUserId) => ({
      authorization: `Bearer ${clerkFixture.sessionToken(clerkUserId)}`,
      origin: worker.base,
    });
    const closedUsersBefore = countUsers(closedSql);
    const stranger = await request(worker.base, "/api/me", {
      headers: closedHeaders("user_stranger"),
    });
    check(
      "[hosted] closed registration rejects an unknown GitHub account",
      stranger.status === 403 && countUsers(closedSql) === closedUsersBefore,
      `status ${stranger.status}`,
    );
    const aliceClosed = await request(worker.base, "/api/me", {
      headers: closedHeaders("user_alice"),
    });
    check(
      "[hosted] closed registration still admits an existing member",
      aliceClosed.status === 200 && aliceClosed.json?.username === "alice-notes",
      `status ${aliceClosed.status}`,
    );

    if (!HTTP_ONLY) {
      await hostedClosedRegistrationJourney(
        worker.base,
        {
          stranger: { clerkUserId: "user_stranger" },
          alice: { clerkUserId: "user_alice" },
        },
        clerkFixture,
        { check, shotsDir, redactor, lifecycle },
      );
    }
  } catch (error) {
    check(
      "acceptance-20-21 script completed without unexpected errors",
      false,
      redactor.error(error),
    );
  } finally {
    stopWatchdog();
    await lifecycle.run();
  }

  const total = summary();
  console.log("");
  console.log(`Acceptance 20-21 checks: ${total.passed}/${total.total} passed`);
  if (total.failed.length) {
    console.log("Failures:");
    for (const failure of total.failed) {
      console.log(`- ${failure.name} (${redactor.text(failure.detail)})`);
    }
    process.exitCode = 1;
  }
}

await main();
