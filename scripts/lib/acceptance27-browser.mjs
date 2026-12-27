// Playwright journeys for issue #27: public readers and creator publishing.

import { mkdirSync } from "node:fs";
import path from "node:path";
import { installHostedClerkRoutes } from "./hosted-clerk-fixture.mjs";

const UNAVAILABLE = "This page is unavailable";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function notesBlob(source) {
  return JSON.stringify({ kind: "notes", format: "markdown-v1", source });
}

async function saveNoteMarkdown(request, base, fileId, headers, source) {
  return request(base, `/api/files/${fileId}`, {
    method: "PUT",
    headers: {
      ...headers,
      "content-type": "application/json",
    },
    body: notesBlob(source),
  });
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
  await page.getByRole("button", { name: "Continue with GitHub" }).click();
  await page.waitForURL((url) => url.pathname === "/dashboard");
}

// The shared Clerk fixture reports the creator's session to every context.
// Give visitor contexts their own signed-out session without signing out the creator.
async function installAnonymousClerkRoutes(context, fixture) {
  await installHostedClerkRoutes(context, fixture);
  await context.route(`${fixture.controlUrl}/control/session`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify({ signedIn: false, clerkUserId: null }),
    });
  });
}

function shareDialog(page) {
  return page.getByRole("dialog").filter({ hasText: /Share “/ });
}

async function openShareDialog(page) {
  await page.getByRole("button", { name: "Share", exact: true }).click();
  const dialog = shareDialog(page);
  await dialog.waitFor();
  await dialog.getByText("Only you can open this item.").waitFor();
  return dialog;
}

async function confirmAction(page, title, confirmLabel) {
  const confirm = page.getByRole("alertdialog").filter({ hasText: title });
  await confirm.waitFor();
  await confirm.getByRole("button", { name: confirmLabel }).click();
  await confirm.waitFor({ state: "hidden" });
}

async function cancelConfirm(page, title) {
  const confirm = page.getByRole("alertdialog").filter({ hasText: title });
  await confirm.waitFor();
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await confirm.waitFor({ state: "hidden" });
}

async function keyboardExportStarted(page) {
  const download = page
    .waitForEvent("download", { timeout: 4_000 })
    .then(() => true)
    .catch(() => false);
  await page.keyboard.press("Control+Shift+S");
  return download;
}

async function waitForSaved(page) {
  await page.locator('[data-testid="editor-save-state"][data-status="saved"]').waitFor();
}

export async function readerJourney(base, opts) {
  const { check, shotsDir, redactor, lifecycle, sql } = opts;
  mkdirSync(shotsDir, { recursive: true });
  const browser = await launchBrowser(lifecycle);
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    if (opts.fixture) await installAnonymousClerkRoutes(context, opts.fixture);
    const page = await context.newPage();
    const pageErrors = [];
    attachErrors(page, pageErrors, redactor);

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
    await page.screenshot({ path: path.join(shotsDir, "reader.png"), fullPage: true });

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
    // Keep this context free of routing so Chromium uses its normal HTTP cache.
    const noJsPage = await noJs.newPage();
    const cold = await noJsPage.goto(`${base}/alice-notes/playwright-note`);
    const html = await noJsPage.content();
    const canonical = /<link\s+rel="canonical"\s+href="([^"]+)"/i.exec(html)?.[1] ?? "";
    const ogTitle = /<meta\s+property="og:title"\s+content="([^"]+)"/i.exec(html)?.[1] ?? "";
    const ogDescription =
      /<meta\s+property="og:description"\s+content="([^"]+)"/i.exec(html)?.[1] ?? "";
    const ogUrl = /<meta\s+property="og:url"\s+content="([^"]+)"/i.exec(html)?.[1] ?? "";
    const expectedCanonical = `${base}/alice-notes/playwright-note`;
    check("JavaScript-disabled HTML includes the article", html.includes("Hello public readers."));
    check("JavaScript-disabled canonical value", canonical === expectedCanonical, canonical);
    check(
      "JavaScript-disabled Open Graph values",
      ogTitle === "Playwright note · alice-notes · Notable" &&
        ogDescription === "Playwright note by alice-notes on Notable." &&
        ogUrl === expectedCanonical,
      JSON.stringify({ ogTitle, ogDescription, ogUrl }),
    );
    check(
      "uncached public Note requires revalidation",
      cold?.status() === 200 && /must-revalidate/i.test(cold.headers()["cache-control"] ?? ""),
    );

    sql(`UPDATE files SET deleted_at = ${Date.now()} WHERE id = 'note-playwright-27'`);
    try {
      const reader = await noJs.newPage();
      const warmed = await reader.goto(noJsPage.url());
      check(
        "browser cache cannot serve a trashed Note without interception",
        warmed?.status() === 404 && !(await reader.content()).includes("Hello public readers."),
      );
      await page.reload();
      await page.getByText(UNAVAILABLE).waitFor();
      check(
        "warmed reader cannot keep a trashed Note",
        (await page.locator("body").innerText()).includes(UNAVAILABLE),
      );
    } finally {
      sql("UPDATE files SET deleted_at = NULL WHERE id = 'note-playwright-27'");
      await noJs.close();
    }

    check("browser journey raised no page errors", pageErrors.length === 0, pageErrors.join("; "));
    await context.close();
  } catch (error) {
    check("browser journey completed", false, redactor.error(error));
  }
}

