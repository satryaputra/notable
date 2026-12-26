#!/usr/bin/env node
// biome-ignore-all lint/suspicious/noConsole: CLI script reports to stdout
// Issue #30 acceptance: public folders, inherited access, and folder navigation.
//
// Self-contained local run (no root `.dev.vars`, no shared dev state):
//
//   node scripts/acceptance-30-public-folders.mjs
//   node scripts/acceptance-30-public-folders.mjs --http-only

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
  startLocalWorker,
  syntheticCredentials,
} from "./lib/harness.mjs";
import { installHostedClerkRoutes, startHostedClerkFixture } from "./lib/hosted-clerk-fixture.mjs";

const HTTP_ONLY = process.argv.includes("--http-only");
const OWNER_GITHUB_ID = "9302";
const UNAVAILABLE = "This page is unavailable";

async function main() {
  const redactor = createRedactor();
  const lifecycle = createLifecycle();
  installSignalHandlers(lifecycle);
  const stopWatchdog = installWatchdog(900_000, lifecycle, { label: "ACCEPTANCE 30" });
  const checks = createChecks();
  const { check, summary } = checks;

  try {
    const workspace = createTempWorkspace("notable-30-");
    lifecycle.register(() => workspace.cleanup());
    let worker = null;
    lifecycle.register(() => worker?.stop());
    const persistDir = workspace.path("state");
    const assetsDir = workspace.path("assets");
    const envDir = workspace.path("env");
    let clerkFixture = null;
    lifecycle.register(() => clerkFixture?.stop());
    const shotsDir = prepareOutputDir(process.env.ACCEPTANCE_30_SHOTS, "notable-30-shots");
    console.log(`Screenshots: ${shotsDir}`);

    const creds = syntheticCredentials("acceptance30");
    redactor.add(creds.sessionSecret);
    const sql = (command) => d1Query({ config: DEFAULT_CONFIG, persistDir, command, redactor });

    buildIsolatedAssets(assetsDir, { redactor, mode: "hosted" });
    migrateLocal({ config: DEFAULT_CONFIG, persistDir, redactor });

    const ts = Date.now();
    sql(
      `INSERT INTO users (id, email, password_hash, first_name, last_name, is_admin, disabled, created_at, updated_at, last_login_at) VALUES ('user-owner-30', 'owner@acceptance30.test', 'unusable-hosted-hash', 'Hosted', 'Owner', 1, 0, ${ts}, ${ts}, NULL)`,
    );
    sql(
      `INSERT INTO users (id, email, password_hash, first_name, last_name, is_admin, disabled, created_at, updated_at, last_login_at) VALUES ('user-alice-30', 'alice@acceptance30.test', 'unusable-hosted-hash', 'Alice', 'Folders', 0, 0, ${ts}, ${ts}, NULL)`,
    );
    sql(
      `INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at) VALUES ('user-owner-30', 'user_owner_30', '${OWNER_GITHUB_ID}', 'satryaputra', ${ts}, ${ts})`,
    );
    sql(
      `INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at) VALUES ('user-alice-30', 'user_alice', '2302', 'alice-notes', ${ts}, ${ts})`,
    );
    sql(
      `INSERT INTO hosted_reserved_names (name, user_id, created_at) VALUES ('satryaputra', 'user-owner-30', ${ts})`,
    );
    sql(
      `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('alice-notes', 'user-alice-30', NULL, ${ts})`,
    );
    sql(
      `INSERT INTO folders (id, owner, parent_id, name, created_at, updated_at, deleted_at, trashed_via, starred_at, icon, color, description, status, pinned_at) VALUES ('folder-guides-30', 'user-alice-30', NULL, 'Guides', ${ts}, ${ts}, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`,
    );
    sql(
      `INSERT INTO folders (id, owner, parent_id, name, created_at, updated_at, deleted_at, trashed_via, starred_at, icon, color, description, status, pinned_at) VALUES ('folder-week-30', 'user-alice-30', 'folder-guides-30', 'Week 1', ${ts}, ${ts}, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`,
    );
    sql(
      `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES ('note-monday-30', 'user-alice-30', 'folder-week-30', 'Monday', 'notes', 1, 80, NULL, 0, 0, ${ts}, ${ts}, NULL, NULL, NULL)`,
    );
    sql(
      `INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, allow_download, source, public_pin, public_position, created_at, updated_at) VALUES ('pub-guides-30', 'user-alice-30', 'folder', 'folder-guides-30', 'guides', 1, 'direct', NULL, NULL, ${ts}, ${ts})`,
    );
    sql(
      `INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, allow_download, source, public_pin, public_position, created_at, updated_at) VALUES ('pub-week-30', 'user-alice-30', 'folder', 'folder-week-30', 'week-1', 1, 'inherited', NULL, NULL, ${ts}, ${ts})`,
    );
    sql(
      `INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, allow_download, source, public_pin, public_position, created_at, updated_at) VALUES ('pub-monday-30', 'user-alice-30', 'file', 'note-monday-30', 'monday', 1, 'inherited', NULL, NULL, ${ts}, ${ts})`,
    );

    clerkFixture = await startHostedClerkFixture([
      {
        clerkUserId: "user_alice",
        githubId: "2302",
        githubLogin: "alice-notes",
        imageUrl: "https://avatars.githubusercontent.test/u/2302",
      },
    ]);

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
        CLERK_SECRET_KEY: clerkFixture.secret,
        CLERK_PUBLISHABLE_KEY: clerkFixture.publishableKey,
        CLERK_JWT_KEY: clerkFixture.jwtKey,
        CLERK_ISSUER: clerkFixture.issuer,
        CLERK_API_URL: clerkFixture.apiUrl,
      }),
      redactor,
    });
    clerkFixture.setOrigin(worker.base);
    const creatorCookie = `__session=${clerkFixture.sessionToken("user_alice")}`;
    const creator = (pathname, opts = {}) =>
      request(worker.base, pathname, { ...opts, cookie: creatorCookie });

    const profile = await request(worker.base, "/api/public/alice-notes");
    const items = profile.json?.items ?? [];
    check(
      "profile lists the published folder root",
      items.some((item) => item.slug === "guides"),
    );
    check(
      "profile hides nested inherited descendants",
      !items.some((item) => item.slug === "week-1" || item.slug === "monday"),
    );

    const folder = await request(worker.base, "/alice-notes/guides");
    check("public folder HTML is readable", folder.status === 200, `status ${folder.status}`);
    check("public folder lists the nested folder", folder.text.includes("Week 1"));
    check("public folder does not flatten nested Notes", !folder.text.includes("Monday"));
    check("public folder has no promotional banner", !folder.text.includes("Try free"));

    // Conflicting Share restoration: the parent is published with downloads
    // disabled while a trashed child still holds a download-enabled link.
    sql(
      `INSERT INTO folders (id, owner, parent_id, name, created_at, updated_at, deleted_at, trashed_via, starred_at, icon, color, description, status, pinned_at) VALUES ('folder-restore-30', 'user-alice-30', NULL, 'Restore guides', ${ts}, ${ts}, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`,
    );
    sql(
      `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES ('note-restore-shared-30', 'user-alice-30', 'folder-restore-30', 'Shared leaf', 'notes', 1, 80, NULL, 0, 0, ${ts}, ${ts}, ${ts}, NULL, NULL)`,
    );
    sql(
      `INSERT INTO shares (token, owner, target_type, target_id, permission, allow_download, label, created_at, expires_at, revoked_at, last_accessed_at) VALUES ('tok-restore-30', 'user-alice-30', 'file', 'note-restore-shared-30', 'read', 1, 'Old link', ${ts}, NULL, NULL, NULL)`,
    );
    const publishedRestore = await creator("/api/folders/folder-restore-30/publication", {
      method: "PUT",
      json: { confirm: true, allowDownload: false },
    });
    check("parent publishes with downloads disabled", publishedRestore.status === 200);
    const restoreRefused = await creator("/api/items/restore", {
      method: "POST",
      json: { items: [{ type: "file", id: "note-restore-shared-30" }] },
    });
    check(
      "conflicting Share restoration requires explicit confirmation",
      restoreRefused.status === 409 &&
        restoreRefused.json?.code === "PUBLICATION_EXPOSURE_CONFIRMATION_REQUIRED" &&
        (restoreRefused.json?.conflicts ?? []).length === 1,
      `status ${restoreRefused.status}`,
    );
    check(
      "canceled restore leaves the child hidden",
      (await request(worker.base, "/alice-notes/shared-leaf")).status === 404,
    );
    const restoreConfirmed = await creator("/api/items/restore", {
      method: "POST",
      json: { items: [{ type: "file", id: "note-restore-shared-30" }], confirm: true },
    });
    check("confirmed restore resolves the conflict", restoreConfirmed.status === 200);
    check(
      "previous Share token is withdrawn",
      (await request(worker.base, "/api/share/tok-restore-30")).status === 404,
    );
    check(
      "restored child is public with inherited no-download policy",
      (await request(worker.base, "/alice-notes/shared-leaf")).status === 200 &&
        (await request(worker.base, "/api/public/alice-notes/notes/shared-leaf/download"))
          .status === 403,
    );

    // Two new children with the same title must claim distinct slugs.
    const twinOne = await creator("/api/files", {
      method: "POST",
      json: { name: "Twin note", kind: "notes", folderId: "folder-restore-30" },
    });
    const twinTwo = await creator("/api/files", {
      method: "POST",
      json: { name: "Twin note", kind: "notes", folderId: "folder-restore-30" },
    });
    const restoreFolder = await request(
      worker.base,
      "/api/public/alice-notes/items/restore-guides",
    );
    const twinSlugs = (restoreFolder.json?.items ?? [])
      .map((item) => item.slug)
      .filter((slug) => typeof slug === "string" && slug.startsWith("twin-note"));
    check(
      "identically named children receive distinct inherited slugs",
      twinOne.status === 200 &&
        twinTwo.status === 200 &&
        twinSlugs.length === 2 &&
        new Set(twinSlugs).size === 2,
      JSON.stringify(twinSlugs),
    );
    const twinPages = await Promise.all(
      twinSlugs.map((slug) => request(worker.base, `/alice-notes/${slug}`)),
    );
    check(
      "both inherited child URLs work",
      twinSlugs.length === 2 && twinPages.every((page) => page.status === 200),
      JSON.stringify(twinPages.map((page) => page.status)),
    );

    const nested = await request(worker.base, "/api/public/alice-notes/items/week-1");
    check("nested folder JSON is public", nested.status === 200);
    check(
      "nested folder breadcrumbs show only visible ancestors",
      JSON.stringify(nested.json?.breadcrumbs ?? []).includes("Guides") &&
        !JSON.stringify(nested.json ?? {}).includes("folderId"),
    );

    sql(`DELETE FROM hosted_publications WHERE id = 'pub-guides-30'`);
    const withdrawn = await request(worker.base, "/alice-notes/monday");
    check("withdrawn ancestor hides inherited Note", withdrawn.status === 404);
    check(
      "withdrawn inherited URL uses the unavailable page",
      withdrawn.text.includes(UNAVAILABLE),
    );

    if (!HTTP_ONLY) {
      sql(
        `INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, allow_download, source, public_pin, public_position, created_at, updated_at) VALUES ('pub-guides-30', 'user-alice-30', 'folder', 'folder-guides-30', 'guides', 1, 'direct', NULL, NULL, ${ts}, ${ts})`,
      );
      await browserJourney(worker.base, {
        check,
        shotsDir,
        redactor,
        lifecycle,
        clerkFixture,
      });
    }
  } catch (error) {
    check("acceptance-30 script completed without unexpected errors", false, redactor.error(error));
  } finally {
    stopWatchdog();
    await lifecycle.run();
  }

  const total = summary();
  console.log("");
  console.log(`Acceptance 30 checks: ${total.passed}/${total.total} passed`);
  if (total.failed.length) {
    console.log("Failures:");
    for (const failure of total.failed) {
      console.log(`- ${failure.name} (${redactor.text(failure.detail)})`);
    }
    process.exitCode = 1;
  }
}

