#!/usr/bin/env node
// biome-ignore-all lint/suspicious/noConsole: CLI script reports to stdout
// Issue #27 acceptance: publish Notes with slugs, guest reader journeys.
//
// Self-contained local run (no root `.dev.vars`, no shared dev state):
//
//   node scripts/acceptance-27-publish-notes.mjs
//   node scripts/acceptance-27-publish-notes.mjs --http-only

import { writeFileSync } from "node:fs";
import process from "node:process";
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

const HTTP_ONLY = process.argv.includes("--http-only");
const OWNER_GITHUB_ID = "9301";
const UNAVAILABLE = "This page is unavailable";

function notesBlob(source) {
  return JSON.stringify({ kind: "notes", format: "markdown-v1", source });
}

async function main() {
  const redactor = createRedactor();
  const lifecycle = createLifecycle();
  installSignalHandlers(lifecycle);
  const stopWatchdog = installWatchdog(900_000, lifecycle, { label: "ACCEPTANCE 27" });
  const checks = createChecks();
  const { check, summary } = checks;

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

    const ts = Date.now();
    sql(
      `INSERT INTO users (id, email, password_hash, first_name, last_name, is_admin, disabled, created_at, updated_at, last_login_at) VALUES ('user-owner-27', 'owner@acceptance27.test', 'unusable-hosted-hash', 'Hosted', 'Owner', 1, 0, ${ts}, ${ts}, NULL)`,
    );
    sql(
      `INSERT INTO users (id, email, password_hash, first_name, last_name, is_admin, disabled, created_at, updated_at, last_login_at) VALUES ('user-alice-27', 'alice@acceptance27.test', 'unusable-hosted-hash', 'Alice', 'Notes', 0, 0, ${ts}, ${ts}, NULL)`,
    );
    sql(
      `INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at) VALUES ('user-owner-27', 'user_owner_27', '${OWNER_GITHUB_ID}', 'satryaputra', ${ts}, ${ts})`,
    );
    sql(
      `INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at) VALUES ('user-alice-27', 'user_alice_27', '2301', 'alice-notes', ${ts}, ${ts})`,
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
        OWNER_GITHUB_ID,
        SESSION_SECRET: creds.sessionSecret,
      }),
      redactor,
    });

    const live = await request(worker.base, "/alice-notes/playwright-note");
    check("live public Note returns HTML", live.status === 200, `status ${live.status}`);
    check("SSR article includes Note body", live.text.includes("Hello public readers."));
    check("SSR includes canonical metadata", live.text.includes('rel="canonical"'));
    check("SSR includes Open Graph title", live.text.includes('property="og:title"'));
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
      await browserJourney(worker.base, {
        check,
        shotsDir,
        redactor,
        lifecycle,
        sql,
      });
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

async function browserJourney(base, opts) {
  const { check, shotsDir, redactor, lifecycle, sql } = opts;
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({
    headless: true,
    args: ["--disable-dev-shm-usage"],
  });
  lifecycle.register(() => browser.close().catch(() => undefined));
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(redactor.error(error)));

    await page.goto(`${base}/alice-notes`);
    await page.getByRole("link", { name: "Playwright note" }).click();
    await page.waitForURL("**/alice-notes/playwright-note");
    check(
      "profile opens the Note in the same tab",
      page.url().includes("/alice-notes/playwright-note"),
    );
    await page.getByRole("heading", { name: "Playwright note", exact: true }).first().waitFor();
    check(
      "reader shows the Note body",
      (await page.locator("body").innerText()).includes("Hello public readers."),
    );
    check(
      "reader offers Copy link",
      await page.getByRole("button", { name: "Copy link" }).isVisible(),
    );
    check(
      "reader has no promotional banner",
      !(await page.locator("body").innerText()).includes("Try free"),
    );
    await page.screenshot({ path: `${shotsDir}/reader.png`, fullPage: true });

    await page.reload();
    await page.getByRole("heading", { name: "Playwright note", exact: true }).first().waitFor();
    check(
      "direct reload keeps the public Note readable",
      page.url().includes("/alice-notes/playwright-note"),
    );

    const noJs = await browser.newContext({
      javaScriptEnabled: false,
      viewport: { width: 1280, height: 900 },
    });
    const noJsPage = await noJs.newPage();
    await noJsPage.goto(`${base}/alice-notes/playwright-note`);
    const html = await noJsPage.content();
    check("JavaScript-disabled HTML includes the article", html.includes("Hello public readers."));
    check("JavaScript-disabled HTML includes canonical", html.includes('rel="canonical"'));
    check("JavaScript-disabled HTML includes Open Graph", html.includes('property="og:title"'));
    await noJs.close();

    sql(`UPDATE files SET deleted_at = ${Date.now()} WHERE id = 'note-playwright-27'`);
    await page.reload();
    await page.getByText(UNAVAILABLE).waitFor();
    check(
      "warmed reader cannot keep a trashed Note",
      (await page.locator("body").innerText()).includes(UNAVAILABLE),
    );
    sql(`UPDATE files SET deleted_at = NULL WHERE id = 'note-playwright-27'`);

    check("browser journey raised no page errors", pageErrors.length === 0, pageErrors.join("; "));
    await context.close();
  } catch (error) {
    check("browser journey completed", false, redactor.error(error));
  }
}

await main();
