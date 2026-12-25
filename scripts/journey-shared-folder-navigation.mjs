#!/usr/bin/env node
// biome-ignore-all lint/suspicious/noConsole: CLI journey reports to stdout
// Browser regression journey for issue #16 (Shared folder navigation).
//
// Covers desktop and mobile nested folder navigation, Grid/List restoration,
// header Back, browser Back, direct entry, reload, legacy links and the
// authorized-subtree boundary for breadcrumbs and return destinations.
//
// Run against an isolated local stack, for example:
//   WORKER_ORIGIN=http://127.0.0.1:8816 pnpm exec wrangler dev --port 8816 ...
//   WORKER_ORIGIN=http://127.0.0.1:8816 pnpm exec vite --port 5116 --strictPort
//   JOURNEY_BASE_URL=http://localhost:5116 JOURNEY_SHOTS=<dir outside repo> \
//     node scripts/journey-shared-folder-navigation.mjs
//
// The script creates isolated fixtures through the local admin API, visits
// them anonymously and trashes its fixtures afterwards.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium } from "playwright";

const GLOBAL_TIMEOUT_MS = 240_000;
const killer = setTimeout(() => {
  console.log("GLOBAL TIMEOUT (240s)");
  process.exit(2);
}, GLOBAL_TIMEOUT_MS);

const BASE = (process.env.JOURNEY_BASE_URL || "http://localhost:5116").replace(/\/$/, "");
const SHOTS = process.env.JOURNEY_SHOTS || path.join(tmpdir(), "notable-shared-folder-journey");
mkdirSync(SHOTS, { recursive: true });

