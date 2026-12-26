#!/usr/bin/env node
// biome-ignore-all lint/suspicious/noConsole: CLI script reports to stdout
// Issue #27 acceptance: publish Notes with slugs, creator and guest journeys.
// The creator Playwright journey also covers profile curation for issue #32.
//
// Self-contained local run (no root `.dev.vars`, no shared dev state):
//
//   node scripts/acceptance-27-publish-notes.mjs
//   node scripts/acceptance-27-publish-notes.mjs --http-only

import { writeFileSync } from "node:fs";
import process from "node:process";
import { creatorJourney, readerJourney } from "./lib/acceptance27-browser.mjs";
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
  runWrangler,
  startLocalWorker,
  syntheticCredentials,
} from "./lib/harness.mjs";
import { HOSTED_OWNER_GITHUB_ID, startHostedClerkFixture } from "./lib/hosted-clerk-fixture.mjs";

const HTTP_ONLY = process.argv.includes("--http-only");
const UNAVAILABLE = "This page is unavailable";

function notesBlob(source) {
  return JSON.stringify({ kind: "notes", format: "markdown-v1", source });
}

function seedHostedUser(sql, { id, email, firstName, lastName, admin }) {
  const ts = Date.now();
  sql(
    `INSERT INTO users (id, email, password_hash, first_name, last_name, is_admin, disabled, created_at, updated_at, last_login_at) VALUES ('${id}', '${email}', 'unusable-hosted-hash', '${firstName}', '${lastName}', ${admin ? 1 : 0}, 0, ${ts}, ${ts}, NULL)`,
  );
}

