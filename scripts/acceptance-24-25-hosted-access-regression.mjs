#!/usr/bin/env node
// biome-ignore-all lint/suspicious/noConsole: CLI script reports to stdout
// Issues #24 and #25 local browser regression: hosted owner administration,
// revocation of warmed workspace thumbnails, Share links and public media on
// suspension or deletion, and verified member recovery.
//
// Self-contained local run (no root `.dev.vars`, no shared dev state, no real
// credentials and no external calls):
//
//   node scripts/acceptance-24-25-hosted-access-regression.mjs
//
// Env:
//   ACCEPTANCE_24_25_SHOTS   Optional screenshot output directory (preserved).

import { randomBytes } from "node:crypto";
import process from "node:process";
import { hostedLifecycleRegressionJourney } from "./lib/acceptance24-25-browser.mjs";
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
  migrateLocal,
  prepareOutputDir,
  request,
  startLocalWorker,
  syntheticCredentials,
} from "./lib/harness.mjs";
import { HOSTED_OWNER_GITHUB_ID, startHostedClerkFixture } from "./lib/hosted-clerk-fixture.mjs";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function notesBlob(source) {
  return JSON.stringify({ kind: "notes", format: "markdown-v1", source });
}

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
  return created.json.id;
}

async function main() {
  const redactor = createRedactor();
  const lifecycle = createLifecycle();
  installSignalHandlers(lifecycle);
  const stopWatchdog = installWatchdog(1_200_000, lifecycle, { label: "ACCEPTANCE 24/25" });
  const checks = createChecks();
  const { check, checkStatus, summary } = checks;
  let clerkFixture = null;

  try {
    const workspace = createTempWorkspace("notable-24-25-");
    lifecycle.register(() => workspace.cleanup());
    let worker = null;
    lifecycle.register(() => worker?.stop());
    const persistDir = workspace.path("state");
    const assetsDir = workspace.path("assets");
    const envDir = workspace.path("env");
    const shotsDir = prepareOutputDir(process.env.ACCEPTANCE_24_25_SHOTS, "notable-24-25-shots");
    console.log(`Screenshots: ${shotsDir}`);

    const creds = syntheticCredentials("acceptance2425");
    redactor.add(creds.sessionSecret);
    const sql = (command) => d1Query({ config: DEFAULT_CONFIG, persistDir, command, redactor });
    const nonce = randomBytes(6).toString("hex");

    buildIsolatedAssets(assetsDir, { redactor, mode: "hosted" });
    migrateLocal({ config: DEFAULT_CONFIG, persistDir, redactor });

    const ownerId = "user-owner-2425";
    const memberId = "user-alice-2425";
    const memberEmail = "hosted.2401@users.noreply.notable.invalid";
    const thumbMarker = `WARM-THUMB-${nonce}`;
    const noteBody = `PRIVATE-EVIDENCE-${nonce} - member workspace content`;
    const sharedBody = `SHARED-EVIDENCE-${nonce} - active Share link content`;
    const publicName = `Public evidence ${nonce}`;
    const sharedName = `Shared evidence ${nonce}`;
    const publicSlug = `public-evidence-${nonce}`;
    const attachmentName = `evidence-${nonce}.png`;
    const svgThumb = `<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><text>${thumbMarker}</text></svg>`;

    const hostedAccounts = [
      {
        clerkUserId: "user_owner",
        githubId: HOSTED_OWNER_GITHUB_ID,
        githubLogin: "satryaputra",
        imageUrl: "https://avatars.githubusercontent.test/u/9001",
      },
      {
        clerkUserId: "user_alice",
        githubId: "2401",
        githubLogin: "alice-github",
        imageUrl: "https://avatars.githubusercontent.test/u/2401",
      },
    ];
    clerkFixture = await startHostedClerkFixture(hostedAccounts);
    lifecycle.register(() => clerkFixture?.stop());

    seedHostedUser(sql, {
      id: ownerId,
      email: "owner@acceptance2425.test",
      firstName: "Hosted",
      lastName: "Owner",
      admin: true,
    });
    seedHostedUser(sql, {
      id: memberId,
      email: memberEmail,
      firstName: "alice-github",
      lastName: "",
      admin: false,
    });
    const claimedAt = Date.now();
    sql(
      `INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at) VALUES ('${ownerId}', 'user_owner', '${HOSTED_OWNER_GITHUB_ID}', 'satryaputra', ${claimedAt}, ${claimedAt})`,
    );
    sql(
      `INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at) VALUES ('${memberId}', 'user_alice', '2401', 'alice-github', ${claimedAt}, ${claimedAt})`,
    );
    sql(
      `INSERT INTO hosted_reserved_names (name, user_id, created_at) VALUES ('satryaputra', '${ownerId}', ${claimedAt})`,
    );
    sql(
      `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('alice-notes', '${memberId}', NULL, ${claimedAt})`,
    );

    worker = await startLocalWorker({
      config: DEFAULT_CONFIG,
      persistDir,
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
      }),
      redactor,
    });
    clerkFixture.setOrigin(worker.base);

    const hostedHeaders = (clerkUserId) => ({
      authorization: `Bearer ${clerkFixture.sessionToken(clerkUserId)}`,
      origin: worker.base,
    });
    const memberHeaders = hostedHeaders("user_alice");

    // Seed a published Note (with committed blob, thumbnail and PNG
    // attachment) and a separate Note behind an active Share link.
    const publicFileId = await createNote(worker.base, memberHeaders, publicName);
    const sharedFileId = await createNote(worker.base, memberHeaders, sharedName);
    const publicSave = await request(worker.base, `/api/files/${publicFileId}`, {
      method: "PUT",
      headers: memberHeaders,
      json: notesBlob(`# ${publicName}\n\n${noteBody}\n`),
    });
    checkStatus("published Note saves a committed blob", publicSave, 200);
    const sharedSave = await request(worker.base, `/api/files/${sharedFileId}`, {
      method: "PUT",
      headers: memberHeaders,
      json: notesBlob(`# ${sharedName}\n\n${sharedBody}\n`),
    });
    checkStatus("shared Note saves a committed blob", sharedSave, 200);
    const committedRows = sql(
      `SELECT committed_key FROM files WHERE id IN ('${publicFileId}', '${sharedFileId}')`,
    );
    check(
      "committed storage pointer is persisted for both Notes",
      committedRows.length === 2 &&
        committedRows.every(
          (row) =>
            typeof row.committed_key === "string" && row.committed_key.startsWith("committed/"),
        ),
      `rows ${committedRows.length}`,
    );

    const publicThumbPut = await request(worker.base, `/api/files/${publicFileId}/thumb`, {
      method: "PUT",
      headers: { ...memberHeaders, "content-type": "image/svg+xml" },
      body: svgThumb,
    });
    checkStatus("published Note thumbnail is stored", publicThumbPut, 200);
    const sharedThumbPut = await request(worker.base, `/api/files/${sharedFileId}/thumb`, {
      method: "PUT",
      headers: { ...memberHeaders, "content-type": "image/svg+xml" },
      body: svgThumb,
    });
    checkStatus("shared Note thumbnail is stored", sharedThumbPut, 200);

    const attachment = await request(
      worker.base,
      `/api/files/${publicFileId}/attachments?name=${encodeURIComponent(attachmentName)}`,
      { method: "POST", headers: { ...memberHeaders, "content-type": "image/png" }, body: PNG },
    );
    checkStatus("public Note PNG attachment is stored", attachment, 200);
    if (attachment.status !== 200 || typeof attachment.json?.id !== "string") {
      throw new Error(`attachment upload failed: ${attachment.status}`);
    }

    const publication = await request(worker.base, `/api/files/${publicFileId}/publication`, {
      method: "PUT",
      headers: memberHeaders,
      json: { slug: publicSlug },
    });
    checkStatus("Note is published under a deterministic slug", publication, 200);
    const share = await request(worker.base, `/api/files/${sharedFileId}/shares`, {
      method: "POST",
      headers: memberHeaders,
      json: {},
    });
    checkStatus("Share link is active", share, 200);
    if (share.status !== 200 || typeof share.json?.token !== "string") {
      throw new Error(`share creation failed: ${share.status}`);
    }
    const shareToken = share.json.token;
    redactor.add(shareToken);

    const publicUrl = `/alice-notes/${publicSlug}`;
    const workspaceThumbUrl = `/api/files/${publicFileId}/thumb?v=1`;
    const shareUrl = `/api/share/${shareToken}`;
    const fx = {
      owner: { clerkUserId: "user_owner", username: "satryaputra" },
      member: {
        clerkUserId: "user_alice",
        username: "alice-notes",
        githubLogin: "alice-github",
        email: memberEmail,
      },
      publicName,
      publicUrl,
      publicItemUrl: `/api/public/alice-notes/items/${publicSlug}`,
      publicThumbUrl: `/api/public/alice-notes/thumbs/${publicFileId}`,
      publicAttachmentUrl: `/api/public/alice-notes/notes/${publicSlug}/attachments/${attachment.json.id}`,
      publicDownloadUrl: `/api/public/alice-notes/notes/${publicSlug}/download`,
      workspaceThumbUrl,
      shareToken,
      shareUrl,
      shareThumbUrl: `${shareUrl}/thumb`,
      noteBody,
      sharedBody,
      thumbMarker,
      pngBytes: PNG,
      sentinels: [
        "alice-notes",
        "alice-github",
        memberEmail,
        publicName,
        sharedName,
        noteBody,
        sharedBody,
        thumbMarker,
        attachmentName,
        shareToken,
      ],
    };

    // Confirm the #24/#25 no-store and revalidation headers are present before
    // the browser cache journey begins.
    const baselineThumb = await request(worker.base, workspaceThumbUrl, { headers: memberHeaders });
    check(
      "[baseline] hosted workspace thumbnail is no-store",
      baselineThumb.status === 200 &&
        /no-store/i.test(baselineThumb.headers.get("cache-control") ?? ""),
      `status ${baselineThumb.status}, cache ${baselineThumb.headers.get("cache-control")}`,
    );
    const baselineShare = await request(worker.base, shareUrl);
    check(
      "[baseline] Share link response is no-store",
      baselineShare.status === 200 &&
        /no-store/i.test(baselineShare.headers.get("cache-control") ?? ""),
      `status ${baselineShare.status}, cache ${baselineShare.headers.get("cache-control")}`,
    );
    const baselinePublic = await request(worker.base, publicUrl);
    check(
      "[baseline] public HTML requires revalidation",
      baselinePublic.status === 200 &&
        /must-revalidate/i.test(baselinePublic.headers.get("cache-control") ?? "") &&
        baselinePublic.text.includes(noteBody),
      `status ${baselinePublic.status}`,
    );

    await hostedLifecycleRegressionJourney(worker.base, fx, clerkFixture, {
      check,
      shotsDir,
      redactor,
      lifecycle,
      request,
      hostedHeaders,
    });
  } catch (error) {
    check(
      "acceptance 24/25 script completed without unexpected errors",
      false,
      redactor.error(error),
    );
  } finally {
    stopWatchdog();
    await lifecycle.run();
  }

  const total = summary();
  console.log("");
  console.log(`Acceptance 24/25 checks: ${total.passed}/${total.total} passed`);
  if (total.failed.length) {
    console.log("Failures:");
    for (const failure of total.failed) {
      console.log(`- ${failure.name} (${redactor.text(failure.detail)})`);
    }
    process.exitCode = 1;
  }
}

await main();