function devVars() {
  const file = path.resolve(".dev.vars");
  if (!existsSync(file)) return {};
  return Object.fromEntries(
    readFileSync(file, "utf8")
      .split(/\r?\n/)
      .filter((l) => l.includes("=") && !l.trim().startsWith("#"))
      .map((l) => {
        const i = l.indexOf("=");
        return [
          l.slice(0, i).trim(),
          l
            .slice(i + 1)
            .trim()
            .replace(/^["']|["']$/g, ""),
        ];
      }),
  );
}
const vars = devVars();
const EMAIL = process.env.JOURNEY_EMAIL || vars.SUPER_ADMIN_EMAIL;
const PASSWORD = process.env.JOURNEY_PASSWORD || vars.SUPER_ADMIN_PASSWORD;
if (!EMAIL || !PASSWORD) {
  console.error("Set JOURNEY_EMAIL and JOURNEY_PASSWORD.");
  process.exit(2);
}

let checks = 0;
let failedChecks = 0;
const check = (name, pass, detail = "") => {
  checks += 1;
  if (!pass) failedChecks += 1;
  console.log(`${pass ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

// Never print share tokens or multi-line browser errors in logs.
const safeError = (e) =>
  String(e?.message ?? e)
    .split("\n")[0]
    .slice(0, 240);

const browser = await chromium.launch({
  headless: !process.env.JOURNEY_HEADED,
  args: ["--disable-dev-shm-usage"],
});

const api = (page, route, { method = "GET", body, headers } = {}) =>
  page.evaluate(
    async ([route, method, body, headers]) => {
      const init = { method, headers: { ...(headers ?? {}) } };
      if (body !== undefined) {
        init.headers["content-type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      const resp = await fetch(route, init);
      let json = null;
      try {
        json = await resp.json();
      } catch {
        /* empty body */
      }
      return { status: resp.status, json };
    },
    [route, method, body, headers],
  );

const screenshot = (page, name) =>
  page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });

const openItem = async (page, name, mobile) => {
  const item = page.getByRole("option", { name, exact: true });
  await item.waitFor();
  if (mobile) await item.tap();
  else await item.dblclick();
};

const waitForFolderHeading = (page, name) =>
  page.getByRole("heading", { level: 1, name, exact: true }).waitFor();

const waitForFileHeading = (page, name) =>
  page.getByTestId("editor-file-name").filter({ hasText: name }).waitFor();

const crumbText = async (page) => {
  const nav = page.locator('nav[aria-label="Folder path"]');
  if ((await nav.count()) === 0) return "";
  return (await nav.innerText()).replace(/\s+/g, " ").trim();
};

const assertView = async (page, label, view) => {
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
  check(`${label}: ${name} view selected`, (await radio.getAttribute("aria-checked")) === "true");
};

const assertFolderUrl = (page, label, folderId, view) => {
  const url = new URL(page.url());
  const actualFolder = url.searchParams.get("folder");
  check(
    `${label}: folder query`,
    actualFolder === folderId,
    `expected ${folderId ?? "(root)"}, got ${actualFolder ?? "(root)"}`,
  );
  if (view) {
    check(
      `${label}: view query`,
      url.searchParams.get("view") === view,
      `expected ${view}, got ${url.searchParams.get("view") ?? "(none)"}`,
    );
  }
};

let cleanup = null;

const fixture = async (owner) => {
  const stamp = Date.now();
  const folder = async (name, parentId) => {
    const body = parentId ? { name, parentId } : { name };
    const res = await api(owner, "/api/folders", { method: "POST", body });
    if (res.status !== 200) throw new Error(`create folder failed: ${res.status}`);
    return res.json;
  };
  const file = async (name, kind, folderId) => {
    const res = await api(owner, "/api/files", {
      method: "POST",
      body: { name, kind, folderId },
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
  const deepPut = await api(owner, `/api/files/${deepNote.id}`, {
    method: "PUT",
    headers: { "if-match": "1" },
    body: {
      kind: "notes",
      format: "markdown-v1",
      source: "# Deep Note\n\nThis note lives two levels inside the shared subtree.",
    },
  });
  if (deepPut.status !== 200) throw new Error(`seed note failed: ${deepPut.status}`);
  const siblingNote = await file("Sibling Note", "notes", siblingFolder.id);
  const privateNote = await file("Private Secret Note", "notes", privateVault.id);
  const standaloneNote = await file("Standalone Note", "notes", privateVault.id);

  const folderShare = await api(owner, `/api/folders/${sharedRoot.id}/shares`, {
    method: "POST",
    body: { permission: "read", allowDownload: true, label: "Journey folder" },
  });
  if (folderShare.status !== 200)
    throw new Error(`create folder share failed: ${folderShare.status}`);
  const fileShare = await api(owner, `/api/files/${standaloneNote.id}/shares`, {
    method: "POST",
    body: { permission: "read", allowDownload: true, label: "Journey file" },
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
  };
};

const runDevice = async (deviceName, contextOptions) => {
  const context = await browser.newContext(contextOptions);
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  page.setDefaultNavigationTimeout(20_000);
  const mobile = deviceName === "mobile";
  const fx = cleanup;
  const label = (s) => `${deviceName}: ${s}`;
  const errors = [];
  page.on("pageerror", (e) => errors.push(safeError(e)));
  page.on("console", (m) => {
    if (m.type() === "error" && !/401|404|Failed to load resource/.test(m.text())) {
      errors.push(m.text().slice(0, 240));
    }
  });

  try {
    // ── Nested navigation + breadcrumbs ───────────────────────────────
    await page.goto(`${BASE}/share/${fx.folderToken}`);
    await waitForFolderHeading(page, fx.sharedRoot.name);
    const rootText = await page.locator("body").innerText();
    check(label("root hides private parent"), !rootText.includes(fx.privateParent.name));
    check(label("root hides unrelated private folder"), !rootText.includes(fx.privateVault.name));
    check(
      label("root has no breadcrumb trail"),
      (await page.locator('nav[aria-label="Folder path"]').count()) === 0,
    );
    await screenshot(page, `${deviceName}-01-shared-root`);

    await openItem(page, "Chapter One", mobile);
    await waitForFolderHeading(page, fx.chapterOne.name);
    assertFolderUrl(page, label("level 1"), fx.chapterOne.id);
    const level1Crumbs = await crumbText(page);
    check(
      label("level 1 breadcrumbs stay inside subtree"),
      level1Crumbs.includes(fx.sharedRoot.name) &&
        level1Crumbs.includes(fx.chapterOne.name) &&
        !level1Crumbs.includes(fx.privateParent.name),
      level1Crumbs,
    );
    await screenshot(page, `${deviceName}-02-chapter-one`);

    await openItem(page, "Section A", mobile);
    await waitForFolderHeading(page, fx.sectionA.name);
    assertFolderUrl(page, label("level 2"), fx.sectionA.id);
    const level2Crumbs = await crumbText(page);
    check(
      label("level 2 breadcrumbs include visible ancestors only"),
      level2Crumbs.includes(fx.sharedRoot.name) &&
        level2Crumbs.includes(fx.chapterOne.name) &&
        level2Crumbs.includes(fx.sectionA.name) &&
        !level2Crumbs.includes(fx.privateParent.name),
      level2Crumbs,
    );
    await screenshot(page, `${deviceName}-03-section-a`);

    // ── Choose List, then open a file and use header Back ─────────────
    await page.getByRole("radio", { name: "List", exact: true }).click();
    await assertView(page, label("list toggle"), "list");
    assertFolderUrl(page, label("list toggle"), fx.sectionA.id, "list");
    await screenshot(page, `${deviceName}-04-section-a-list`);

    await openItem(page, "Deep Note", mobile);
    await waitForFileHeading(page, "Deep Note");
    const backButton = page.getByRole("button", { name: "Back to shared folder" });
    const backVisible = await backButton
      .waitFor({ timeout: 5000 })
      .then(() => true)
      .catch(() => false);
    check(label("folder file shows header Back"), backVisible);
    await screenshot(page, `${deviceName}-05-deep-file`);

    await backButton.click();
    await waitForFolderHeading(page, fx.sectionA.name);
    assertFolderUrl(page, label("header Back"), fx.sectionA.id, "list");
    await assertView(page, label("header Back"), "list");
    await screenshot(page, `${deviceName}-06-header-back`);

    // ── Browser Back restores the same folder and view ────────────────
    await openItem(page, "Deep Note", mobile);
    await waitForFileHeading(page, "Deep Note");
    await page.goBack();
    await waitForFolderHeading(page, fx.sectionA.name);
    assertFolderUrl(page, label("browser Back"), fx.sectionA.id, "list");
    await assertView(page, label("browser Back"), "list");
    await screenshot(page, `${deviceName}-07-browser-back`);

    // ── Breadcrumb returns to the shared root, keeping the view ───────
    await page
      .locator('nav[aria-label="Folder path"]')
      .getByRole("button", { name: fx.sharedRoot.name, exact: true })
      .click();
    await waitForFolderHeading(page, fx.sharedRoot.name);
    assertFolderUrl(page, label("breadcrumb root"), null, "list");
    await assertView(page, label("breadcrumb root"), "list");

    // ── Direct entry and reload ───────────────────────────────────────
    await page.goto(`${BASE}/share/${fx.folderToken}?folder=${fx.sectionA.id}&view=list`);
    await waitForFolderHeading(page, fx.sectionA.name);
    assertFolderUrl(page, label("direct entry"), fx.sectionA.id, "list");
    await assertView(page, label("direct entry"), "list");
    await page.reload();
    await waitForFolderHeading(page, fx.sectionA.name);
    assertFolderUrl(page, label("reload folder"), fx.sectionA.id, "list");
    await assertView(page, label("reload folder"), "list");
    await screenshot(page, `${deviceName}-08-direct-entry-reload`);

    // ── Legacy folder link (no view parameter) ───────────────────────
    await page.goto(`${BASE}/share/${fx.folderToken}?folder=${fx.chapterOne.id}`);
    await waitForFolderHeading(page, fx.chapterOne.name);
    assertFolderUrl(page, label("legacy folder link"), fx.chapterOne.id);
    await page.reload();
    await waitForFolderHeading(page, fx.chapterOne.name);
    assertFolderUrl(page, label("legacy folder reload"), fx.chapterOne.id);
    await screenshot(page, `${deviceName}-09-legacy-folder-link`);

    // ── Invalid folder references cannot escape the subtree ──────────
    for (const [name, folderId] of [
      ["unrelated vault", fx.privateVault.id],
      ["private ancestor", fx.privateParent.id],
    ]) {
      await page.goto(`${BASE}/share/${fx.folderToken}?folder=${folderId}`);
      await waitForFolderHeading(page, fx.sharedRoot.name);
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
    await screenshot(page, `${deviceName}-10-invalid-folder`);

    // ── Return destination with an invalid folder reference ───────────
    await page.goto(
      `${BASE}/share/${fx.folderToken}/files/${fx.deepNote.id}?folder=${fx.privateVault.id}&view=list`,
    );
    await waitForFileHeading(page, "Deep Note");
    await page.getByRole("button", { name: "Back to shared folder" }).click();
    await waitForFolderHeading(page, fx.sharedRoot.name);
    assertFolderUrl(page, label("invalid return destination"), null);
    const invalidBackText = await page.locator("body").innerText();
    check(
      label("invalid return destination reveals no private folder"),
      !invalidBackText.includes(fx.privateVault.name) &&
        !invalidBackText.includes(fx.privateParent.name),
    );
    await screenshot(page, `${deviceName}-11-invalid-return`);

    // ── Direct file entry, reload and legacy /scenes link ────────────
    await page.goto(`${BASE}/share/${fx.folderToken}/files/${fx.deepNote.id}`);
    await waitForFileHeading(page, "Deep Note");
    await page.reload();
    await waitForFileHeading(page, "Deep Note");
    await page.getByRole("button", { name: "Back to shared folder" }).click();
    await waitForFolderHeading(page, fx.sectionA.name);
    assertFolderUrl(page, label("direct file Back"), fx.sectionA.id);
    await screenshot(page, `${deviceName}-12-direct-file-back`);

    await page.goto(`${BASE}/share/${fx.folderToken}/scenes/${fx.deepNote.id}`);
    await waitForFileHeading(page, "Deep Note");
    check(
      label("legacy /scenes link redirects"),
      new URL(page.url()).pathname === `/share/${fx.folderToken}/files/${fx.deepNote.id}`,
    );
    await page.getByRole("button", { name: "Back to shared folder" }).click();
    await waitForFolderHeading(page, fx.sectionA.name);
    assertFolderUrl(page, label("legacy file Back"), fx.sectionA.id);
    await screenshot(page, `${deviceName}-13-legacy-file-back`);

    // ── Standalone file share hides the folder Back action ────────────
    await page.goto(`${BASE}/share/${fx.fileToken}`);
    await waitForFileHeading(page, "Standalone Note");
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
    await screenshot(page, `${deviceName}-14-standalone-file`);

    check(label("no page errors"), errors.length === 0, errors.slice(0, 3).join(" | "));
  } catch (e) {
    check(label("journey step"), false, safeError(e));
    await screenshot(page, `${deviceName}-failure`).catch(() => undefined);
  } finally {
    await context.close();
  }
};

const ownerContext = await browser.newContext({ viewport: { width: 1600, height: 900 } });
const owner = await ownerContext.newPage();
owner.setDefaultTimeout(12_000);
owner.setDefaultNavigationTimeout(20_000);
let fixtureIds = null;

try {
  // ── Owner fixture setup ─────────────────────────────────────────────
  await owner.goto(`${BASE}/login`);
  await owner.locator("input[type=email]").waitFor();
  await owner.fill("input[type=email]", EMAIL);
  await owner.fill("input[type=password]", PASSWORD);
  await owner.locator("#password").press("Enter");
  await owner.waitForURL((u) => !u.pathname.startsWith("/login"));
  cleanup = await fixture(owner);
  fixtureIds = cleanup;

  // ── Anonymous desktop and mobile visitor journeys ───────────────────
  await runDevice("desktop", { viewport: { width: 1600, height: 900 } });
  await runDevice("mobile", {
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 1,
  });
} catch (e) {
  check("setup", false, safeError(e));
} finally {
  // ── Cleanup (best effort, disposable local data) ──────────────────
  try {
    if (fixtureIds) {
      for (const token of [fixtureIds.folderToken, fixtureIds.fileToken]) {
        await api(owner, `/api/shares/${token}`, { method: "DELETE" });
      }
      const refs = [
        { type: "folder", id: fixtureIds.privateParent.id },
        { type: "folder", id: fixtureIds.privateVault.id },
      ];
      await api(owner, "/api/items/trash", { method: "POST", body: { items: refs } });
      await api(owner, "/api/items/purge", { method: "POST", body: { items: refs } });
    }
  } catch (e) {
    console.log(`cleanup failed: ${safeError(e)}`);
  }
  await ownerContext.close().catch(() => undefined);
}

await browser.close();
clearTimeout(killer);
console.log(`\n${checks - failedChecks}/${checks} passed`);
process.exit(failedChecks ? 1 : 0);
