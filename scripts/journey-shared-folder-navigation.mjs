#!/usr/bin/env node
// biome-ignore-all lint/suspicious/noConsole: CLI journey reports to stdout
// Browser regression journey for issue #16 (Shared folder navigation).
//
// Covers desktop and mobile nested folder navigation, Grid and List
// restoration for both header Back and browser Back, direct entry, reload,
// legacy links and the authorized-subtree boundary for breadcrumbs and
// return destinations.
//
// Self-contained local run (no root `.dev.vars`, no shared dev state):
//
//   node scripts/journey-shared-folder-navigation.mjs
//
// The script builds the SPA into a disposable temp assets directory, starts
// its own local Worker (`wrangler dev --local --persist-to <temp>`) with a
// generated env file of synthetic credentials, seeds fixtures over the owner
// API, visits them anonymously, and removes only its own temp state.
//
// Env:
//   JOURNEY_SHOTS   Optional screenshot output directory (preserved).
//                     Defaults to a fresh OS temp child directory.

import { mkdirSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { chromium } from "playwright";
import {
  buildIsolatedAssets,
  createChecks,
  createLifecycle,
  createRedactor,
  createTempWorkspace,
  DEFAULT_CONFIG,
  installSignalHandlers,
  installWatchdog,
  login,
  migrateLocal,
  prepareOutputDir,
  request,
  startLocalWorker,
  syntheticCredentials,
} from "./lib/harness.mjs";

async function createFixture(base, crepes) {
  const { cookie } = await login(base, crepes.email, crepes.password);
  const owner = (pathname, opts = {}) => request(base, pathname, { ...opts, cookie });
  const stamp = Date.now();

  const folder = async (name, parentId) => {
    const res = await owner("/api/folders", {
      method: "POST",
      json: parentId ? { name, parentId } : { name },
    });
    if (res.status !== 200) throw new Error(`create folder failed: ${res.status}`);
    return res.json;
  };
  const file = async (name, kind, folderId) => {
    const res = await owner("/api/files", {
      method: "POST",
      json: { name, kind, folderId },
    });
    if (res.status !== 200) throw new Error(`create file failed: ${res.status}`);
    return res.json;
  };

  const privateParent = await folder(`Private Parent ${stamp}`, null);
  const sharedRoot = await folder(`Shared Root ${stamp}`, privateParent.id);
  const chapterOne = await folder("Chapter One", sharedRoot.id);
  const sectionA = await folder("Section A", chapterOne.id);
  const siblingFolder = await folder("Sibling Folder", sharedRoot.id);
  const privateVault = await folder(`Private Vault ${stamp}`, null);

  const deepNote = await file("Deep Note", "notes", sectionA.id);
  const deepPut = await owner(`/api/files/${deepNote.id}`, {
    method: "PUT",
    headers: { "if-match": "1" },
    json: {
      kind: "notes",
      format: "markdown-v1",
      source: "# Deep Note\n\nThis note lives two levels inside the shared subtree.",
    },
  });
  if (deepPut.status !== 200) throw new Error(`seed note failed: ${deepPut.status}`);
  const siblingNote = await file("Sibling Note", "notes", siblingFolder.id);
  const privateNote = await file("Private Secret Note", "notes", privateVault.id);
  const standaloneNote = await file("Standalone Note", "notes", privateVault.id);

  const folderShare = await owner(`/api/folders/${sharedRoot.id}/shares`, {
    method: "POST",
    json: { allowDownload: true, label: "Journey folder" },
  });
  if (folderShare.status !== 200)
    throw new Error(`create folder share failed: ${folderShare.status}`);
  const fileShare = await owner(`/api/files/${standaloneNote.id}/shares`, {
    method: "POST",
    json: { allowDownload: true, label: "Journey file" },
  });
  if (fileShare.status !== 200) throw new Error(`create file share failed: ${fileShare.status}`);

  return {
    privateParent,
    sharedRoot,
    chapterOne,
    sectionA,
    siblingFolder,
    privateVault,
    deepNote,
    siblingNote,
    privateNote,
    standaloneNote,
    folderToken: folderShare.json.token,
    fileToken: fileShare.json.token,
    cookie,
  };
}

async function cleanupFixture(base, fx, redactor) {
  try {
    for (const token of [fx.folderToken, fx.fileToken]) {
      await request(base, `/api/shares/${token}`, { method: "DELETE", cookie: fx.cookie });
    }
    const refs = [
      { type: "folder", id: fx.privateParent.id },
      { type: "folder", id: fx.privateVault.id },
    ];
    await request(base, "/api/items/trash", {
      method: "POST",
      cookie: fx.cookie,
      json: { items: refs },
    });
    await request(base, "/api/items/purge", {
      method: "POST",
      cookie: fx.cookie,
      json: { items: refs },
    });
  } catch (error) {
    console.log(`cleanup failed: ${redactor.error(error)}`);
  }
}

async function main() {
  const redactor = createRedactor();
  const lifecycle = createLifecycle();
  installSignalHandlers(lifecycle);
  const stopWatchdog = installWatchdog(600_000, lifecycle, { label: "JOURNEY" });
  const { check, summary } = createChecks();

  const workspace = createTempWorkspace("notable-journey-");
  lifecycle.register(() => workspace.cleanup());
  const persistDir = workspace.path("state");
  const assetsDir = workspace.path("assets");
  const envDir = workspace.path("env");
  const shotsDir = prepareOutputDir(process.env.JOURNEY_SHOTS, "notable-shared-folder-journey");
  console.log(`Screenshots: ${shotsDir}`);
  mkdirSync(shotsDir, { recursive: true });

  const creds = syntheticCredentials("journey");
  redactor.add(creds.password);
  redactor.add(creds.sessionSecret);
  let worker = null;
  let browser = null;
  lifecycle.register(async () => {
    await worker?.stop();
  });
  lifecycle.register(async () => {
    await browser?.close();
  });

  try {
    buildIsolatedAssets(assetsDir, { redactor });
    migrateLocal({ config: DEFAULT_CONFIG, persistDir, redactor });
    worker = await startLocalWorker({
      config: DEFAULT_CONFIG,
      persistDir,
      assetsDir,
      envDir,
      envVars: {
        SUPER_ADMIN_EMAIL: creds.email,
        SUPER_ADMIN_PASSWORD: creds.password,
        SESSION_SECRET: creds.sessionSecret,
      },
      redactor,
    });
    const base = worker.base;
    const fx = await createFixture(base, creds);
    redactor.add(fx.folderToken);
    redactor.add(fx.fileToken);

    browser = await chromium.launch({
      headless: true,
      args: ["--disable-dev-shm-usage"],
    });

    const runDevice = async (deviceName, contextOptions) => {
      const context = await browser.newContext(contextOptions);
      const page = await context.newPage();
      page.setDefaultTimeout(12_000);
      page.setDefaultNavigationTimeout(20_000);
      const mobile = deviceName === "mobile";
      const label = (s) => `${deviceName}: ${s}`;
      const errors = [];
      page.on("pageerror", (e) => errors.push(redactor.error(e)));
      page.on("console", (m) => {
        if (m.type() === "error" && !/401|404|Failed to load resource/.test(m.text())) {
          errors.push(redactor.text(m.text()).slice(0, 240));
        }
      });

      const screenshot = (name) =>
        page.screenshot({ path: path.join(shotsDir, `${name}.png`), fullPage: true });
      const openItem = async (name) => {
        const item = page.getByRole("option", { name, exact: true });
        await item.waitFor();
        if (mobile) await item.tap();
        else await item.dblclick();
      };
      const waitForFolderHeading = (name) =>
        page.getByRole("heading", { level: 1, name, exact: true }).waitFor();
      const waitForFileHeading = (name) =>
        page.getByTestId("editor-file-name").filter({ hasText: name }).waitFor();
      const crumbText = async () => {
        const nav = page.locator('nav[aria-label="Folder path"]');
        if ((await nav.count()) === 0) return "";
        return (await nav.innerText()).replace(/\s+/g, " ").trim();
      };
      const assertView = async (checkLabel, view) => {
        const name = view === "list" ? "List" : "Grid";
        const radio = page.getByRole("radio", { name, exact: true });
        await radio.waitFor();
        await page
          .waitForFunction(
            (radioName) =>
              document
                .querySelector(`[role="radio"][aria-label="${radioName}"]`)
                ?.getAttribute("aria-checked") === "true",
            name,
            { timeout: 5000 },
          )
          .catch(() => undefined);
        check(
          `${checkLabel}: ${name} view selected`,
          (await radio.getAttribute("aria-checked")) === "true",
        );
      };
      const assertFolderUrl = (checkLabel, folderId, view) => {
        const url = new URL(page.url());
        const actualFolder = url.searchParams.get("folder");
        check(
          `${checkLabel}: folder query`,
          actualFolder === folderId,
          `expected ${folderId ?? "(root)"}, got ${actualFolder ?? "(root)"}`,
        );
        if (view) {
          check(
            `${checkLabel}: view query`,
            url.searchParams.get("view") === view,
            `expected ${view}, got ${url.searchParams.get("view") ?? "(none)"}`,
          );
        }
      };

      try {
        // ── Nested navigation + breadcrumbs ────────────────────────
        await page.goto(`${base}/share/${fx.folderToken}`);
        await waitForFolderHeading(fx.sharedRoot.name);
        const rootText = await page.locator("body").innerText();
        check(label("root hides private parent"), !rootText.includes(fx.privateParent.name));
        check(
          label("root hides unrelated private folder"),
          !rootText.includes(fx.privateVault.name),
        );
        check(
          label("root has no breadcrumb trail"),
          (await page.locator('nav[aria-label="Folder path"]').count()) === 0,
        );
        await screenshot(`${deviceName}-01-shared-root`);

        await openItem("Chapter One");
        await waitForFolderHeading(fx.chapterOne.name);
        assertFolderUrl(label("level 1"), fx.chapterOne.id);
        const level1Crumbs = await crumbText();
        check(
          label("level 1 breadcrumbs stay inside subtree"),
          level1Crumbs.includes(fx.sharedRoot.name) &&
            level1Crumbs.includes(fx.chapterOne.name) &&
            !level1Crumbs.includes(fx.privateParent.name),
          level1Crumbs,
        );
        await screenshot(`${deviceName}-02-chapter-one`);

        await openItem("Section A");
        await waitForFolderHeading(fx.sectionA.name);
        assertFolderUrl(label("level 2"), fx.sectionA.id);
        const level2Crumbs = await crumbText();
        check(
          label("level 2 breadcrumbs include visible ancestors only"),
          level2Crumbs.includes(fx.sharedRoot.name) &&
            level2Crumbs.includes(fx.chapterOne.name) &&
            level2Crumbs.includes(fx.sectionA.name) &&
            !level2Crumbs.includes(fx.privateParent.name),
          level2Crumbs,
        );
        await screenshot(`${deviceName}-03-section-a`);

        // ── Explicit Grid AND List for header Back and browser Back ─
        for (const view of ["grid", "list"]) {
          const viewName = view === "list" ? "List" : "Grid";
          await page.getByRole("radio", { name: viewName, exact: true }).click();
          await assertView(label(`${view} toggle`), view);
          assertFolderUrl(label(`${view} toggle`), fx.sectionA.id, view);

          // Header Back
          await openItem("Deep Note");
          await waitForFileHeading("Deep Note");
          const backButton = page.getByRole("button", { name: "Back to shared folder" });
          const backVisible = await backButton
            .waitFor({ timeout: 5000 })
            .then(() => true)
            .catch(() => false);
          check(label(`${view} folder file shows header Back`), backVisible);
          await backButton.click();
          await waitForFolderHeading(fx.sectionA.name);
          assertFolderUrl(label(`${view} header Back`), fx.sectionA.id, view);
          await assertView(label(`${view} header Back`), view);

          // Browser Back
          await openItem("Deep Note");
          await waitForFileHeading("Deep Note");
          await page.goBack();
          await waitForFolderHeading(fx.sectionA.name);
          assertFolderUrl(label(`${view} browser Back`), fx.sectionA.id, view);
          await assertView(label(`${view} browser Back`), view);
          await screenshot(`${deviceName}-04-${view}-backs`);
        }

        // ── Delayed folder response: Back waits for validated destination ─
        for (const view of ["grid", "list"]) {
          const folderPath = `/api/share/${fx.folderToken}`;
          let releaseFolder;
          const folderGate = new Promise((resolve) => {
            releaseFolder = resolve;
          });
          let markFolderRequested;
          const folderRequested = new Promise((resolve) => {
            markFolderRequested = resolve;
          });
          let released = false;
          const release = () => {
            if (released) return;
            released = true;
            releaseFolder();
          };
          const matchesFolder = (url) => url.pathname === folderPath;
          const delayFolder = async (route) => {
            if (route.request().method() !== "GET") {
              await route.continue().catch(() => undefined);
              return;
            }
            markFolderRequested();
            await folderGate;
            await route.continue().catch(() => undefined);
          };
          await page.route(matchesFolder, delayFolder);
          try {
            await page.goto(
              `${base}/share/${fx.folderToken}/files/${fx.deepNote.id}?folder=${fx.sectionA.id}&view=${view}`,
            );
            await waitForFileHeading("Deep Note");
            await Promise.race([
              folderRequested,
              new Promise((_, reject) =>
                setTimeout(() => reject(new Error("folder request was not issued")), 10_000),
              ),
            ]);
            await page.waitForTimeout(300);
            const delayedBack = await page
              .getByRole("button", { name: "Back to shared folder" })
              .count();
            const delayedRootLinks = await page
              .locator(`a[href="/share/${fx.folderToken}"]`)
              .count();
            check(
              label(`${view} delayed folder response hides header Back and root link`),
              delayedBack === 0 && delayedRootLinks === 0,
              `back=${delayedBack} rootLinks=${delayedRootLinks}`,
            );
            release();
            const backButton = page.getByRole("button", { name: "Back to shared folder" });
            await backButton.waitFor();
            await backButton.click();
            await waitForFolderHeading(fx.sectionA.name);
            assertFolderUrl(label(`${view} delayed folder response Back`), fx.sectionA.id, view);
            await assertView(label(`${view} delayed folder response Back`), view);
            await screenshot(`${deviceName}-04-${view}-delayed-folder-back`);
          } finally {
            release();
            await page.unroute(matchesFolder, delayFolder).catch(() => undefined);
          }
        }

        // ── Breadcrumb returns to the shared root, keeping the view ─
        await page
          .locator('nav[aria-label="Folder path"]')
          .getByRole("button", { name: fx.sharedRoot.name, exact: true })
          .click();
        await waitForFolderHeading(fx.sharedRoot.name);
        assertFolderUrl(label("breadcrumb root"), null, "list");
        await assertView(label("breadcrumb root"), "list");

        // ── Direct entry and reload ────────────────────────────────
        await page.goto(`${base}/share/${fx.folderToken}?folder=${fx.sectionA.id}&view=list`);
        await waitForFolderHeading(fx.sectionA.name);
        assertFolderUrl(label("direct entry"), fx.sectionA.id, "list");
        await assertView(label("direct entry"), "list");
        await page.reload();
        await waitForFolderHeading(fx.sectionA.name);
        assertFolderUrl(label("reload folder"), fx.sectionA.id, "list");
        await assertView(label("reload folder"), "list");
        await screenshot(`${deviceName}-05-direct-entry-reload`);

        // ── Legacy folder link (no view parameter) ────────────────
        await page.goto(`${base}/share/${fx.folderToken}?folder=${fx.chapterOne.id}`);
        await waitForFolderHeading(fx.chapterOne.name);
        assertFolderUrl(label("legacy folder link"), fx.chapterOne.id);
        await page.reload();
        await waitForFolderHeading(fx.chapterOne.name);
        assertFolderUrl(label("legacy folder reload"), fx.chapterOne.id);
        await screenshot(`${deviceName}-06-legacy-folder-link`);

        // ── Invalid folder references cannot escape the subtree ───
        for (const [name, folderId] of [
          ["unrelated vault", fx.privateVault.id],
          ["private ancestor", fx.privateParent.id],
        ]) {
          await page.goto(`${base}/share/${fx.folderToken}?folder=${folderId}`);
          await waitForFolderHeading(fx.sharedRoot.name);
          const bodyText = await page.locator("body").innerText();
          check(
            label(`invalid ${name} falls back to shared root`),
            !bodyText.includes(fx.privateVault.name) &&
              !bodyText.includes(fx.privateParent.name) &&
              !bodyText.includes("Private Secret Note"),
          );
          check(
            label(`invalid ${name} shows no breadcrumb`),
            (await page.locator('nav[aria-label="Folder path"]').count()) === 0,
          );
        }
        await screenshot(`${deviceName}-07-invalid-folder`);

        // ── Return destination with an invalid folder reference ───
        await page.goto(
          `${base}/share/${fx.folderToken}/files/${fx.deepNote.id}?folder=${fx.privateVault.id}&view=list`,
        );
        await waitForFileHeading("Deep Note");
        await page.getByRole("button", { name: "Back to shared folder" }).click();
        await waitForFolderHeading(fx.sharedRoot.name);
        assertFolderUrl(label("invalid return destination"), null);
        const invalidBackText = await page.locator("body").innerText();
        check(
          label("invalid return destination reveals no private folder"),
          !invalidBackText.includes(fx.privateVault.name) &&
            !invalidBackText.includes(fx.privateParent.name),
        );
        await screenshot(`${deviceName}-08-invalid-return`);

        // ── Direct file entry, reload and legacy /scenes link ─────
        await page.goto(`${base}/share/${fx.folderToken}/files/${fx.deepNote.id}`);
        await waitForFileHeading("Deep Note");
        await page.reload();
        await waitForFileHeading("Deep Note");
        await page.getByRole("button", { name: "Back to shared folder" }).click();
        await waitForFolderHeading(fx.sectionA.name);
        assertFolderUrl(label("direct file Back"), fx.sectionA.id);
        await screenshot(`${deviceName}-09-direct-file-back`);

        await page.goto(`${base}/share/${fx.folderToken}/scenes/${fx.deepNote.id}`);
        await waitForFileHeading("Deep Note");
        check(
          label("legacy /scenes link redirects"),
          new URL(page.url()).pathname === `/share/${fx.folderToken}/files/${fx.deepNote.id}`,
        );
        await page.getByRole("button", { name: "Back to shared folder" }).click();
        await waitForFolderHeading(fx.sectionA.name);
        assertFolderUrl(label("legacy file Back"), fx.sectionA.id);
        await screenshot(`${deviceName}-10-legacy-file-back`);

        // ── Standalone file share hides the folder Back action ────
        await page.goto(`${base}/share/${fx.fileToken}`);
        await waitForFileHeading("Standalone Note");
        check(
          label("standalone file share hides Back"),
          (await page.getByRole("button", { name: "Back to shared folder" }).count()) === 0,
        );
        const standaloneText = await page.locator("body").innerText();
        check(
          label("standalone file share exposes no folder names"),
          !standaloneText.includes(fx.privateVault.name) &&
            !standaloneText.includes(fx.privateParent.name),
        );
        await screenshot(`${deviceName}-11-standalone-file`);

        check(label("no page errors"), errors.length === 0, errors.slice(0, 3).join(" | "));
      } catch (error) {
        check(label("journey step"), false, redactor.error(error));
        await screenshot(`${deviceName}-failure`).catch(() => undefined);
      } finally {
        await context.close().catch(() => undefined);
      }
    };

    await runDevice("desktop", { viewport: { width: 1600, height: 900 } });
    await runDevice("mobile", {
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      deviceScaleFactor: 1,
    });

    await cleanupFixture(base, fx, redactor);
  } catch (error) {
    check("journey script completed without unexpected errors", false, redactor.error(error));
  } finally {
    await browser?.close().catch(() => undefined);
    browser = null;
    await worker?.stop();
    worker = null;
    stopWatchdog();
    await lifecycle.run();
  }

  const total = summary();
  console.log("");
  console.log(`Journey checks: ${total.passed}/${total.total} passed`);
  if (total.failed.length) {
    console.log("Failures:");
    for (const failure of total.failed) {
      console.log(`- ${failure.name} (${redactor.text(failure.detail)})`);
    }
    process.exitCode = 1;
  }
}

await main();