async function safeMoveJourney(page, base, check) {
  const destinationResponse = await page.request.post(`${base}/api/folders`, {
    data: { name: "Safe move destination" },
  });
  const destination = await destinationResponse.json();
  if (!destinationResponse.ok() || !destination.id) {
    check("safe move fixture creates destination", false, `status ${destinationResponse.status()}`);
    return;
  }
  const published = await page.request.put(`${base}/api/folders/${destination.id}/publication`, {
    data: { confirm: true, allowDownload: true },
  });
  const created = await page.request.post(`${base}/api/files`, {
    data: { name: "Linked move draft", kind: "notes" },
  });
  const file = await created.json();
  if (!published.ok() || !created.ok() || !file.id) {
    check("safe move fixture creates public destination and Note", false);
    return;
  }
  await page.request.put(`${base}/api/files/${file.id}`, {
    headers: { "content-type": "application/json" },
    data: JSON.stringify({
      kind: "notes",
      format: "markdown-v1",
      source: "# Linked move draft\n\nSafe move fixture.",
    }),
  });
  const shared = await page.request.post(`${base}/api/files/${file.id}/shares`, {
    data: { allowDownload: true },
  });
  const share = await shared.json();
  if (!shared.ok() || !share.token) {
    check("safe move fixture creates a direct Share link", false);
    return;
  }

  await page.goto(`${base}/files`);
  const source = page.locator(`[data-item-key="file:${file.id}"]`);
  await source.waitFor();
  const shareBadge = source.locator('[data-visibility-badge="share"]');
  check(
    "All files identifies a Share with an accessible explanation",
    (await shareBadge.getAttribute("aria-label")) === "Share; anyone with the link can view",
  );

  const openMoveDialog = async () => {
    await source.getByRole("button", { name: "More actions for Linked move draft" }).click();
    await page.getByRole("menuitem", { name: /^Move to(?! Trash)/ }).click();
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    await dialog
      .getByRole("listbox", { name: "Destination folder" })
      .getByRole("option")
      .filter({ hasText: "Safe move destination" })
      .click();
    await dialog.getByRole("button", { name: "Move here" }).click();
    return page.getByRole("alertdialog");
  };

  const canceled = await openMoveDialog();
  await canceled.waitFor();
  check(
    "move confirmation lists the affected item, conflicting link and indexing risk",
    (await canceled.innerText()).includes("Linked move draft") &&
      (await canceled.innerText()).includes("Share links will be revoked") &&
      (await canceled.innerText()).includes("search engines"),
  );
  await canceled.getByRole("button", { name: "Cancel" }).click();
  await canceled.waitFor({ state: "hidden" });
  const unchanged = await page.request.get(`${base}/api/files/${file.id}/meta`);
  const unchangedMeta = await unchanged.json();
  const workingLink = await page.request.get(`${base}/api/share/${share.token}`);
  check(
    "canceling the move leaves the parent and Share link unchanged",
    unchangedMeta.folderId === null && workingLink.ok(),
  );

  const confirmed = await openMoveDialog();
  const moveResponse = page.waitForResponse((res) => res.url().endsWith("/api/items/move"));
  await confirmed.getByRole("button", { name: "Move and revoke links" }).click();
  await confirmed.waitFor({ state: "hidden" });
  await moveResponse;
  const moved = await page.request.get(`${base}/api/files/${file.id}/meta`);
  const movedMeta = await moved.json();
  const revokedLink = await page.request.get(`${base}/api/share/${share.token}`);
  await page
    .locator(`[data-item-key="file:${file.id}"] [data-visibility-badge="public"]`)
    .waitFor();
  const publicBadge = page.locator(
    `[data-item-key="file:${file.id}"] [data-visibility-badge="public"]`,
  );
  check(
    "confirmed move revokes the conflicting link and shows inherited Public access",
    movedMeta.folderId === destination.id &&
      revokedLink.status() === 404 &&
      (await publicBadge.getAttribute("aria-label"))?.includes("Safe move destination"),
  );

  // All files lists documents only. A project displays both drag endpoints.
  const project = await (
    await page.request.post(`${base}/api/folders`, {
      data: { name: "Drag project" },
    })
  ).json();
  const target = await (
    await page.request.post(`${base}/api/folders`, {
      data: { name: "Drag destination", parentId: project.id },
    })
  ).json();
  const publish = await page.request.put(`${base}/api/folders/${target.id}/publication`, {
    data: { confirm: true, allowDownload: true },
  });
  check("drag destination is public", publish.ok(), `status ${publish.status()}`);
  const dragCreated = await page.request.post(`${base}/api/files`, {
    data: { name: "Drag move draft", kind: "notes", folderId: project.id },
  });
  const dragFile = await dragCreated.json();
  await page.request.put(`${base}/api/files/${dragFile.id}`, {
    headers: { "content-type": "application/json" },
    data: JSON.stringify({
      kind: "notes",
      format: "markdown-v1",
      source: "# Drag move draft\n\nDrag fixture.",
    }),
  });
  await page.goto(`${base}/folders/${project.id}`);
  const dragSource = page.locator(`[data-item-key="file:${dragFile.id}"]`);
  const dragTarget = page.locator(`[data-item-key="folder:${target.id}"]`);
  await dragSource.dragTo(dragTarget);
  const dragConfirmation = page.getByRole("alertdialog");
  await dragConfirmation.waitFor();
  await dragConfirmation.getByRole("button", { name: "Cancel" }).click();
  await dragConfirmation.waitFor({ state: "hidden" });
  const stillPrivate = await page.request.get(`${base}/api/files/${dragFile.id}/meta`);
  check(
    "canceling a drag preview leaves its item at the original parent",
    (await stillPrivate.json()).folderId === project.id,
  );

  await dragSource.dragTo(dragTarget);
  const acceptedDrag = page.getByRole("alertdialog");
  const dragResponse = page.waitForResponse((res) => res.url().endsWith("/api/items/move"));
  await acceptedDrag.getByRole("button", { name: "Move and publish" }).click();
  await acceptedDrag.waitFor({ state: "hidden" });
  await dragResponse;
  const dragResult = await page.request.get(`${base}/api/files/${dragFile.id}/meta`);
  check(
    "dragging private work into a Public folder requires and honors confirmation",
    (await dragResult.json()).folderId === target.id,
  );
}

