// Playwright Settings journeys for issue #23 in both deployment modes.

import { mkdirSync } from "node:fs";
import path from "node:path";
import { installHostedClerkRoutes } from "./hosted-clerk-fixture.mjs";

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
  page.setDefaultTimeout(20_000);
  page.on("pageerror", (error) => pageErrors.push(redactor.error(error)));
}

function mobileNavButton(page) {
  return page.getByRole("button", { name: /^(Open navigation|Open sidebar)$/ });
}

async function openMobileNav(page) {
  const trigger = page.getByRole("button", { name: /Account menu for / });
  if (await trigger.isVisible().catch(() => false)) return;
  const overlay = page.locator("[data-slot='drawer-overlay']");
  if (await overlay.isVisible().catch(() => false)) {
    await trigger.waitFor();
    return;
  }
  await mobileNavButton(page).click();
  await trigger.waitFor();
}

async function closeOpenMenus(page) {
  for (let i = 0; i < 3; i++) {
    const menuItem = page.getByRole("menuitem").first();
    if (!(await menuItem.isVisible().catch(() => false))) break;
    await page.keyboard.press("Escape");
  }
}

async function openAccountMenu(page, name, mobile) {
  await closeOpenMenus(page);
  if (mobile) await openMobileNav(page);
  const trigger = page.getByRole("button", { name: `Account menu for ${name}` });
  await trigger.waitFor();
  await trigger.click();
  await page.getByRole("menuitem", { name: "Sign out" }).waitFor();
  return trigger;
}

async function signOutFromMenu(page, name, mobile) {
  await openAccountMenu(page, name, mobile);
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await page.waitForURL((url) => url.pathname === "/login");
}

async function closeMobileNav(page) {
  await closeOpenMenus(page);
  const overlay = page.locator("[data-slot='drawer-overlay']");
  if (!(await overlay.isVisible().catch(() => false))) return;
  await page.keyboard.press("Escape");
  const closed = await overlay
    .waitFor({ state: "hidden", timeout: 3_000 })
    .then(() => true)
    .catch(() => false);
  if (closed) return;
  const viewport = page.viewportSize() ?? { width: 390, height: 844 };
  await page.mouse.click(Math.max(viewport.width - 24, 320), Math.round(viewport.height / 2));
  await overlay.waitFor({ state: "hidden" });
}

async function assertDashboardNav(page, { mobile, homePath }) {
  if (mobile) {
    await page
      .getByRole("navigation", { name: "Primary" })
      .getByRole("link", { name: "Home", exact: true })
      .waitFor();
    await openMobileNav(page);
  }
  const sidebar = page.getByRole("navigation", { name: "Sidebar" });
  await sidebar.getByRole("link", { name: "Home", exact: true }).waitFor();
  await sidebar.getByRole("link", { name: "Settings", exact: true }).waitFor();
  if (mobile) await closeMobileNav(page);
  await page.goto(`${page.url().split("/").slice(0, 3).join("/")}${homePath}`);
}

async function waitForSelfHostedLogin(page) {
  await page.waitForURL((url) => url.pathname === "/login");
  await page.locator("#password").waitFor();
}

async function waitForHostedLogin(page) {
  await page.waitForURL((url) => url.pathname === "/login");
  await page.waitForFunction(async () => {
    if (location.pathname !== "/login") return false;
    const resp = await fetch("/api/me", { credentials: "include" });
    return resp.status === 401;
  });
  await page.getByRole("button", { name: "Continue with GitHub" }).waitFor();
}

async function failShot(page, shotsDir, name) {
  await page
    .screenshot({ path: path.join(shotsDir, `${name}.png`), fullPage: true })
    .catch(() => undefined);
}

