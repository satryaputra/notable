// Playwright journeys for issue #22: hosted Settings usage counters,
// dashboard storage warnings, Trash retention, purge reclaim, and account switch.

import { mkdirSync } from "node:fs";
import path from "node:path";
import { installHostedClerkRoutes } from "./hosted-clerk-fixture.mjs";

const BYTE_UNITS = ["B", "KB", "MB", "GB"];

export function fmtBytes(bytes) {
  const value = Math.max(0, bytes);
  if (value < 1024) return `${Math.round(value)} B`;
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < BYTE_UNITS.length - 1) {
    size /= 1024;
    unit += 1;
  }
  const rounded = size >= 10 || Number.isInteger(size) ? Math.round(size) : Number(size.toFixed(1));
  return `${rounded} ${BYTE_UNITS[unit]}`;
}

function storageLabel(usage) {
  if (!usage?.limits) return fmtBytes(usage.storageBytes);
  return `${fmtBytes(usage.storageBytes)} of ${fmtBytes(usage.limits.maxStorageBytes)}`;
}

function meter(used, max, noun) {
  return max === undefined ? `${used} ${noun}` : `${used} of ${max} ${noun}`;
}

async function launchBrowser(lifecycle) {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({
    headless: true,
    args: ["--disable-dev-shm-usage"],
  });
  lifecycle.register(() => browser.close().catch(() => undefined));
  return browser;
}

function attachErrors(page, pageErrors, redactor) {
  page.setDefaultTimeout(25_000);
  page.on("pageerror", (error) => pageErrors.push(redactor.error(error)));
}

async function failShot(page, shotsDir, name) {
  await page
    .screenshot({ path: path.join(shotsDir, `${name}.png`), fullPage: true })
    .catch(() => undefined);
}

async function hostedSignIn(page, fixture, base, clerkUserId) {
  fixture.setCurrentUser(clerkUserId);
  fixture.setNextSignIn("success");
  await page.goto(`${base}/login`);
  await page.getByRole("button", { name: "Continue with GitHub" }).waitFor();
  await page.getByRole("button", { name: "Continue with GitHub" }).click();
  await page.waitForURL((url) => url.pathname === "/dashboard");
}

