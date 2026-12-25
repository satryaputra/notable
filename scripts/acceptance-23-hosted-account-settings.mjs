#!/usr/bin/env node
// biome-ignore-all lint/suspicious/noConsole: CLI script reports to stdout
// Issue #23 acceptance: hosted account settings in both deployment modes.
//
// Self-contained local run (no root `.dev.vars`, no shared dev state):
//
//   node scripts/acceptance-23-hosted-account-settings.mjs
//
// Builds the SPA into a disposable temp assets directory, starts isolated
// local Workers with synthetic credentials, seeds fixtures, exercises HTTP
// identity contracts and Playwright Settings journeys. Only its own temp
// directories/processes are cleaned up.
//
// Env:
//   ACCEPTANCE_23_SHOTS   Optional screenshot output directory (preserved).

import process from "node:process";
import { hostedSettingsJourney, selfHostedSettingsJourney } from "./lib/acceptance23-browser.mjs";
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

async function createNote(base, headers, name) {
  const created = await request(base, "/api/files", {
    method: "POST",
    headers,
    json: { name, kind: "notes" },
  });
  if (created.status !== 200 || typeof created.json?.id !== "string") {
    throw new Error(`note create failed: ${created.status}`);
  }
  return created.json;
}

async function main() {
  const redactor = createRedactor();
  const lifecycle = createLifecycle();
  installSignalHandlers(lifecycle);
  const stopWatchdog = installWatchdog(600_000, lifecycle, { label: "ACCEPTANCE 23" });
  const checks = createChecks();
  const { check, checkStatus, summary } = checks;
  let clerkFixture = null;

  try {
    const workspace = createTempWorkspace("notable-23-");
    lifecycle.register(() => workspace.cleanup());
    let worker = null;
    lifecycle.register(() => worker?.stop());
    const assetsDir = workspace.path("assets");
    const envDir = workspace.path("env");
    const shotsDir = prepareOutputDir(process.env.ACCEPTANCE_23_SHOTS, "notable-23-shots");
    console.log(`Screenshots: ${shotsDir}`);

    buildIsolatedAssets(assetsDir, { redactor });

    // ── Self-hosted fixtures ──────────────────────────────────────
    const selfPersist = workspace.path("self-state");
    migrateLocal({ config: DEFAULT_CONFIG, persistDir: selfPersist, redactor });
    const adminCreds = syntheticCredentials("settings-admin");
    const memberCreds = syntheticCredentials("settings-member");
    redactor.add(adminCreds.password);
    redactor.add(memberCreds.password);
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
    const invite = await request(worker.base, "/api/admin/invites", {
      method: "POST",
      cookie: adminLogin.cookie,
      json: { note: "settings member" },
    });
    checkStatus("[self-hosted] admin can create an invite", invite, 200);
    redactor.add(invite.json?.token);
    const accepted = await request(worker.base, `/api/invites/${invite.json.token}/accept`, {
      method: "POST",
      json: {
        email: memberCreds.email,
        password: memberCreds.password,
        firstName: "Riley",
        lastName: "Chen",
      },
    });
    checkStatus("[self-hosted] invited member can join", accepted, 200);
    const adminNote = `Admin private ${Date.now().toString(36)}`;
    const adminNoteCreated = await request(worker.base, "/api/files", {
      method: "POST",
      cookie: adminLogin.cookie,
      json: { name: adminNote, kind: "notes" },
    });
    if (adminNoteCreated.status !== 200) {
      throw new Error(`admin note create failed: ${adminNoteCreated.status}`);
    }
    const selfFx = {
      admin: {
        email: adminCreds.email,
        password: adminCreds.password,
        name:
          [adminLogin.user.firstName, adminLogin.user.lastName].filter(Boolean).join(" ") ||
          adminCreds.email,
      },
      member: {
        email: memberCreds.email,
        password: memberCreds.password,
        name: "Riley Chen",
      },
      adminNote,
    };
    const selfMe = await request(worker.base, "/api/me", { cookie: adminLogin.cookie });
    check(
      "[self-hosted] /api/me keeps local identity without a hosted username",
      selfMe.status === 200 && selfMe.json?.email === adminCreds.email && !selfMe.json?.username,
      `status ${selfMe.status}`,
    );
    const rotatedPassword = `${adminCreds.password}-next`;
    const selfPassword = await request(worker.base, "/api/me/password", {
      method: "POST",
      cookie: adminLogin.cookie,
      json: { currentPassword: adminCreds.password, newPassword: rotatedPassword },
    });
    checkStatus("[self-hosted] password change remains available", selfPassword, 200);
    const restoredPassword = await request(worker.base, "/api/me/password", {
      method: "POST",
      cookie: adminLogin.cookie,
      json: { currentPassword: rotatedPassword, newPassword: adminCreds.password },
    });
    checkStatus(
      "[self-hosted] password can be restored after the change check",
      restoredPassword,
      200,
    );
    redactor.add(rotatedPassword);

    if (!HTTP_ONLY) {
      await selfHostedSettingsJourney(worker.base, selfFx, {
        check,
        shotsDir,
        redactor,
        lifecycle,
      });
    }

    await worker.stop();
    worker = null;

    // ── Hosted fixtures ───────────────────────────────────────────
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
        clerkUserId: "user_bob",
        githubId: "2002",
        githubLogin: "bob-github",
        imageUrl: "https://avatars.githubusercontent.test/u/2002",
      },
    ];
    clerkFixture = await startHostedClerkFixture(hostedAccounts);
    lifecycle.register(() => clerkFixture?.stop());

    const ids = {
      owner: "user-owner-settings",
      alice: "user-alice-settings",
      bob: "user-bob-settings",
    };
    seedHostedUser(sql, {
      id: ids.owner,
      email: "owner@hosted-settings.test",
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
    seedHostedUser(sql, {
      id: ids.bob,
      email: "hosted.2002@users.noreply.notable.invalid",
      firstName: "bob-github",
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
      `INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at) VALUES ('${ids.bob}', 'user_bob', '2002', 'bob-github', ${claimedAt}, ${claimedAt})`,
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

    worker = await startLocalWorker({
      config: DEFAULT_CONFIG,
      persistDir: hostedPersist,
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

    const hostedHeaders = (clerkUserId) => ({
      authorization: `Bearer ${clerkFixture.sessionToken(clerkUserId)}`,
      origin: worker.base,
    });

    const aliceMe = await request(worker.base, "/api/me", { headers: hostedHeaders("user_alice") });
    check(
      "[hosted] /api/me returns Alice username and GitHub avatar",
      aliceMe.status === 200 &&
        aliceMe.json?.username === "alice-notes" &&
        aliceMe.json?.avatarUrl === "https://avatars.githubusercontent.test/u/2001",
      `status ${aliceMe.status} username ${aliceMe.json?.username}`,
    );
    const bobMe = await request(worker.base, "/api/me", { headers: hostedHeaders("user_bob") });
    check(
      "[hosted] /api/me returns Bob username without leaking Alice",
      bobMe.status === 200 &&
        bobMe.json?.username === "bob-notes" &&
        bobMe.json?.id !== aliceMe.json?.id,
      `status ${bobMe.status}`,
    );
    const hostedPassword = await request(worker.base, "/api/me/password", {
      method: "POST",
      headers: hostedHeaders("user_alice"),
      json: { currentPassword: "unused-password", newPassword: "another-password" },
    });
    check(
      "[hosted] password change is rejected",
      hostedPassword.status === 403,
      `status ${hostedPassword.status}`,
    );
    const hostedInvite = await request(worker.base, "/api/admin/invites", {
      method: "POST",
      headers: hostedHeaders("user_owner"),
      json: { note: "hosted invite" },
    });
    check(
      "[hosted] invitation create is rejected",
      hostedInvite.status === 403,
      `status ${hostedInvite.status}`,
    );
    const hostedPromote = await request(worker.base, `/api/admin/users/${ids.alice}`, {
      method: "PATCH",
      headers: hostedHeaders("user_owner"),
      json: { isAdmin: true },
    });
    check(
      "[hosted] admin promotion is rejected",
      hostedPromote.status === 403,
      `status ${hostedPromote.status}`,
    );

    const aliceNote = "Alice private settings note";
    const bobNote = "Bob private settings note";
    await createNote(worker.base, hostedHeaders("user_alice"), aliceNote);
    await createNote(worker.base, hostedHeaders("user_bob"), bobNote);
    const aliceFiles = await request(worker.base, "/api/files", {
      headers: hostedHeaders("user_alice"),
    });
    const bobSeesAlice = (aliceFiles.json?.files ?? []).some((file) => file.name === bobNote);
    check(
      "[hosted] Alice file list does not include Bob's note",
      aliceFiles.status === 200 && !bobSeesAlice,
      `status ${aliceFiles.status}`,
    );

    const hostedFx = {
      owner: {
        clerkUserId: "user_owner",
        username: "satryaputra",
        email: "owner@hosted-settings.test",
      },
      alice: {
        clerkUserId: "user_alice",
        username: "alice-notes",
        email: "hosted.2001@users.noreply.notable.invalid",
        avatarUrl: "https://avatars.githubusercontent.test/u/2001",
      },
      bob: {
        clerkUserId: "user_bob",
        username: "bob-notes",
        email: "hosted.2002@users.noreply.notable.invalid",
        avatarUrl: "https://avatars.githubusercontent.test/u/2002",
      },
      aliceNote,
      bobNote,
    };

    if (!HTTP_ONLY) {
      await hostedSettingsJourney(worker.base, hostedFx, clerkFixture, {
        check,
        shotsDir,
        redactor,
        lifecycle,
      });
    }
  } catch (error) {
    check("acceptance-23 script completed without unexpected errors", false, redactor.error(error));
  } finally {
    stopWatchdog();
    await lifecycle.run();
  }

  const total = summary();
  console.log("");
  console.log(`Acceptance 23 checks: ${total.passed}/${total.total} passed`);
  if (total.failed.length) {
    console.log("Failures:");
    for (const failure of total.failed) {
      console.log(`- ${failure.name} (${redactor.text(failure.detail)})`);
    }
    process.exitCode = 1;
  }
}

await main();