export async function selfHostedSettingsJourney(base, fx, opts) {
  const { check, shotsDir, redactor, lifecycle } = opts;
  mkdirSync(shotsDir, { recursive: true });
  const browser = await launchBrowser(lifecycle);
  const pageErrors = [];

  try {
    for (const viewport of [
      { name: "desktop", width: 1280, height: 800, mobile: false },
      { name: "mobile", width: 390, height: 844, mobile: true },
    ]) {
      const context = await browser.newContext({ viewport });
      const page = await context.newPage();
      attachErrors(page, pageErrors, redactor);

      try {
        await page.goto(`${base}/login`);
        await page.locator("#email").fill(fx.admin.email);
        await page.locator("#password").fill(fx.admin.password);
        await page.locator("#password").press("Enter");
        await page.waitForURL((url) => url.pathname === "/");

        await assertDashboardNav(page, { mobile: viewport.mobile, homePath: "/" });
        await page.goto(`${base}/settings`);
        await page.getByRole("heading", { name: "Settings" }).waitFor();
        const menu = await openAccountMenu(page, fx.admin.name, viewport.mobile);
        check(
          `[self-hosted ${viewport.name}] account menu shows local admin identity`,
          (await page.getByText(fx.admin.email).count()) > 0 &&
            (await menu.getAttribute("aria-label")) === `Account menu for ${fx.admin.name}`,
        );
        await closeOpenMenus(page);
        if (viewport.mobile) await closeMobileNav(page);

        check(
          `[self-hosted ${viewport.name}] settings shows local profile and password form`,
          (await page.locator("#profile").getByText(fx.admin.name).count()) > 0 &&
            (await page.locator("#profile").getByText(fx.admin.email).count()) > 0 &&
            (await page.getByRole("form", { name: "Change password" }).count()) === 1,
        );
        check(
          `[self-hosted ${viewport.name}] admin invites and promotion stay available`,
          (await page.getByText("Invites").count()) > 0 &&
            (await page.getByRole("button", { name: /Create & copy link/ }).count()) === 1,
        );
        const memberActions = page.getByRole("button", { name: `Actions for ${fx.member.email}` });
        await memberActions.scrollIntoViewIfNeeded();
        await memberActions.click();
        const makeAdmin = page.getByRole("menuitem", { name: "Make admin" });
        await makeAdmin.waitFor();
        check(
          `[self-hosted ${viewport.name}] admin can promote a member`,
          (await makeAdmin.count()) === 1,
        );
        await closeOpenMenus(page);
        await page.screenshot({
          path: path.join(shotsDir, `self-hosted-${viewport.name}-settings.png`),
          fullPage: true,
        });

        await signOutFromMenu(page, fx.admin.name, viewport.mobile);
        await waitForSelfHostedLogin(page);
        check(
          `[self-hosted ${viewport.name}] sign out returns to local login`,
          page.url().includes("/login") && (await page.locator("#password").count()) === 1,
        );
        await page.goto(`${base}/settings`);
        await waitForSelfHostedLogin(page);
        check(
          `[self-hosted ${viewport.name}] settings stay private after logout`,
          page.url().includes("/login"),
        );

        await page.goto(`${base}/login`);
        await page.locator("#email").fill(fx.member.email);
        await page.locator("#password").fill(fx.member.password);
        await page.locator("#password").press("Enter");
        await page.waitForURL((url) => url.pathname === "/");
        await page.goto(`${base}/settings`);
        await page.getByRole("heading", { name: "Settings" }).waitFor();
        check(
          `[self-hosted ${viewport.name}] switched member identity replaces the previous account`,
          (await page.locator("#profile").getByText(fx.member.name).count()) > 0 &&
            (await page.locator("#profile").getByText(fx.admin.email).count()) === 0 &&
            (await page.locator("#admin").count()) === 0,
        );
        await page.goto(`${base}/files`);
        await page.getByRole("heading", { name: "Files" }).waitFor();
        await page
          .getByText("No files yet")
          .or(page.getByRole("list", { name: "All files" }))
          .waitFor();
        check(
          `[self-hosted ${viewport.name}] switched member cannot see the previous workspace note`,
          (await page.getByText(fx.adminNote).count()) === 0,
        );
      } catch (error) {
        await failShot(page, shotsDir, `self-hosted-${viewport.name}-failure`);
        throw error;
      }
      await context.close();
    }
  } catch (error) {
    check(
      "[self-hosted] settings journey completed",
      false,
      redactor.error(error instanceof Error ? (error.stack ?? error.message) : error),
    );
  }

  check(
    "[self-hosted] no page errors",
    pageErrors.length === 0,
    pageErrors.slice(0, 3).join(" | "),
  );
}

