// Playwright journeys for issues #20 and #21: hosted onboarding, public
// browsing, interrupted sign-in, member create/import and role-specific menus.

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { installHostedClerkRoutes } from "./hosted-clerk-fixture.mjs";

const MARKDOWN = "# Member note\n\nImported from the hosted member journey.\n";
const EXCALIDRAW = JSON.stringify({
  type: "excalidraw",
  version: 2,
  source: "https://excalidraw.com",
  elements: [],
  appState: {},
  files: {},
});
const DRAWIO = '<mxfile host="Notable"><diagram id="d1" name="Page-1"></diagram></mxfile>';
const DRAWIO_COMPRESSED =
  '<?xml version="1.0"?><mxfile host="app.diagrams.net" version="21.0.0"><diagram id="c1" name="Page-1">ZZFBb4QgEIX/ymT+gLhpGxPFyx52Lz156JnIVEhACOCq/fUNYtpueuJ7vDDzXujsdgvCq3cnyYDcODaMIcid41uGKWjJ8YRBfxHHOqtFS4oca4TknEnaFzG6eaYxHSxCcGu5/nRGHuDFRD8wjML8qg8tk+LYvLKi76QnlSfVOYcV2WQIUQnp1ox9F5xLfWe3KxkDJWf1pI/Rgeb037ogPIRZiOPVWR8oRpIgtZiCsAgx7TlacMssSfK6XZVONHgxEl+D8K1K1vC6RXhQSLQ9raoxb7qRs5TCDtm8MIT9PNdS9PLCENRZsmEIInKczkc</diagram></mxfile>';
const DRAWIO_INCOMPLETE = '<mxfile host="Notable"><diagram id="d1" name="Page-1"></diagram>';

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

async function hostedSignIn(page, fixture, base, clerkUserId, expectedPath) {
  fixture.setCurrentUser(clerkUserId);
  fixture.setNextSignIn("success");
  await page.goto(`${base}/login`);
  await page.getByRole("button", { name: "Continue with GitHub" }).waitFor();
  await page.getByRole("button", { name: "Continue with GitHub" }).click();
  await page.waitForURL((url) => url.pathname === expectedPath);
}

async function openCreateSurface(page) {
  await page.getByRole("region", { name: "Create new" }).waitFor();
}

async function createKind(page, label, expectedName) {
  await page
    .getByRole("region", { name: "Create new" })
    .getByRole("button", { name: label })
    .click();
  await page.waitForURL((url) => url.pathname.startsWith("/f/"));
  await page.getByTestId("editor-file-name").waitFor();
  const shown = await page.getByTestId("editor-file-name").innerText();
  return shown.trim() === expectedName;
}

async function importFiles(page, files) {
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("button", { name: "Import files" }).click(),
  ]);
  await chooser.setFiles(files);
}

async function waitForUploadText(page, text) {
  await page.getByRole("region", { name: "Uploads" }).getByText(text).waitFor();
}

function writeImportFixtures(dir) {
  mkdirSync(dir, { recursive: true });
  const files = {
    markdown: path.join(dir, "member-note.md"),
    excalidraw: path.join(dir, "member-board.excalidraw"),
    drawio: path.join(dir, "member-diagram.drawio"),
    compressedDrawio: path.join(dir, "compressed-diagram.drawio"),
    html: path.join(dir, "site.html"),
    pdf: path.join(dir, "notes.pdf"),
    fakeDrawio: path.join(dir, "fake.drawio"),
    incompleteDrawio: path.join(dir, "incomplete.drawio"),
  };
  writeFileSync(files.markdown, MARKDOWN);
  writeFileSync(files.excalidraw, EXCALIDRAW);
  writeFileSync(files.drawio, DRAWIO);
  writeFileSync(files.compressedDrawio, DRAWIO_COMPRESSED);
  writeFileSync(files.html, "<!doctype html><html><body>site</body></html>");
  writeFileSync(files.pdf, "%PDF-1.4 hosted member rejection");
  writeFileSync(files.fakeDrawio, "<rss><channel/></rss>");
  writeFileSync(files.incompleteDrawio, DRAWIO_INCOMPLETE);
  return files;
}

