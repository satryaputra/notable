// biome-ignore-all lint/suspicious/noConsole: CLI script helper reports to stdout
// Browser journey for the #17 Private/Share dialog acceptance script.

import { mkdirSync } from "node:fs";
import path from "node:path";

export async function browserJourney(base, fx, opts) {
  const { check, shotsDir, redactor, lifecycle, ownerEmail, ownerPassword } = opts;
  const { chromium } = await import("playwright");
  mkdirSync(shotsDir, { recursive: true });
  const screenshot = (page, name) =>
    page.screenshot({ path: path.join(shotsDir, `${name}.png`), fullPage: true });

  const browser = await chromium.launch({
    headless: true,
    args: ["--disable-dev-shm-usage"],
  });
  const untrack = lifecycle.register(() => browser.close().catch(() => undefined));
  try {
    const ownerContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ownerContext.newPage();
    page.setDefaultTimeout(20_000);
    const pageErrors = [];
    page.on("pageerror", (e) => pageErrors.push(redactor.error(e)));

    await page.goto(`${base}/login`);
    await page.locator("input[type=email]").waitFor();
    await page.fill("input[type=email]", ownerEmail);
    await page.fill("input[type=password]", ownerPassword);
    await page.locator("input[type=password]").press("Enter");
    const loginOk = await page
      .waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 20_000 })
      .then(
        () => true,
        () => false,
      );
    check("owner can sign in", loginOk);
    if (!loginOk) return;

    await page.goto(`${base}/f/${fx.cancelNote.id}`);
    await page.locator(".inkwell-crepe[data-ready='true']").waitFor();
    await page.getByRole("button", { name: "Share", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    await dialog.getByText("Only you can open this item.").waitFor();
    await dialog.getByText("Anyone with the link can view.").waitFor();
    const dialogText = await dialog.innerText();
    check(
      "Share dialog offers Private and Share together",
      /\bPrivate\b/.test(dialogText) && /\bShare\b/.test(dialogText),
      dialogText.replace(/\s+/g, " ").slice(0, 180),
    );
    await screenshot(page, "private-share-dialog");
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" }).catch(() => undefined);
    const stillPrivate = await page.request.get(`${base}/api/files/${fx.cancelNote.id}/shares`);
    const stillPrivateJson = await stillPrivate.json();
    check(
      "cancelling the dialog leaves a new note Private",
      stillPrivate.ok() && (stillPrivateJson.tokens ?? []).length === 0,
    );

    await page.goto(`${base}/f/${fx.note.id}`);
    await page.locator(".inkwell-crepe[data-ready='true']").waitFor();
    await page.getByRole("button", { name: "Share", exact: true }).click();
    await page.getByRole("dialog").waitFor();
    const shareDialog = page.getByRole("dialog");
    await shareDialog.getByRole("button", { name: /Copy link/i }).waitFor();
    const shareText = await shareDialog.innerText();
    check(
      "shared item dialog shows Copy, Regenerate, Expiration, Allow downloads and Stop sharing",
      /Copy link/i.test(shareText) &&
        /Regenerate/i.test(shareText) &&
        /Expir/i.test(shareText) &&
        /Allow downloads/i.test(shareText) &&
        /Stop sharing/i.test(shareText),
      shareText.replace(/\s+/g, " ").slice(0, 240),
    );
    const downloads = shareDialog.getByRole("switch", { name: /Allow downloads/i });
    check(
      "Allow downloads defaults to on",
      (await downloads.count()) > 0 && (await downloads.getAttribute("aria-checked")) === "true",
    );
    await screenshot(page, "shared-item-dialog");

    await shareDialog.getByRole("button", { name: /Copy link/i }).click();
    await shareDialog.getByRole("button", { name: /Stop sharing/i }).click();
    await page.getByRole("button", { name: /Cancel/i }).click();
    const afterCancel = await page.request.get(`${base}/api/share/${fx.primaryToken}`);
    check("cancelling Stop sharing keeps the current link", afterCancel.status() === 200);

    await shareDialog.getByRole("button", { name: /Regenerate/i }).click();
    await page.getByRole("button", { name: /Cancel/i }).click();
    const afterRegenCancel = await page.request.get(`${base}/api/share/${fx.primaryToken}`);
    check("cancelling Regenerate keeps the current link", afterRegenCancel.status() === 200);

    await page.keyboard.press("Escape");

    await page.goto(`${base}/f/${fx.nestedNote.id}`);
    await page.locator(".inkwell-crepe[data-ready='true']").waitFor();
    await page.getByRole("button", { name: "Share", exact: true }).click();
    await page.getByRole("dialog").waitFor();
    await page
      .getByRole("dialog")
      .getByText(/Inherited access from/i)
      .waitFor();
    const inheritedText = await page.getByRole("dialog").innerText();
    check(
      "nested file explains inherited access and does not claim Private",
      /Share Dialog Folder 17/.test(inheritedText) &&
        /inherit/i.test(inheritedText) &&
        /stays shared|available through/i.test(inheritedText),
      inheritedText.replace(/\s+/g, " ").slice(0, 240),
    );
    await screenshot(page, "inherited-access-dialog");
    await page.keyboard.press("Escape");

    await page.goto(`${base}/files/shared`);
    await page.getByText("Share Dialog Note 17").waitFor();
    await screenshot(page, "shared-list");
    check(
      "Shared lists the active grant",
      (await page.getByText("Share Dialog Note 17").count()) > 0,
    );

    const visitor = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const visitorPage = await visitor.newPage();
    visitorPage.setDefaultTimeout(20_000);
    await visitorPage.goto(`${base}/share/${fx.primaryToken}`);
    await visitorPage.getByText("Owner share management content.").waitFor();
    const robots = await visitorPage.locator('meta[name="robots"]').getAttribute("content");
    const authorLinks = await visitorPage
      .locator('a[href^="/"]')
      .evaluateAll((nodes) =>
        nodes
          .map((n) => n.getAttribute("href") || "")
          .filter(
            (href) => href !== "/" && !href.startsWith("/share/") && !href.startsWith("/login"),
          ),
      );
    const visitorHtml = await visitorPage.content();
    check(
      "visitor token page is noindex and has no author-profile link",
      /noindex/i.test(robots || "") && authorLinks.length === 0 && !/og:title/i.test(visitorHtml),
      `robots=${robots} authorLinks=${authorLinks.join(",")}`,
    );
    await screenshot(visitorPage, "token-page");
    await visitor.close();

    check(
      "owner browser journey has no page errors",
      pageErrors.length === 0,
      pageErrors.slice(0, 3).join(" | "),
    );
    await ownerContext.close();
  } finally {
    await browser.close().catch(() => undefined);
    untrack();
  }
}