async function signOut(page, username, mobile) {
  if (mobile) {
    const trigger = page.getByRole("button", { name: /Account menu for / });
    if (!(await trigger.isVisible().catch(() => false))) {
      await page.getByRole("button", { name: /^(Open navigation|Open sidebar)$/ }).click();
      await trigger.waitFor();
    }
  }
  await page.getByRole("button", { name: `Account menu for ${username}` }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await page.waitForURL((url) => url.pathname === "/login");
}

async function readMe(page) {
  return page.evaluate(async () => {
    const resp = await fetch("/api/me", { credentials: "include" });
    if (!resp.ok) throw new Error(`/api/me ${resp.status}`);
    return resp.json();
  });
}

async function openDashboard(page, base) {
  await page.goto(`${base}/dashboard`);
  await page.getByRole("heading", { level: 1 }).waitFor();
}

async function openSettings(page, base) {
  await page.goto(`${base}/settings`);
  await page.getByRole("heading", { name: "Settings" }).waitFor();
  await page.locator("#usage").waitFor();
}

function warningAlert(page) {
  return page.getByRole("alert").filter({ hasText: /Storage is \d+% full/ });
}

async function assertNoStorageWarning(page, check, label) {
  const count = await warningAlert(page).count();
  check(`${label} dashboard hides the storage warning below 80%`, count === 0, `alerts ${count}`);
}

async function assertStorageWarning(page, check, label, usage) {
  const percent = Math.min(
    100,
    Math.round((usage.storageBytes / usage.limits.maxStorageBytes) * 100),
  );
  const alert = warningAlert(page);
  await alert.waitFor();
  const text = await alert.innerText();
  check(
    `${label} dashboard warns at ${percent}% storage and explains Trash`,
    text.includes(`Storage is ${percent}% full`) &&
      text.includes(fmtBytes(usage.storageBytes)) &&
      text.includes(fmtBytes(usage.limits.maxStorageBytes)) &&
      /Trash uses space until items are purged/i.test(text),
    text.replace(/\s+/g, " ").slice(0, 240),
  );
}

async function assertSettingsMatchMe(page, check, label) {
  const me = await readMe(page);
  const usage = me.usage;
  const card = page.locator("#usage");
  const text = await card.innerText();
  const files = meter(usage.fileCount, usage.limits?.maxFiles, "files");
  const folders = meter(usage.folderCount, usage.limits?.maxFolders, "folders");
  check(
    `${label} Settings usage matches subsequent /api/me`,
    Boolean(usage) &&
      text.includes(storageLabel(usage)) &&
      text.includes(files) &&
      text.includes(folders) &&
      /Trash uses space until/i.test(text),
    `settings=${text.replace(/\s+/g, " ").slice(0, 220)} me=${JSON.stringify({
      storageBytes: usage?.storageBytes,
      fileCount: usage?.fileCount,
      folderCount: usage?.folderCount,
      limits: usage?.limits
        ? {
            maxStorageBytes: usage.limits.maxStorageBytes,
            maxFiles: usage.limits.maxFiles,
            maxFolders: usage.limits.maxFolders,
          }
        : null,
    })}`,
  );
  return me;
}

async function trashOpenFile(page, base, fileId) {
  await page.goto(`${base}/f/${fileId}`);
  await page.getByRole("button", { name: "File actions" }).click();
  await page.getByRole("menuitem", { name: "Move to Trash" }).click();
  await page.waitForURL((url) => !url.pathname.startsWith(`/f/${fileId}`));
}

async function purgeFromTrash(page, base, fileName) {
  await page.goto(`${base}/files/trash`);
  await page.getByRole("heading", { name: "Files" }).waitFor();
  await page.getByRole("list", { name: "Trash" }).getByText(fileName, { exact: true }).waitFor();
  await page.getByRole("button", { name: "Delete forever" }).click();
  await page.getByRole("button", { name: "Delete forever" }).last().click();
  await page.getByText("Trash is empty").waitFor();
}

export async function hostedUsageJourney(base, fx, fixture, opts) {
  const { check, shotsDir, redactor, lifecycle, fillBelow, fillAtOrAbove } = opts;
  mkdirSync(shotsDir, { recursive: true });
  const browser = await launchBrowser(lifecycle);
  const pageErrors = [];

  try {
    for (const viewport of [
      { name: "desktop", width: 1280, height: 800, mobile: false },
      { name: "mobile", width: 390, height: 844, mobile: true },
    ]) {
      const label = `[hosted ${viewport.name}]`;
      const context = await browser.newContext({ viewport });
      await installHostedClerkRoutes(context, fixture);
      const page = await context.newPage();
      attachErrors(page, pageErrors, redactor);

      try {
        await fx.resetAliceWorkspace();
        await hostedSignIn(page, fixture, base, fx.alice.clerkUserId);

        await openDashboard(page, base);
        await assertNoStorageWarning(page, check, `${label} empty`);
        await openSettings(page, base);
        const emptyMe = await assertSettingsMatchMe(page, check, `${label} empty`);
        check(
          `${label} empty workspace reports zero files and folders`,
          emptyMe.usage?.fileCount === 0 && emptyMe.usage?.folderCount === 0,
          `files ${emptyMe.usage?.fileCount} folders ${emptyMe.usage?.folderCount}`,
        );

        const counted = await fx.createAliceCountedItems();
        await openDashboard(page, base);
        await assertNoStorageWarning(page, check, `${label} counted`);
        await openSettings(page, base);
        const countedMe = await assertSettingsMatchMe(page, check, `${label} counted`);
        check(
          `${label} Settings shows the created file and folder`,
          countedMe.usage?.fileCount === 1 && countedMe.usage?.folderCount === 1,
          `files ${countedMe.usage?.fileCount} folders ${countedMe.usage?.folderCount}`,
        );

        await fillBelow(counted.fileId);
        await openDashboard(page, base);
        const belowMe = await readMe(page);
        await assertNoStorageWarning(page, check, `${label} below`);
        check(
          `${label} filled workspace stays below 80% before the warning check`,
          belowMe.usage.storageBytes / belowMe.usage.limits.maxStorageBytes < 0.8,
          `ratio ${belowMe.usage.storageBytes}/${belowMe.usage.limits.maxStorageBytes}`,
        );
        await openSettings(page, base);
        await assertSettingsMatchMe(page, check, `${label} below`);

        await fillAtOrAbove(counted.fileId);
        await openDashboard(page, base);
        const fullMe = await readMe(page);
        check(
          `${label} filled workspace is at or above 80% storage`,
          fullMe.usage.storageBytes / fullMe.usage.limits.maxStorageBytes >= 0.8,
          `ratio ${fullMe.usage.storageBytes}/${fullMe.usage.limits.maxStorageBytes}`,
        );
        await assertStorageWarning(page, check, label, fullMe.usage);
        await page.screenshot({
          path: path.join(shotsDir, `hosted-${viewport.name}-warning.png`),
          fullPage: true,
        });
        await openSettings(page, base);
        await assertSettingsMatchMe(page, check, `${label} at-capacity`);

        await trashOpenFile(page, base, counted.fileId);
        await openSettings(page, base);
        const trashedMe = await assertSettingsMatchMe(page, check, `${label} trash`);
        check(
          `${label} Trash still counts the file and its storage`,
          trashedMe.usage.fileCount === fullMe.usage.fileCount &&
            trashedMe.usage.storageBytes === fullMe.usage.storageBytes &&
            trashedMe.usage.folderCount === fullMe.usage.folderCount,
          `files ${trashedMe.usage.fileCount} bytes ${trashedMe.usage.storageBytes}`,
        );
        await openDashboard(page, base);
        await assertStorageWarning(page, check, `${label} trash`, trashedMe.usage);

        await purgeFromTrash(page, base, counted.fileName);
        await openSettings(page, base);
        const purgedMe = await assertSettingsMatchMe(page, check, `${label} purge`);
        check(
          `${label} purge frees file count and storage while the folder remains`,
          purgedMe.usage.fileCount === 0 &&
            purgedMe.usage.storageBytes < trashedMe.usage.storageBytes &&
            purgedMe.usage.folderCount === 1,
          `files ${purgedMe.usage.fileCount} bytes ${purgedMe.usage.storageBytes} folders ${purgedMe.usage.folderCount}`,
        );
        await openDashboard(page, base);
        await assertNoStorageWarning(page, check, `${label} after purge`);

        await page.screenshot({
          path: path.join(shotsDir, `hosted-${viewport.name}-alice-usage.png`),
          fullPage: true,
        });

        await signOut(page, fx.alice.username, viewport.mobile);
        await hostedSignIn(page, fixture, base, fx.bob.clerkUserId);
        await openDashboard(page, base);
        await assertNoStorageWarning(page, check, `${label} bob`);
        await openSettings(page, base);
        const bobMe = await assertSettingsMatchMe(page, check, `${label} bob`);
        check(
          `${label} switched account shows Bob usage, not Alice`,
          bobMe.username === fx.bob.username &&
            bobMe.usage.fileCount === 1 &&
            bobMe.usage.folderCount === 0 &&
            (await page.locator("#profile").getByText(fx.alice.username).count()) === 0,
          `user ${bobMe.username} files ${bobMe.usage.fileCount} folders ${bobMe.usage.folderCount}`,
        );
        await page.screenshot({
          path: path.join(shotsDir, `hosted-${viewport.name}-bob-usage.png`),
          fullPage: true,
        });
      } catch (error) {
        await failShot(page, shotsDir, `hosted-${viewport.name}-failure`);
        throw error;
      }
      await context.close();
    }
  } catch (error) {
    check(
      "[hosted] usage journey completed",
      false,
      redactor.error(error instanceof Error ? (error.stack ?? error.message) : error),
    );
  }

  check("[hosted] no page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
}