export async function hostedOnboardingAndImportJourney(base, fx, fixture, opts) {
  const { check, shotsDir, redactor, lifecycle, importDir } = opts;
  mkdirSync(shotsDir, { recursive: true });
  const files = writeImportFixtures(importDir);
  const browser = await launchBrowser(lifecycle);
  const pageErrors = [];

  const guestContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await installHostedClerkRoutes(guestContext, fixture);
  const guest = await guestContext.newPage();
  attachErrors(guest, pageErrors, redactor);

  try {
    await guest.goto(`${base}/`);
    await guest.getByRole("link", { name: "Sign in" }).waitFor();
    await guest.getByText("satryaputra's public files").waitFor();
    check(
      "[hosted guest] public home is browsable before sign-in",
      (await guest.getByRole("link", { name: "Sign in" }).count()) === 1 &&
        (await guest.getByText("Choose your username").count()) === 0,
    );
    await guest.screenshot({
      path: path.join(shotsDir, "hosted-guest-home.png"),
      fullPage: true,
    });

    await guest.getByRole("link", { name: "Sign in" }).click();
    await guest.waitForURL((url) => url.pathname === "/login");
    fixture.setCurrentUser(fx.newMember.clerkUserId);
    fixture.setNextSignIn("cancel");
    await guest.getByRole("button", { name: "Continue with GitHub" }).click();
    await guest.waitForURL((url) => url.searchParams.get("canceled") === "1");
    await guest.getByText("GitHub sign-in was canceled. You can try again.").waitFor();
    check(
      "[hosted guest] canceled GitHub sign-in leaves login usable",
      (await guest.getByRole("button", { name: "Continue with GitHub" }).count()) === 1,
    );
    await guest.goto(`${base}/`);
    await guest.getByText("satryaputra's public files").waitFor();
    check(
      "[hosted guest] canceled sign-in leaves the public page usable",
      guest.url().includes(base) &&
        (await guest.getByRole("link", { name: "Sign in" }).count()) === 1,
    );
  } catch (error) {
    await failShot(guest, shotsDir, "hosted-guest-failure");
    check(
      "[hosted guest] public browsing and canceled sign-in completed",
      false,
      redactor.error(error instanceof Error ? (error.stack ?? error.message) : error),
    );
  }
  await guestContext.close();

  const memberContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await installHostedClerkRoutes(memberContext, fixture);
  const page = await memberContext.newPage();
  attachErrors(page, pageErrors, redactor);

  try {
    await hostedSignIn(page, fixture, base, fx.newMember.clerkUserId, "/onboarding");
    await page.getByRole("heading", { name: "Choose your username" }).waitFor();
    const suggestion = page.locator('input[name="username"]');
    await suggestion.waitFor();
    check(
      "[hosted new member] onboarding shows avatar, suggestion, preview and permanence",
      (await page.locator('img[alt="GitHub avatar"]').count()) === 1 &&
        (await suggestion.inputValue()) === fx.newMember.suggestedUsername &&
        (await page.getByText(`${fx.previewHost}/${fx.newMember.suggestedUsername}`).count()) > 0 &&
        (await page
          .getByText("Usernames are permanent. You cannot change this address later.")
          .count()) === 1 &&
        (await page.getByRole("button", { name: "Continue to dashboard" }).count()) === 1,
    );
    await page.getByText("This username is available.").waitFor();
    await page.screenshot({
      path: path.join(shotsDir, "hosted-onboarding.png"),
      fullPage: true,
    });

    // Reproduce an OAuth return to / with a slow membership lookup. Check
    // both the document before React boots and the frames before onboarding.
    await page.addInitScript(() => {
      if (location.pathname !== "/") return;
      window.sawLanding = false;
      const observer = new MutationObserver(() => {
        if (
          document.body?.textContent?.includes("Try free") ||
          document.body?.textContent?.includes("satryaputra's public files")
        ) {
          window.sawLanding = true;
        }
      });
      observer.observe(document, { childList: true, subtree: true });
    });
    await page.route("**/api/me", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      await route.continue();
    });
    const home = await page.goto(`${base}/`);
    await page.getByRole("heading", { name: "Choose your username" }).waitFor();
    check(
      "[hosted incomplete member] no landing page before username setup",
      !(await home.text()).includes("Try free") &&
        (await page.evaluate(() => window.sawLanding)) === false &&
        new URL(page.url()).pathname === "/onboarding",
    );
    await page.unroute("**/api/me");
    await page.goto(`${base}/satryaputra`);
    await page.getByText("satryaputra's public files").waitFor();
    const dashboardLink = page.getByRole("link", { name: "Dashboard" });
    const dashboardVisible = await dashboardLink
      .waitFor({ timeout: 10_000 })
      .then(() => true)
      .catch(() => false);
    if (!dashboardVisible) await failShot(page, shotsDir, "hosted-incomplete-public-home");
    check(
      "[hosted incomplete member] named public profile stays browsable during onboarding",
      dashboardVisible &&
        (await dashboardLink.count()) === 1 &&
        (await page.getByText("Choose your username").count()) === 0 &&
        (await page.getByRole("link", { name: "Sign in" }).count()) === 0,
      `dashboard=${await dashboardLink.count()} signIn=${await page.getByRole("link", { name: "Sign in" }).count()} url=${page.url()}`,
    );
    await page.goto(`${base}/dashboard`);
    await page.waitForURL((url) => url.pathname === "/onboarding");
    check(
      "[hosted incomplete member] dashboard is blocked until the username is claimed",
      page.url().includes("/onboarding"),
    );
    await page.goto(`${base}/files`);
    await page.waitForURL((url) => url.pathname === "/onboarding");
    check(
      "[hosted incomplete member] private files stay blocked until the username is claimed",
      page.url().includes("/onboarding"),
    );

    await suggestion.fill("admin");
    await page.getByText("That username is reserved.").waitFor();
    check(
      "[hosted new member] reserved names show rejection feedback",
      (await suggestion.inputValue()) === "admin",
    );
    await suggestion.fill("a".repeat(40));
    await page.getByText("Use 1–39 letters, numbers, or single hyphens.").waitFor();
    await suggestion.fill(fx.takenUsername);
    await page.getByText("That username is taken.").waitFor();
    await page.getByRole("button", { name: "Continue to dashboard" }).click();
    await page.getByRole("alert").waitFor();
    check(
      "[hosted new member] taken names keep the typed input after conflict",
      (await suggestion.inputValue()) === fx.takenUsername &&
        (await page.getByRole("alert").innerText()).includes("taken") &&
        page.url().includes("/onboarding"),
    );
    await page.screenshot({
      path: path.join(shotsDir, "hosted-onboarding-conflict.png"),
      fullPage: true,
    });
  } catch (error) {
    await failShot(page, shotsDir, "hosted-onboarding-failure");
    check(
      "[hosted] incomplete claim journey completed",
      false,
      redactor.error(error instanceof Error ? (error.stack ?? error.message) : error),
    );
  }
  await memberContext.close();

  const resumeContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await installHostedClerkRoutes(resumeContext, fixture);
  const resume = await resumeContext.newPage();
  attachErrors(resume, pageErrors, redactor);
  try {
    await hostedSignIn(resume, fixture, base, fx.newMember.clerkUserId, "/onboarding");
    await resume.getByRole("heading", { name: "Choose your username" }).waitFor();
    check(
      "[hosted interrupted member] signing in again resumes username selection",
      (await resume.locator('input[name="username"]').inputValue()) ===
        fx.newMember.suggestedUsername,
    );
    const username = resume.locator('input[name="username"]');
    await username.fill(fx.newMember.username);
    await resume.getByText("This username is available.").waitFor();
    await resume.getByRole("button", { name: "Continue to dashboard" }).click();
    await resume.waitForURL((url) => url.pathname === "/dashboard");
    await openCreateSurface(resume);
    check(
      "[hosted new member] claiming a username opens the dashboard",
      resume.url().includes("/dashboard"),
    );
    await resume.screenshot({
      path: path.join(shotsDir, "hosted-member-dashboard.png"),
      fullPage: true,
    });

    const create = resume.getByRole("region", { name: "Create new" });
    check(
      "[hosted member] dashboard offers Note, Whiteboard and Diagram without HTML site",
      (await create.getByRole("button", { name: "Note" }).count()) === 1 &&
        (await create.getByRole("button", { name: "Whiteboard" }).count()) === 1 &&
        (await create.getByRole("button", { name: "Diagram" }).count()) === 1 &&
        (await create.getByRole("button", { name: "HTML site" }).count()) === 0 &&
        (await resume.getByRole("button", { name: "Import files" }).count()) === 1,
    );

    check(
      "[hosted member] can create a Note from the dashboard",
      await createKind(resume, "Note", "Untitled note"),
    );
    await resume.goto(`${base}/dashboard`);
    await openCreateSurface(resume);
    check(
      "[hosted member] can create a Whiteboard from the dashboard",
      await createKind(resume, "Whiteboard", "Untitled board"),
    );
    await resume.goto(`${base}/dashboard`);
    await openCreateSurface(resume);
    check(
      "[hosted member] can create a Diagram from the dashboard",
      await createKind(resume, "Diagram", "Untitled diagram"),
    );

    await resume.goto(`${base}/dashboard`);
    await openCreateSurface(resume);
    await importFiles(resume, [
      files.markdown,
      files.excalidraw,
      files.drawio,
      files.compressedDrawio,
    ]);
    for (const file of [files.markdown, files.excalidraw, files.drawio, files.compressedDrawio]) {
      await resume
        .getByRole("region", { name: "Uploads" })
        .getByRole("progressbar", { name: `${path.basename(file)}: Done`, exact: true })
        .waitFor();
    }
    await resume.goto(`${base}/files`);
    await resume.getByRole("heading", { name: "Files" }).waitFor();
    await resume.getByText("member-note").waitFor();
    check(
      "[hosted member] can import Markdown, Excalidraw and plain or compressed draw.io",
      (await resume.getByText("member-note").count()) > 0 &&
        (await resume.getByText("member-board").count()) > 0 &&
        (await resume.getByText("member-diagram").count()) > 0 &&
        (await resume.getByText("compressed-diagram").count()) > 0,
    );

    await resume.goto(`${base}/dashboard`);
    await importFiles(resume, [files.html, files.pdf, files.fakeDrawio, files.incompleteDrawio]);
    await waitForUploadText(resume, "HTML sites are not available for hosted members");
    await waitForUploadText(resume, "This file type is not available for hosted members");
    const uploads = resume.getByRole("region", { name: "Uploads" });
    for (const file of [files.fakeDrawio, files.incompleteDrawio]) {
      await uploads
        .getByRole("listitem")
        .filter({ has: resume.getByText(path.basename(file), { exact: true }) })
        .getByText("Not a draw.io diagram", { exact: true })
        .waitFor();
    }
    const tray = await resume.getByRole("region", { name: "Uploads" }).innerText();
    check(
      "[hosted member] rejected imports show visible feedback",
      tray.includes("HTML sites are not available for hosted members") &&
        tray.includes("This file type is not available for hosted members") &&
        tray.includes("Not a draw.io diagram"),
      tray.replace(/\s+/g, " ").slice(0, 240),
    );
    await resume.screenshot({
      path: path.join(shotsDir, "hosted-member-rejections.png"),
      fullPage: true,
    });

    await resume.goto(`${base}/projects`);
    await resume.getByRole("heading", { name: "Projects", exact: true, level: 1 }).waitFor();
    await resume.getByRole("button", { name: "New project" }).first().waitFor();
    check(
      "[hosted member] Projects remain available",
      (await resume.getByRole("heading", { name: "Projects", exact: true, level: 1 }).count()) ===
        1 && (await resume.getByRole("button", { name: "New project" }).count()) >= 1,
    );

    await resume.goto(`${base}/dashboard`);
    await resume.getByRole("button", { name: `Account menu for ${fx.newMember.username}` }).click();
    await resume.getByRole("menuitem", { name: "View public profile" }).waitFor();
    check(
      "[hosted member] account menu includes public profile actions",
      (await resume.getByRole("menuitem", { name: "Copy profile link" }).count()) === 1 &&
        (await resume.getByRole("menuitem", { name: "Sign out" }).count()) === 1,
    );
  } catch (error) {
    await failShot(resume, shotsDir, "hosted-member-failure");
    check(
      "[hosted] member create and import journey completed",
      false,
      redactor.error(error instanceof Error ? (error.stack ?? error.message) : error),
    );
  }
  await resumeContext.close();

  const returningContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await installHostedClerkRoutes(returningContext, fixture);
  const returning = await returningContext.newPage();
  attachErrors(returning, pageErrors, redactor);
  try {
    await hostedSignIn(returning, fixture, base, fx.alice.clerkUserId, "/dashboard");
    check(
      "[hosted returning member] sign-in skips username selection",
      (await returning.getByText("Choose your username").count()) === 0,
    );
  } catch (error) {
    await failShot(returning, shotsDir, "hosted-returning-failure");
    check(
      "[hosted] returning member journey completed",
      false,
      redactor.error(error instanceof Error ? (error.stack ?? error.message) : error),
    );
  }
  await returningContext.close();

  const ownerContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await installHostedClerkRoutes(ownerContext, fixture);
  const owner = await ownerContext.newPage();
  attachErrors(owner, pageErrors, redactor);
  try {
    await hostedSignIn(owner, fixture, base, fx.owner.clerkUserId, "/dashboard");
    await openCreateSurface(owner);
    const create = owner.getByRole("region", { name: "Create new" });
    check(
      "[hosted owner] dashboard keeps HTML site and Upload",
      (await create.getByRole("button", { name: "HTML site" }).count()) === 1 &&
        (await owner.getByRole("button", { name: "Upload files" }).count()) === 1 &&
        (await owner.getByRole("button", { name: "Import files" }).count()) === 0,
    );
    await owner.screenshot({
      path: path.join(shotsDir, "hosted-owner-dashboard.png"),
      fullPage: true,
    });
    await owner.getByRole("button", { name: `Account menu for ${fx.owner.username}` }).click();
    await owner.getByRole("menuitem", { name: "Settings" }).waitFor();
    check(
      "[hosted owner] account menu stays role-specific",
      (await owner.getByRole("menuitem", { name: "View public profile" }).count()) === 1,
    );
  } catch (error) {
    await failShot(owner, shotsDir, "hosted-owner-failure");
    check(
      "[hosted] owner menu journey completed",
      false,
      redactor.error(error instanceof Error ? (error.stack ?? error.message) : error),
    );
  }
  await ownerContext.close();

  check("[hosted] no page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
}