async function main() {
  const redactor = createRedactor();
  const lifecycle = createLifecycle();
  installSignalHandlers(lifecycle);
  const stopWatchdog = installWatchdog(1_200_000, lifecycle, { label: "ACCEPTANCE 27" });
  const checks = createChecks();
  const { check, summary } = checks;
  let clerkFixture = null;

  try {
    const workspace = createTempWorkspace("notable-27-");
    lifecycle.register(() => workspace.cleanup());
    let worker = null;
    lifecycle.register(() => worker?.stop());
    const persistDir = workspace.path("state");
    const assetsDir = workspace.path("assets");
    const envDir = workspace.path("env");
    const shotsDir = prepareOutputDir(process.env.ACCEPTANCE_27_SHOTS, "notable-27-shots");
    const blobFile = workspace.path("playwright-note.json");
    console.log(`Screenshots: ${shotsDir}`);

    const creds = syntheticCredentials("acceptance27");
    redactor.add(creds.sessionSecret);
    const sql = (command) => d1Query({ config: DEFAULT_CONFIG, persistDir, command, redactor });

    buildIsolatedAssets(assetsDir, { redactor, mode: "hosted" });
    migrateLocal({ config: DEFAULT_CONFIG, persistDir, redactor });

    const hostedAccounts = [
      {
        clerkUserId: "user_owner",
        githubId: HOSTED_OWNER_GITHUB_ID,
        githubLogin: "satryaputra",
        imageUrl: "https://avatars.githubusercontent.test/u/9001",
      },
      {
        clerkUserId: "user_alice",
        githubId: "2301",
        githubLogin: "alice-github",
        imageUrl: "https://avatars.githubusercontent.test/u/2301",
      },
    ];
    clerkFixture = await startHostedClerkFixture(hostedAccounts);
    lifecycle.register(() => clerkFixture?.stop());

    seedHostedUser(sql, {
      id: "user-owner-27",
      email: "owner@acceptance27.test",
      firstName: "Hosted",
      lastName: "Owner",
      admin: true,
    });
    seedHostedUser(sql, {
      id: "user-alice-27",
      email: "hosted.2301@users.noreply.notable.invalid",
      firstName: "alice-github",
      lastName: "",
      admin: false,
    });
    const ts = Date.now();
    sql(
      `INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at) VALUES ('user-owner-27', 'user_owner', '${HOSTED_OWNER_GITHUB_ID}', 'satryaputra', ${ts}, ${ts})`,
    );
    sql(
      `INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at) VALUES ('user-alice-27', 'user_alice', '2301', 'alice-github', ${ts}, ${ts})`,
    );
    sql(
      `INSERT INTO hosted_reserved_names (name, user_id, created_at) VALUES ('satryaputra', 'user-owner-27', ${ts})`,
    );
    sql(
      `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('alice-notes', 'user-alice-27', NULL, ${ts})`,
    );
    sql(
      `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES ('note-playwright-27', 'user-alice-27', NULL, 'Playwright note', 'notes', 1, 120, NULL, 0, 0, ${ts}, ${ts}, NULL, NULL, NULL)`,
    );
    sql(
      `INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, allow_download, source, public_pin, public_position, created_at, updated_at) VALUES ('pub-playwright-27', 'user-alice-27', 'file', 'note-playwright-27', 'playwright-note', 1, 'direct', NULL, NULL, ${ts}, ${ts})`,
    );
    writeFileSync(
      blobFile,
      notesBlob(
        "# Playwright note\n\nHello public readers.\n\n```ts\nconst n = 1;\n```\n\n```mermaid\ngraph TD; A-->B;\n```\n",
      ),
    );
    runWrangler(
      [
        "r2",
        "object",
        "put",
        "notable-self-hosted/scenes/note-playwright-27.json",
        "--file",
        blobFile,
        "--content-type",
        "application/json",
        "--local",
        "--persist-to",
        persistDir,
        "--config",
        DEFAULT_CONFIG,
      ],
      { redactor },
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

    const live = await request(worker.base, "/alice-notes/playwright-note");
    check("live public Note returns HTML", live.status === 200, `status ${live.status}`);
    check("SSR article includes Note body", live.text.includes("Hello public readers."));
    const canonical = /<link\s+rel="canonical"\s+href="([^"]+)"/i.exec(live.text)?.[1] ?? "";
    const ogTitle = /<meta\s+property="og:title"\s+content="([^"]+)"/i.exec(live.text)?.[1] ?? "";
    const ogUrl = /<meta\s+property="og:url"\s+content="([^"]+)"/i.exec(live.text)?.[1] ?? "";
    check(
      "SSR canonical value uses the public slug",
      canonical === `${worker.base}/alice-notes/playwright-note`,
      canonical,
    );
    check(
      "SSR Open Graph values use the public Note title and canonical URL",
      ogTitle === "Playwright note · alice-notes · Notable" &&
        ogUrl === `${worker.base}/alice-notes/playwright-note`,
      JSON.stringify({ ogTitle, ogUrl }),
    );
    check("public Note page has no promotional banner", !live.text.includes("Try free"));
    check(
      "live public Note revalidates caches",
      String(live.headers.get("cache-control") ?? "").includes("must-revalidate"),
    );

    const downloadOn = await request(
      worker.base,
      "/api/public/alice-notes/notes/playwright-note/download",
    );
    check(
      "download succeeds while Allow downloads is on",
      downloadOn.status === 200,
      `status ${downloadOn.status}`,
    );

    sql(`UPDATE hosted_publications SET allow_download = 0 WHERE id = 'pub-playwright-27'`);
    const downloadOff = await request(
      worker.base,
      "/api/public/alice-notes/notes/playwright-note/download",
    );
    check("download is refused after Allow downloads is turned off", downloadOff.status === 403);
    const stillReadable = await request(worker.base, "/alice-notes/playwright-note");
    check("readers can still open the Note with downloads off", stillReadable.status === 200);
    sql(`UPDATE hosted_publications SET allow_download = 1 WHERE id = 'pub-playwright-27'`);

    if (!HTTP_ONLY) {
      await readerJourney(worker.base, {
        check,
        shotsDir,
        redactor,
        lifecycle,
        sql,
        fixture: clerkFixture,
      });
      await creatorJourney(
        worker.base,
        {
          alice: {
            clerkUserId: "user_alice",
            username: "alice-notes",
          },
        },
        clerkFixture,
        {
          check,
          shotsDir,
          redactor,
          lifecycle,
          request,
          hostedHeaders,
        },
      );
    }

    sql(`DELETE FROM hosted_publications WHERE id = 'pub-playwright-27'`);
    const withdrawn = await request(worker.base, "/alice-notes/playwright-note");
    check("withdrawn public URL returns generic 404", withdrawn.status === 404);
    check("withdrawn public URL uses the unavailable page", withdrawn.text.includes(UNAVAILABLE));
    check("withdrawn public URL does not redirect", !withdrawn.headers.get("location"));

    sql(`UPDATE files SET deleted_at = ${Date.now()} WHERE id = 'note-playwright-27'`);
    sql(
      `INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, allow_download, source, public_pin, public_position, created_at, updated_at) VALUES ('pub-playwright-27', 'user-alice-27', 'file', 'note-playwright-27', 'playwright-note', 1, 'direct', NULL, NULL, ${ts}, ${ts})`,
    );
    const trashed = await request(worker.base, "/alice-notes/playwright-note");
    check("trashed published Note returns generic 404", trashed.status === 404);
  } catch (error) {
    check("acceptance-27 script completed without unexpected errors", false, redactor.error(error));
  } finally {
    stopWatchdog();
    await lifecycle.run();
  }

  const total = summary();
  console.log("");
  console.log(`Acceptance 27 checks: ${total.passed}/${total.total} passed`);
  if (total.failed.length) {
    console.log("Failures:");
    for (const failure of total.failed) {
      console.log(`- ${failure.name} (${redactor.text(failure.detail)})`);
    }
    process.exitCode = 1;
  }
}

await main();