async function browserJourney(base, opts) {
  const { check, shotsDir, redactor, lifecycle, clerkFixture } = opts;
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({
    headless: true,
    args: ["--disable-dev-shm-usage"],
  });
  lifecycle.register(() => browser.close().catch(() => undefined));
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await installHostedClerkRoutes(context, clerkFixture);
    const creatorPage = await context.newPage();
    creatorPage.setDefaultTimeout(20_000);
    await creatorPage.goto(`${base}/login`);
    await creatorPage.getByRole("button", { name: /Continue with GitHub/i }).click();
    await creatorPage.waitForURL("**/dashboard");
    check("creator can sign in to manage publications", creatorPage.url().includes("/dashboard"));

    const created = await creatorPage.request.post(`${base}/api/folders`, {
      data: { name: "Creator dialog folder" },
    });
    const createdFolder = await created.json();
    check(
      "creator can create a private folder",
      created.ok() && Boolean(createdFolder.id),
      `status ${created.status()}: ${JSON.stringify(createdFolder)}`,
    );
    if (!created.ok() || !createdFolder.id) return;
    await creatorPage.goto(`${base}/folders/${createdFolder.id}`);
    await creatorPage.getByRole("heading", { name: "Creator dialog folder" }).waitFor();
    await creatorPage.getByRole("button", { name: "Share", exact: true }).click();
    const shareDialog = creatorPage.getByRole("dialog");
    await shareDialog.waitFor();
    await shareDialog.getByRole("button", { name: /^Public\b/ }).click();
    await creatorPage.getByRole("button", { name: "Publish folder", exact: true }).click();
    await shareDialog.getByLabel("Public slug").waitFor();
    const access = await creatorPage.request.get(`${base}/api/folders/${createdFolder.id}/shares`);
    const accessJson = await access.json();
    check(
      "creator Share dialog publishes a folder and shows its public URL",
      access.ok() && accessJson.access === "public" && accessJson.publication?.source === "direct",
    );
    await creatorPage.keyboard.press("Escape");
    await safeMoveJourney(creatorPage, base, check);

    await context.close();
    clerkFixture.setCurrentUser("user_alice");
    const visitorContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await installHostedClerkRoutes(visitorContext, clerkFixture);
    const page = await visitorContext.newPage();
    page.setDefaultTimeout(20_000);
    await page.goto(`${base}/login`);
    const meStatus = await page.evaluate(async () => (await fetch("/api/me")).status);
    check("public profile visitor remains signed out", meStatus === 401, `status ${meStatus}`);

    await page.goto(`${base}/alice-notes`);
    await page.locator('main a[href="/alice-notes/guides"]').click();
    await page.waitForURL("**/alice-notes/guides");
    check("profile opens the folder in the same tab", page.url().includes("/alice-notes/guides"));
    await page.getByRole("link", { name: "Week 1" }).click();
    await page.waitForURL("**/alice-notes/week-1");
    check(
      "nested folder keeps a visible breadcrumb",
      (await page.getByRole("navigation", { name: "Folder" }).innerText()).includes("Guides"),
    );
    await page
      .getByRole("navigation", { name: "Folder" })
      .getByRole("link", { name: "Guides", exact: true })
      .click();
    await page.waitForURL("**/alice-notes/guides");
    await page.goBack();
    await page.waitForURL("**/alice-notes/week-1");
    check("Back restores the exact nested folder", page.url().includes("/alice-notes/week-1"));

    await page.getByRole("button", { name: "List view" }).click();
    check("folder list view stays on the nested folder", page.url().includes("view=list"));
    await page.goto(`${base}/alice-notes/week-1`);
    await page.getByRole("heading", { name: "Week 1" }).waitFor();
    check("direct reload keeps the nested folder", page.url().includes("/alice-notes/week-1"));
    await page.screenshot({ path: `${shotsDir}/folder.png`, fullPage: true });

    const mobile = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await installHostedClerkRoutes(mobile, clerkFixture);
    const mobilePage = await mobile.newPage();
    await mobilePage.goto(`${base}/alice-notes/guides`);
    await mobilePage.getByRole("heading", { name: "Guides" }).waitFor();
    check(
      "mobile folder view lists the nested folder",
      (await mobilePage.locator("body").innerText()).includes("Week 1"),
    );
    await mobile.close();

    const noJs = await browser.newContext({
      javaScriptEnabled: false,
      viewport: { width: 1280, height: 900 },
    });
    await installHostedClerkRoutes(noJs, clerkFixture);
    const noJsPage = await noJs.newPage();
    await noJsPage.goto(`${base}/alice-notes/guides`);
    const html = await noJsPage.content();
    check("JavaScript-disabled folder HTML includes nested folder", html.includes("Week 1"));
    check("JavaScript-disabled folder HTML includes canonical", html.includes('rel="canonical"'));
    await noJs.close();
    await visitorContext.close();
  } catch (error) {
    check("browser journey completed", false, redactor.error(error));
  }
}

await main();