export async function hostedClosedRegistrationJourney(base, fx, fixture, opts) {
  const { check, shotsDir, redactor, lifecycle } = opts;
  mkdirSync(shotsDir, { recursive: true });
  const browser = await launchBrowser(lifecycle);
  const pageErrors = [];
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await installHostedClerkRoutes(context, fixture);
  const page = await context.newPage();
  attachErrors(page, pageErrors, redactor);
  try {
    await page.goto(`${base}/login`);
    await page.getByText("Registration is closed. Connected accounts can still sign in.").waitFor();
    fixture.setCurrentUser(fx.stranger.clerkUserId);
    fixture.setNextSignIn("success");
    await page.getByRole("button", { name: "Continue with GitHub" }).click();
    await page
      .getByText("Registration is closed. This GitHub account is not connected to a workspace.")
      .waitFor();
    check(
      "[hosted closed registration] unknown GitHub account cannot create a workspace",
      page.url().includes("/login") &&
        (await page.getByRole("button", { name: "Continue with GitHub" }).count()) === 1,
    );
    await hostedSignIn(page, fixture, base, fx.alice.clerkUserId, "/dashboard");
    check(
      "[hosted closed registration] existing members can still sign in",
      page.url().includes("/dashboard"),
    );
    await page.screenshot({
      path: path.join(shotsDir, "hosted-closed-registration.png"),
      fullPage: true,
    });
  } catch (error) {
    await failShot(page, shotsDir, "hosted-closed-registration-failure");
    check(
      "[hosted] closed registration journey completed",
      false,
      redactor.error(error instanceof Error ? (error.stack ?? error.message) : error),
    );
  }
  await context.close();
  check(
    "[hosted closed registration] no page errors",
    pageErrors.length === 0,
    pageErrors.slice(0, 3).join(" | "),
  );
}