export async function creatorJourney(base, fx, fixture, opts) {
  const { check, shotsDir, redactor, lifecycle, request, hostedHeaders } = opts;
  mkdirSync(shotsDir, { recursive: true });
  const browser = await launchBrowser(lifecycle);
  const pageErrors = [];
  const noteTitle = "Creator publish note";
  const editedSlug = "creator-publish-revised";
  const firstBody = "Creator journey first save.";
  const autosaveBody = "Creator journey autosave update.";

  const creatorContext = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    acceptDownloads: true,
  });
  await installHostedClerkRoutes(creatorContext, fixture);
  const creator = await creatorContext.newPage();
  attachErrors(creator, pageErrors, redactor);

  const guestContext = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    acceptDownloads: true,
  });
  await installAnonymousClerkRoutes(guestContext, fixture);
  const guest = await guestContext.newPage();
  attachErrors(guest, pageErrors, redactor);

  try {
    await hostedSignIn(creator, fixture, base, fx.alice.clerkUserId);
    await creator.getByRole("region", { name: "Create new" }).waitFor();
    await creator
      .getByRole("region", { name: "Create new" })
      .getByRole("button", { name: "Note", exact: true })
      .click();
    await creator.waitForURL((url) => url.pathname.startsWith("/f/"));
    const fileId = creator.url().split("/f/")[1]?.split(/[?#]/)[0] ?? "";
    check("creator Note editor opens", fileId.length > 0, creator.url());
    await creator.locator('.inkwell-crepe[data-ready="true"] .ProseMirror').first().waitFor();

    await creator.getByTestId("editor-file-name").click();
    const rename = creator.getByTestId("editor-rename-input");
    await rename.waitFor();
    await rename.fill(noteTitle);
    await rename.press("Enter");
    await creator.getByTestId("editor-file-name").waitFor();
    check(
      "creator can rename the Note",
      (await creator.getByTestId("editor-file-name").innerText()).includes(noteTitle),
    );

    const editor = creator.locator('.inkwell-crepe[data-ready="true"] .ProseMirror').first();
    await editor.click();
    await creator.keyboard.insertText(firstBody);
    await waitForSaved(creator);

    const uploaded = await request(base, `/api/files/${fileId}/attachments?name=dot.png`, {
      method: "POST",
      headers: {
        ...hostedHeaders("user_alice"),
        "content-type": "image/png",
      },
      body: PNG,
    });
    check(
      "creator can attach an image to the Note",
      uploaded.status === 200 && typeof uploaded.json?.id === "string",
      `status ${uploaded.status}`,
    );
    const attachmentId = uploaded.json?.id;
    const savedMarkdown = await saveNoteMarkdown(
      request,
      base,
      fileId,
      hostedHeaders("user_alice"),
      `# ${noteTitle}\n\n${firstBody}\n\n![dot](/api/files/${fileId}/attachments/${attachmentId})\n`,
    );
    check(
      "creator Note markdown can include the uploaded attachment",
      savedMarkdown.status === 200,
      `status ${savedMarkdown.status}`,
    );
    await creator.reload();
    await creator.locator('.inkwell-crepe[data-ready="true"] .ProseMirror').first().waitFor();

    const dialog = await openShareDialog(creator);
    check(
      "Share dialog offers Private, Share and Public for a hosted Note",
      (await dialog.getByText("Anyone can read this item.").count()) === 1,
    );
    await dialog.getByRole("button", { name: /Anyone with the link can view/ }).click();
    await dialog.getByRole("button", { name: "Copy link" }).waitFor();
    const shareText = await dialog.innerText();
    const tokenMatch = shareText.match(/\/share\/([A-Za-z0-9_-]+)/);
    const shareToken = tokenMatch?.[1] ?? "";
    check("Share creates a token link", shareToken.length > 0);
    const shareLive = await request(base, `/api/share/${shareToken}`);
    check(
      "Share token opens before publication",
      shareLive.status === 200,
      `status ${shareLive.status}`,
    );

    await dialog.getByRole("button", { name: /Anyone can read this item/ }).click();
    await cancelConfirm(creator, "Publish this item?");
    const afterCancelAccess = await request(base, `/api/files/${fileId}/shares`, {
      headers: hostedHeaders("user_alice"),
    });
    check(
      "cancelling Share to Public keeps the Share token",
      afterCancelAccess.status === 200 &&
        afterCancelAccess.json?.access === "share" &&
        (afterCancelAccess.json?.tokens ?? []).length > 0,
      `access ${afterCancelAccess.json?.access}`,
    );
    const shareStillLive = await request(base, `/api/share/${shareToken}`);
    check(
      "cancelling Share to Public leaves the previous token working",
      shareStillLive.status === 200,
      `status ${shareStillLive.status}`,
    );

    await dialog.getByRole("button", { name: /Anyone can read this item/ }).click();
    await confirmAction(creator, "Publish this item?", "Publish");
    await dialog.getByLabel("Public slug").waitFor();
    const slug = await dialog.getByLabel("Public slug").inputValue();
    check(
      "first publication generates a readable slug",
      slug.length > 0 && slug !== editedSlug,
      slug,
    );
    check(
      "Allow downloads defaults on for a new publication",
      (await dialog
        .getByRole("switch", { name: "Allow downloads" })
        .getAttribute("aria-checked")) === "true",
    );
    const afterPublish = await request(base, `/api/files/${fileId}/shares`, {
      headers: hostedHeaders("user_alice"),
    });
    check(
      "confirmed Share to Public withdraws the direct token",
      afterPublish.status === 200 &&
        afterPublish.json?.access === "public" &&
        (afterPublish.json?.tokens ?? []).length === 0,
      `access ${afterPublish.json?.access}`,
    );
    const revokedShare = await request(base, `/api/share/${shareToken}`);
    check(
      "old Share token stops working after publication",
      revokedShare.status === 404 || revokedShare.status === 410,
      `status ${revokedShare.status}`,
    );
    await creator.screenshot({
      path: path.join(shotsDir, "creator-share-public.png"),
      fullPage: true,
    });

    await creator.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" }).catch(() => undefined);
    await creator.getByTestId("editor-public-status").waitFor();
    check(
      "editor shows the Public chip after publication",
      (await creator.getByTestId("editor-public-status").innerText()).includes("Public"),
    );

    const liveEditor = creator.locator('.inkwell-crepe[data-ready="true"] .ProseMirror').first();
    await liveEditor.click();
    await creator.keyboard.press("End");
    await creator.keyboard.insertText(` ${autosaveBody}`);
    await waitForSaved(creator);

    const publicPath = `/${fx.alice.username}/${slug}`;
    await guest.goto(`${base}${publicPath}`);
    await guest.getByRole("heading", { name: noteTitle, exact: true }).first().waitFor();
    await guest.getByRole("link", { name: "Sign in", exact: true }).waitFor();
    const action = { name: "Duplicate to my workspace", exact: true };
    check(
      "anonymous reader cannot duplicate",
      (await guest.getByRole("button", action).count()) === 0,
    );
    const reader = await creatorContext.newPage();
    await reader.goto(`${base}${publicPath}`);
    const duplicate = reader.getByRole("button", action);
    await duplicate.waitFor();
    for (const width of [1600, 375]) {
      await reader.setViewportSize({ width, height: 900 });
      await reader.evaluate(() => document.fonts.ready);
      await reader.screenshot({ path: path.join(shotsDir, `duplicate-${width}.png`) });
      check(
        `reader actions fit at ${width}px`,
        await reader.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      );
    }
    await duplicate.click();
    await reader.waitForURL((url) => url.pathname.startsWith("/f/"));
    const copyId = new URL(reader.url()).pathname.split("/")[2];
    const access = await request(base, `/api/files/${copyId}/shares`, {
      headers: hostedHeaders("user_alice"),
    });
    check(
      "Duplicate opens a distinct private copy",
      copyId !== fileId && access.json?.access === "private",
    );
    await reader.close();
    const guestSession = await guest.evaluate(async () => {
      const me = await fetch("/api/me", { credentials: "include" });
      return {
        status: me.status,
        clerkSignedIn: Boolean(window.Clerk?.isSignedIn),
        sessionCookie: document.cookie.split(";").some((c) => c.trim().startsWith("__session=")),
      };
    });
    check(
      "guest browser is signed out while the creator remains signed in",
      guestSession.status === 401 &&
        !guestSession.clerkSignedIn &&
        !guestSession.sessionCookie &&
        (await guest.getByRole("link", { name: "Dashboard", exact: true }).count()) === 0,
      JSON.stringify(guestSession),
    );
    const guestText = await guest.locator("body").innerText();
    check(
      "guest sees autosaved Note content",
      guestText.includes(autosaveBody),
      guestText.slice(0, 180),
    );
    const publicImage = guest.locator(
      `img[src*="/api/public/${fx.alice.username}/notes/${slug}/attachments/${attachmentId}"]`,
    );
    await publicImage.first().waitFor();
    const imageResp = await request(
      base,
      `/api/public/${fx.alice.username}/notes/${slug}/attachments/${attachmentId}`,
    );
    check(
      "guest can load the published Note attachment",
      imageResp.status === 200,
      `status ${imageResp.status}`,
    );
    const ownerAttachment = await request(base, `/api/files/${fileId}/attachments/${attachmentId}`);
    check(
      "guest cannot load the owner attachment URL",
      ownerAttachment.status === 401 || ownerAttachment.status === 404,
      `status ${ownerAttachment.status}`,
    );
    check(
      "guest public page offers Download while Allow downloads is on",
      await guest.getByRole("button", { name: "Download" }).isVisible(),
    );
    check(
      "guest keyboard export works while downloads are allowed",
      await keyboardExportStarted(guest),
    );
    await guest.screenshot({ path: path.join(shotsDir, "guest-public-note.png"), fullPage: true });

    const secondNote = await request(base, "/api/files", {
      method: "POST",
      headers: hostedHeaders("user_alice"),
      json: { name: "Secondary layout note", kind: "notes" },
    });
    const secondNoteId = secondNote.json?.id;
    const secondPublication =
      typeof secondNoteId === "string"
        ? await request(base, `/api/files/${secondNoteId}/publication`, {
            method: "PUT",
            headers: hostedHeaders("user_alice"),
            json: {},
          })
        : null;
    check(
      "creator can publish another item for profile layout",
      secondNote.status === 200 && secondPublication?.status === 200,
    );
    const privateOrderBefore = await request(base, "/api/files", {
      headers: hostedHeaders("user_alice"),
    });
    const privateFileIdsBefore = (privateOrderBefore.json?.files ?? []).map((file) => file.id);

    const controlsPage = await creatorContext.newPage();
    attachErrors(controlsPage, pageErrors, redactor);
    await controlsPage.goto(`${base}/dashboard`);
    const accountMenu = controlsPage.locator('button[aria-label^="Account menu for"]').first();
    await accountMenu.click();
    const [profilePreview] = await Promise.all([
      creatorContext.waitForEvent("page"),
      controlsPage.getByRole("menuitem", { name: "View public profile" }).click(),
    ]);
    await profilePreview.waitForLoadState("domcontentloaded");
    const editLayout = profilePreview.getByRole("link", { name: "Edit layout" });
    await editLayout.waitFor();
    check(
      "creator opens the public profile preview in a new tab",
      new URL(profilePreview.url()).pathname === `/${fx.alice.username}`,
    );
    await profilePreview.getByRole("button", { name: "List view" }).click();
    await profilePreview.getByRole("link", { name: noteTitle }).waitFor();
    check("creator preview supports List layout", profilePreview.url().includes("view=list"));
    await profilePreview.getByRole("button", { name: "Grid view" }).click();
    check("creator preview supports Grid layout", !profilePreview.url().includes("view=list"));

    await controlsPage.goto(`${base}/files/public`);
    await controlsPage.getByRole("heading", { name: "Files" }).waitFor();
    const reorderResponse = controlsPage.waitForResponse(
      (response) =>
        response.url().endsWith("/api/publications/layout") &&
        response.request().method() === "PATCH",
    );
    await controlsPage.getByRole("button", { name: `Move ${noteTitle} up` }).click();
    const savedOrder = await reorderResponse;
    const reordered = await request(base, `/api/public/${fx.alice.username}`);
    check(
      "Public tab persists an independent manual order",
      savedOrder.ok() && reordered.status === 200 && reordered.json?.items?.[0]?.slug === slug,
      `items ${(reordered.json?.items ?? []).map((item) => item.slug).join(", ")}`,
    );
    const pinResponse = controlsPage.waitForResponse(
      (response) =>
        response.url().endsWith("/api/publications/layout") &&
        response.request().method() === "PATCH",
    );
    await controlsPage.getByRole("button", { name: `Pin ${noteTitle} on profile` }).click();
    const savedPin = await pinResponse;
    check("Public tab persists a profile pin", savedPin.ok(), `status ${savedPin.status()}`);
    const privateOrderAfter = await request(base, "/api/files", {
      headers: hostedHeaders("user_alice"),
    });
    check(
      "public curation leaves private workspace order unchanged",
      privateOrderBefore.status === 200 &&
        privateOrderAfter.status === 200 &&
        privateFileIdsBefore.includes(fileId) &&
        privateFileIdsBefore.includes(secondNoteId) &&
        JSON.stringify((privateOrderAfter.json?.files ?? []).map((file) => file.id)) ===
          JSON.stringify(privateFileIdsBefore),
    );
    await profilePreview.reload();
    await profilePreview.getByRole("link", { name: noteTitle }).waitFor();
    const gridOrder = await profilePreview
      .locator(`main a[href^="/${fx.alice.username}/"]`)
      .evaluateAll((links) => links.map((link) => link.getAttribute("href")));
    check("Grid profile keeps the curated order after reload", gridOrder[0]?.endsWith(`/${slug}`));
    await profilePreview.getByRole("button", { name: "List view" }).click();
    await profilePreview.waitForURL("**?view=list");
    await profilePreview.reload();
    await profilePreview.locator("main tbody a").first().waitFor();
    const listOrder = await profilePreview
      .locator("tbody a")
      .evaluateAll((links) => links.map((link) => link.getAttribute("href")));
    check(
      "List profile keeps the curated order after reload",
      listOrder[0]?.endsWith(`/${slug}?view=list`) &&
        listOrder.length === gridOrder.length &&
        listOrder.every((href, i) => href === `${gridOrder[i]}?view=list`),
      JSON.stringify({ gridOrder, listOrder }),
    );
    await profilePreview.getByRole("button", { name: "Grid view" }).click();
    // A reload can render the public collection before the owner session resolves.
    await editLayout.waitFor();
    await profilePreview.getByRole("button", { name: "List view" }).focus();
    await profilePreview.keyboard.press("Tab");
    check(
      "Edit layout receives keyboard focus after the view controls",
      await editLayout.evaluate((link) => link.matches(":focus-visible")),
    );
    await profilePreview.keyboard.press("Enter");
    await profilePreview.waitForURL("**/files/public");
    check("Edit layout returns to the Public tab", profilePreview.url().endsWith("/files/public"));

    await guest.goto(`${base}/${fx.alice.username}`);
    await guest.getByRole("heading", { name: `${fx.alice.username}'s public files` }).waitFor();
    check(
      "visitor cannot see creator-only profile layout controls",
      (await guest.getByRole("link", { name: "Edit layout" }).count()) === 0,
    );

    await openShareDialog(creator);
    const publicDialog = shareDialog(creator);
    await publicDialog.getByLabel("Public slug").waitFor();
    await publicDialog.getByLabel("Public slug").fill(editedSlug);
    await publicDialog.getByLabel("Public slug").blur();
    await cancelConfirm(creator, "Change this public URL?");
    check(
      "cancelling a slug edit keeps the current slug",
      (await publicDialog.getByLabel("Public slug").inputValue()) === slug,
    );
    const originalStillLive = await request(base, publicPath);
    check(
      "cancelling a slug edit leaves the original public URL working",
      originalStillLive.status === 200,
      `status ${originalStillLive.status}`,
    );

    await publicDialog.getByLabel("Public slug").fill(editedSlug);
    await publicDialog.getByLabel("Public slug").blur();
    await confirmAction(creator, "Change this public URL?", "Change URL");
    await publicDialog.getByText(`/${fx.alice.username}/${editedSlug}`).waitFor();
    const retired = await request(base, publicPath);
    check("retired slug returns generic 404", retired.status === 404, `status ${retired.status}`);
    check("retired slug uses the unavailable page", retired.text.includes(UNAVAILABLE));
    check("retired slug does not redirect to a token", !retired.headers.get("location"));
    const revisedPath = `/${fx.alice.username}/${editedSlug}`;
    const revised = await request(base, revisedPath);
    check("edited slug serves the public Note", revised.status === 200, `status ${revised.status}`);

    await guest.goto(`${base}${revisedPath}`);
    await guest.getByRole("heading", { name: noteTitle, exact: true }).first().waitFor();
    await guest.goto(`${base}${publicPath}`);
    await guest.getByText(UNAVAILABLE).waitFor();
    check(
      "warmed guest cannot keep the retired public URL",
      (await guest.locator("body").innerText()).includes(UNAVAILABLE),
    );

    await guest.goto(`${base}${revisedPath}`);
    await guest.getByRole("heading", { name: noteTitle, exact: true }).first().waitFor();
    await publicDialog.getByRole("switch", { name: "Allow downloads" }).click();
    await creator.waitForTimeout(400);
    const downloadOff = await request(
      base,
      `/api/public/${fx.alice.username}/notes/${editedSlug}/download`,
    );
    check(
      "Allow downloads off refuses the public download endpoint",
      downloadOff.status === 403,
      `status ${downloadOff.status}`,
    );
    check(
      "open guest page blocks keyboard export after downloads are turned off",
      !(await keyboardExportStarted(guest)),
    );
    await guest.reload();
    await guest.getByRole("heading", { name: noteTitle, exact: true }).first().waitFor();
    const guestAttachmentUrl = `/api/public/${fx.alice.username}/notes/${editedSlug}/attachments/${attachmentId}`;
    const warmedAttachment = await guest.evaluate(async (url) => {
      const response = await fetch(url, { credentials: "include" });
      await response.arrayBuffer();
      return response.status;
    }, guestAttachmentUrl);
    check(
      "guest browser loads the attachment before withdrawal",
      warmedAttachment === 200,
      `status ${warmedAttachment}`,
    );
    check(
      "guest can still read the Note with downloads off",
      (await guest.locator("body").innerText()).includes(autosaveBody),
    );
    check(
      "guest Download control is hidden after Allow downloads is turned off",
      (await guest.getByRole("button", { name: "Download" }).count()) === 0,
    );

    await publicDialog.getByRole("switch", { name: "Allow downloads" }).click();
    await creator.waitForTimeout(400);

    await publicDialog.getByRole("button", { name: /Only you can open this item/ }).click();
    await confirmAction(creator, "Make this item Private?", "Make Private");
    await creator.keyboard.press("Escape");
    await creator
      .getByTestId("editor-public-status")
      .waitFor({ state: "hidden" })
      .catch(() => undefined);
    check(
      "editor Public chip disappears after withdrawal",
      (await creator.getByTestId("editor-public-status").count()) === 0,
    );

    const withdrawn = await request(base, revisedPath);
    check(
      "withdrawn public URL returns generic 404",
      withdrawn.status === 404,
      `status ${withdrawn.status}`,
    );
    check("withdrawn public URL uses the unavailable page", withdrawn.text.includes(UNAVAILABLE));
    check("withdrawn public URL does not redirect", !withdrawn.headers.get("location"));
    const withdrawnAttachment = await request(
      base,
      `/api/public/${fx.alice.username}/notes/${editedSlug}/attachments/${attachmentId}`,
    );
    check(
      "withdrawn public attachment returns generic 404",
      withdrawnAttachment.status === 404,
      `status ${withdrawnAttachment.status}`,
    );
    const withdrawnDownload = await request(
      base,
      `/api/public/${fx.alice.username}/notes/${editedSlug}/download`,
    );
    check(
      "withdrawn public download returns generic 404",
      withdrawnDownload.status === 404,
      `status ${withdrawnDownload.status}`,
    );

    await guest.goto(`${base}${revisedPath}`);
    await guest.getByText(UNAVAILABLE).waitFor();
    check(
      "warmed guest cannot keep a withdrawn public Note",
      (await guest.locator("body").innerText()).includes(UNAVAILABLE),
    );
    const guestAfterWithdrawal = await guest.evaluate(
      async (urls) =>
        Promise.all(
          urls.map(async (url) => {
            const response = await fetch(url, { credentials: "include" });
            const body = await response.text();
            return { status: response.status, body };
          }),
        ),
      [
        guestAttachmentUrl,
        `/api/public/${fx.alice.username}/notes/${slug}/attachments/${attachmentId}`,
      ],
    );
    check(
      "warmed guest browser cannot read attachments from withdrawn or retired URLs",
      guestAfterWithdrawal.every((result) => result.status === 404),
      JSON.stringify(guestAfterWithdrawal.map((result) => result.status)),
    );
    await guest.goto(`${base}${publicPath}`);
    await guest.getByText(UNAVAILABLE).waitFor();
    check(
      "old slug stays unavailable after withdrawal",
      (await guest.locator("body").innerText()).includes(UNAVAILABLE),
    );

    await creator.goto(`${base}/files/public`);
    await creator.getByRole("heading", { name: "Files" }).waitFor();
    check(
      "withdrawn Note leaves the Public collection",
      (await creator.getByText(noteTitle).count()) === 0,
    );
  } catch (error) {
    await failShot(creator, shotsDir, "creator-failure");
    await failShot(guest, shotsDir, "guest-failure");
    check(
      "creator publishing journey completed",
      false,
      redactor.error(error instanceof Error ? (error.stack ?? error.message) : error),
    );
  }

  await creatorContext.close();
  await guestContext.close();
  check("[creator] no page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
}
