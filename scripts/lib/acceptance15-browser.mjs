// Playwright journey for the #15 download-permission acceptance script.

import { mkdirSync } from "node:fs";
import path from "node:path";

async function waitNote(page, text) {
  await page.locator(".inkwell-crepe[data-ready='true']").waitFor();
  await page.getByText(text).waitFor();
}

async function downloadControlCount(page) {
  return page.getByRole("button", { name: /^(Export|Download)/ }).count();
}

export async function browserJourney(base, fx, mode, opts) {
  const { check, shotsDir, redactor, lifecycle, ownerEmail, ownerPassword, setAllowDownload } =
    opts;
  const { chromium } = await import("playwright");
  const prefix = `[${mode}]`;
  mkdirSync(shotsDir, { recursive: true });
  const screenshot = (page, name) =>
    page.screenshot({ path: path.join(shotsDir, `${mode}-${name}.png`), fullPage: true });

  const browser = await chromium.launch({
    headless: true,
    args: ["--disable-dev-shm-usage"],
  });
  const untrack = lifecycle.register(() => browser.close().catch(() => undefined));
  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      acceptDownloads: true,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    const pageErrors = [];
    page.on("pageerror", (e) => pageErrors.push(redactor.error(e)));
    const downloads = [];
    page.on("download", (d) => downloads.push(d.suggestedFilename()));

    await page.goto(`${base}/share/${fx.deniedFileShare.token}`);
    await waitNote(page, "Downloads are off for this grant.");
    await page.keyboard.press("Control+Shift+S");
    await page.waitForTimeout(400);
    check(
      `${prefix} browser disabled downloads hides export controls and blocks the shortcut`,
      (await downloadControlCount(page)) === 0 &&
        (await page.getByTestId("export-dialog").count()) === 0 &&
        downloads.length === 0,
      `buttons=${await downloadControlCount(page)} dialogs=${await page.getByTestId("export-dialog").count()} downloads=${downloads.length}`,
    );
    await screenshot(page, "denied-note");

    await page.goto(`${base}/share/${fx.previewShare.token}`);
    await page
      .getByTestId("editor-file-name")
      .filter({ hasText: "preview-image-15.png" })
      .waitFor();
    const previewOk = await page
      .waitForFunction(
        () => {
          const img = document.querySelector("img");
          return !!img && img.complete && img.naturalWidth > 0;
        },
        null,
        { timeout: 20_000 },
      )
      .then(
        () => true,
        () => false,
      );
    check(
      `${prefix} browser disabled downloads keeps uploaded-file preview`,
      previewOk && (await downloadControlCount(page)) === 0,
      `preview=${previewOk} buttons=${await downloadControlCount(page)}`,
    );
    await screenshot(page, "denied-preview");

    await page.goto(`${base}/share/${fx.defaultFileShare.token}`);
    await waitNote(page, "Visitor reading stays available.");
    const allowedButtons = await downloadControlCount(page);
    await page.keyboard.press("Control+Shift+S");
    await page.getByTestId("export-dialog").waitFor();
    const [exported] = await Promise.all([
      page.waitForEvent("download"),
      page.getByTestId("export-md").click(),
    ]);
    check(
      `${prefix} browser enabled downloads open the shortcut dialog and export`,
      allowedButtons >= 1 && exported.suggestedFilename().endsWith(".md"),
      `buttons=${allowedButtons} file=${exported.suggestedFilename()}`,
    );
    await screenshot(page, "allowed-export");

    downloads.length = 0;
    await page.goto(`${base}/share/${fx.defaultFileShare.token}`);
    await waitNote(page, "Visitor reading stays available.");
    const [original] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Download", exact: true }).click(),
    ]);
    check(
      `${prefix} browser enabled downloads serve the original file`,
      original.suggestedFilename().length > 0,
      original.suggestedFilename(),
    );

    await page.goto(`${base}/share/${fx.deniedFolderShare.token}`);
    await page.getByRole("heading", { name: "Denied Folder 15" }).waitFor();
    await page.getByText("Denied Note 15").first().waitFor();
    check(
      `${prefix} browser disabled folder grant hides Download all and keeps listing`,
      (await page.getByRole("button", { name: "Download all" }).count()) === 0,
    );
    await screenshot(page, "denied-folder");

    await page.goto(`${base}/share/${fx.defaultFolderShare.token}`);
    await page.getByRole("heading", { name: "Synthetic Share 15" }).waitFor();
    const [zip] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Download all" }).click(),
    ]);
    check(
      `${prefix} browser enabled folder grant downloads a zip`,
      zip.suggestedFilename().endsWith(".zip"),
      zip.suggestedFilename(),
    );
    await screenshot(page, "allowed-folder");

    await page.goto(`${base}/share/${fx.defaultFolderShare.token}/files/${fx.nestedNote.id}`);
    await waitNote(page, "Nested visitor reading stays available.");
    await page.keyboard.press("Control+Shift+S");
    await page.getByTestId("export-dialog").waitFor();
    check(
      `${prefix} browser nested file with downloads enabled opens export`,
      (await page.getByTestId("export-dialog").count()) === 1,
    );
    await page.keyboard.press("Escape");

    // Action-time recheck: keep the viewer open while the creator toggles.
    await setAllowDownload(fx.defaultFileShare.token, true);
    await page.goto(`${base}/share/${fx.defaultFileShare.token}`);
    await waitNote(page, "Visitor reading stays available.");
    downloads.length = 0;
    const downloadButton = page.getByRole("button", { name: "Download", exact: true });
    await downloadButton.waitFor();
    await setAllowDownload(fx.defaultFileShare.token, false);
    await page.keyboard.press("Control+Shift+S");
    await downloadButton.waitFor({ state: "hidden" });
    check(
      `${prefix} browser open viewer rechecks keyboard export after downloads are disabled`,
      (await page.getByTestId("export-dialog").count()) === 0 && downloads.length === 0,
      `dialogs=${await page.getByTestId("export-dialog").count()} downloads=${downloads.length}`,
    );
    await screenshot(page, "action-time-disabled");

    await setAllowDownload(fx.defaultFileShare.token, true);
    await page.keyboard.press("Control+Shift+S");
    const restored = await page
      .getByTestId("export-dialog")
      .waitFor({ timeout: 5000 })
      .then(
        () => true,
        () => false,
      );
    check(
      `${prefix} browser open viewer allows keyboard export after downloads are re-enabled`,
      restored,
    );
    await setAllowDownload(fx.defaultFileShare.token, false);
    await page.getByTestId("export-md").click();
    await page.getByTestId("export-dialog").waitFor({ state: "hidden" });
    await downloadButton.waitFor({ state: "hidden" });
    check(
      `${prefix} browser rechecks permission when a format is selected in an open dialog`,
      downloads.length === 0,
    );

    await setAllowDownload(fx.defaultFileShare.token, true);
    await page.reload();
    await waitNote(page, "Visitor reading stays available.");
    await downloadButton.waitFor();
    await page.route(
      (url) => url.searchParams.get("permission") === "download",
      (route) => route.fulfill({ status: 503 }),
      { times: 1 },
    );
    await downloadButton.click();
    await page
      .getByText("Could not verify download permissions. Please try again.")
      .first()
      .waitFor();
    check(
      `${prefix} transient permission failure blocks download but allows retry`,
      downloads.length === 0 && (await downloadButton.isVisible()),
    );
    await setAllowDownload(fx.defaultFileShare.token, false);
    await downloadButton.click();
    await downloadButton.waitFor({ state: "hidden" });
    check(
      `${prefix} browser open viewer rechecks original download after downloads are disabled`,
      downloads.length === 0 && page.url().includes("/share/"),
      `downloads=${downloads.length} url=${page.url().includes("/share/")}`,
    );
    await setAllowDownload(fx.defaultFileShare.token, true);

    await setAllowDownload(fx.defaultFolderShare.token, true);
    await page.goto(`${base}/share/${fx.defaultFolderShare.token}/files/${fx.nestedNote.id}`);
    await waitNote(page, "Nested visitor reading stays available.");
    downloads.length = 0;
    await downloadButton.waitFor();
    await setAllowDownload(fx.defaultFolderShare.token, false);
    await page.keyboard.press("Control+Shift+S");
    await downloadButton.waitFor({ state: "hidden" });
    check(
      `${prefix} browser nested open viewer rechecks export after folder downloads are disabled`,
      (await page.getByTestId("export-dialog").count()) === 0 && downloads.length === 0,
    );

    await setAllowDownload(fx.defaultFolderShare.token, true);
    await page.goto(`${base}/share/${fx.defaultFolderShare.token}`);
    await page.getByRole("heading", { name: "Synthetic Share 15" }).waitFor();
    downloads.length = 0;
    const zipButton = page.getByRole("button", { name: "Download all" });
    await zipButton.waitFor();
    await setAllowDownload(fx.defaultFolderShare.token, false);
    await zipButton.click();
    await zipButton.waitFor({ state: "hidden" });
    check(
      `${prefix} browser open folder rechecks zip after downloads are disabled`,
      downloads.length === 0,
      `downloads=${downloads.length}`,
    );
    await setAllowDownload(fx.defaultFolderShare.token, true);

    check(
      `${prefix} browser visitor has no page errors`,
      pageErrors.length === 0,
      pageErrors.slice(0, 3).join(" | "),
    );
    await context.close();

    if (mode !== "self-hosted") return;

    const ownerContext = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      acceptDownloads: true,
    });
    const ownerPage = await ownerContext.newPage();
    ownerPage.setDefaultTimeout(20_000);
    await ownerPage.goto(`${base}/login`);
    await ownerPage.locator("input[type=email]").waitFor();
    await ownerPage.fill("input[type=email]", ownerEmail);
    await ownerPage.fill("input[type=password]", ownerPassword);
    await ownerPage.locator("input[type=password]").press("Enter");
    const loginOk = await ownerPage
      .waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 20_000 })
      .then(
        () => true,
        () => false,
      );
    check(`${prefix} browser owner can sign in`, loginOk);
    if (loginOk) {
      await ownerPage.goto(`${base}/f/${fx.ownerNote.id}`);
      await waitNote(ownerPage, "Owner downloads stay available.");
      await ownerPage.keyboard.press("Control+Shift+S");
      await ownerPage.getByTestId("export-dialog").waitFor();
      const [ownerExport] = await Promise.all([
        ownerPage.waitForEvent("download"),
        ownerPage.getByTestId("export-md").click(),
      ]);
      check(
        `${prefix} browser owner export is unchanged while visitor downloads are disabled`,
        ownerExport.suggestedFilename().endsWith(".md"),
        ownerExport.suggestedFilename(),
      );
      await ownerPage.getByTestId("editor-more").click();
      const [ownerDownload] = await Promise.all([
        ownerPage.waitForEvent("download"),
        ownerPage.getByRole("menuitem", { name: "Download original" }).click(),
      ]);
      check(
        `${prefix} browser owner original download is unchanged while visitor downloads are disabled`,
        ownerDownload.suggestedFilename().length > 0,
        ownerDownload.suggestedFilename(),
      );
      await screenshot(ownerPage, "owner-unchanged");
    }
    await ownerContext.close();
  } finally {
    await browser.close().catch(() => undefined);
    untrack();
  }
}