export async function selfHostedCreateMenuJourney(base, fx, opts) {
  const { check, shotsDir, redactor, lifecycle } = opts;
  mkdirSync(shotsDir, { recursive: true });
  const browser = await launchBrowser(lifecycle);
  const pageErrors = [];
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  attachErrors(page, pageErrors, redactor);
  try {
    await page.goto(`${base}/login`);
    await page.locator("#email").fill(fx.admin.email);
    await page.locator("#password").fill(fx.admin.password);
    await page.locator("#password").press("Enter");
    await page.waitForURL((url) => url.pathname === "/");
    await openCreateSurface(page);
    const create = page.getByRole("region", { name: "Create new" });
    check(
      "[self-hosted] dashboard keeps HTML site and Upload",
      (await create.getByRole("button", { name: "HTML site" }).count()) === 1 &&
        (await page.getByRole("button", { name: "Upload files" }).count()) === 1 &&
        (await page.getByRole("button", { name: "Import files" }).count()) === 0,
    );
    await page.screenshot({
      path: path.join(shotsDir, "self-hosted-dashboard.png"),
      fullPage: true,
    });
  } catch (error) {
    await failShot(page, shotsDir, "self-hosted-menu-failure");
    check(
      "[self-hosted] create menu journey completed",
      false,
      redactor.error(error instanceof Error ? (error.stack ?? error.message) : error),
    );
  }
  await context.close();
  check(
    "[self-hosted] no page errors",
    pageErrors.length === 0,
    pageErrors.slice(0, 3).join(" | "),
  );
}