export async function hostedSettingsJourney(base, fx, fixture, opts) {
  const { check, shotsDir, redactor, lifecycle } = opts;
  mkdirSync(shotsDir, { recursive: true });
  const browser = await launchBrowser(lifecycle);
  const pageErrors = [];

  async function hostedSignIn(page, clerkUserId) {
    fixture.setCurrentUser(clerkUserId);
    await page.goto(`${base}/login`);
    await page.getByRole("button", { name: "Continue with GitHub" }).click();
    await page.waitForURL((url) => url.pathname === "/dashboard");
  }

  try {
    for (const viewport of [
      { name: "desktop", width: 1280, height: 800, mobile: false },
      { name: "mobile", width: 390, height: 844, mobile: true },
    ]) {
      const context = await browser.newContext({ viewport });
      await installHostedClerkRoutes(context, fixture);
      const page = await context.newPage();
      attachErrors(page, pageErrors, redactor);

      try {
        await hostedSignIn(page, fx.alice.clerkUserId);
        await assertDashboardNav(page, { mobile: viewport.mobile, homePath: "/dashboard" });
        await page.goto(`${base}/settings`);
        await page.getByRole("heading", { name: "Settings" }).waitFor();

        const menu = await openAccountMenu(page, fx.alice.username, viewport.mobile);
        check(
          `[hosted ${viewport.name}] account menu shows GitHub avatar and Notable username`,
          (await menu.locator('img[alt="GitHub avatar"]').count()) === 1 &&
            (await page.getByText(fx.alice.username).count()) > 0,
        );
        await closeOpenMenus(page);
        if (viewport.mobile) await closeMobileNav(page);

        const avatar = page.locator('#profile img[alt="GitHub avatar"]');
        await avatar.waitFor();
        check(
          `[hosted ${viewport.name}] settings shows GitHub avatar and permanent username`,
          (await avatar.count()) === 1 &&
            (await avatar.getAttribute("src")) === fx.alice.avatarUrl &&
            (await page.locator("#profile").getByText(fx.alice.username).count()) > 0 &&
            (await page.getByText("Username is permanent and cannot be changed.").count()) === 1,
        );
        check(
          `[hosted ${viewport.name}] settings hides password and username change`,
          (await page.locator('input[type="password"]').count()) === 0 &&
            (await page.locator('input[name="username"]').count()) === 0 &&
            (await page.getByText("Change password").count()) === 0 &&
            (await page.locator("#admin").count()) === 0,
        );
        await page.screenshot({
          path: path.join(shotsDir, `hosted-${viewport.name}-alice-settings.png`),
          fullPage: true,
        });

        await signOutFromMenu(page, fx.alice.username, viewport.mobile);
        await waitForHostedLogin(page);
        const hostedLoginButtons = await page
          .getByRole("button", { name: "Continue with GitHub" })
          .count();
        check(
          `[hosted ${viewport.name}] sign out returns to GitHub login`,
          page.url().includes("/login") && hostedLoginButtons === 1,
          `url=${page.url()} buttons=${hostedLoginButtons}`,
        );
        await page.goto(`${base}/settings`);
        await waitForHostedLogin(page);
        check(
          `[hosted ${viewport.name}] settings stay private after logout`,
          !(await page.content()).includes(fx.alice.username),
        );

        await hostedSignIn(page, fx.bob.clerkUserId);
        await page.goto(`${base}/settings`);
        await page.getByRole("heading", { name: "Settings" }).waitFor();
        check(
          `[hosted ${viewport.name}] switched account shows the new member identity`,
          (await page.locator("#profile").getByText(fx.bob.username).count()) > 0 &&
            (await page.locator("#profile").getByText(fx.alice.username).count()) === 0 &&
            (await page.locator('#profile img[alt="GitHub avatar"]').getAttribute("src")) ===
              fx.bob.avatarUrl,
        );
        await page.goto(`${base}/files`);
        await page.getByRole("heading", { name: "Files" }).waitFor();
        await page.getByText(fx.bobNote).waitFor();
        check(
          `[hosted ${viewport.name}] switched account cannot see the previous workspace note`,
          (await page.getByText(fx.aliceNote).count()) === 0 &&
            (await page.getByText(fx.bobNote).count()) > 0,
        );
      } catch (error) {
        await failShot(page, shotsDir, `hosted-${viewport.name}-failure`);
        throw error;
      }
      await context.close();
    }

    const ownerContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await installHostedClerkRoutes(ownerContext, fixture);
    const ownerPage = await ownerContext.newPage();
    attachErrors(ownerPage, pageErrors, redactor);
    try {
      await hostedSignIn(ownerPage, fx.owner.clerkUserId);
      await ownerPage.goto(`${base}/settings`);
      await ownerPage.getByRole("heading", { name: "Settings" }).waitFor();
      await ownerPage.locator("#admin").waitFor();
      check(
        "[hosted owner] invitations and admin promotion stay hidden",
        (await ownerPage.getByText("Invites").count()) === 0 &&
          (await ownerPage.getByRole("button", { name: /Create & copy link/ }).count()) === 0,
      );
      const aliceActions = ownerPage.getByRole("button", {
        name: `Actions for ${fx.alice.username}`,
      });
      await aliceActions.click();
      const suspend = ownerPage.getByRole("menuitem", { name: "Suspend" });
      await suspend.waitFor();
      check(
        "[hosted owner] role changes and deletion are not offered",
        (await ownerPage.getByRole("menuitem", { name: "Make admin" }).count()) === 0 &&
          (await ownerPage.getByRole("menuitem", { name: "Remove admin" }).count()) === 0 &&
          (await ownerPage.getByRole("menuitem", { name: "Delete…" }).count()) === 0,
      );
      await suspend.click();
      await ownerPage.getByText("Suspended", { exact: true }).waitFor();
      await aliceActions.click();
      const restore = ownerPage.getByRole("menuitem", { name: "Restore access" });
      await restore.waitFor();
      await restore.click();
      await ownerPage.getByText("Suspended", { exact: true }).waitFor({ state: "detached" });
      await aliceActions.click();
      const suspendRestored = ownerPage.getByRole("menuitem", { name: "Suspend" });
      await suspendRestored.waitFor();
      check(
        "[hosted owner] can suspend and restore a member",
        (await ownerPage.getByRole("menuitem", { name: "Restore access" }).count()) === 0,
      );
      await closeOpenMenus(ownerPage);
      await ownerPage.screenshot({
        path: path.join(shotsDir, "hosted-owner-settings.png"),
        fullPage: true,
      });
    } catch (error) {
      await failShot(ownerPage, shotsDir, "hosted-owner-failure");
      throw error;
    }
    await ownerContext.close();
  } catch (error) {
    check(
      "[hosted] settings journey completed",
      false,
      redactor.error(error instanceof Error ? (error.stack ?? error.message) : error),
    );
  }

  check("[hosted] no page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
}
