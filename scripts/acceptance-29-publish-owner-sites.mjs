#!/usr/bin/env node
// biome-ignore-all lint/suspicious/noConsole: CLI script reports to stdout
// Issue #29 acceptance: Owner HTML sites and generic files.
//
// Self-contained local run (no root `.dev.vars`, no shared dev state):
//
//   node scripts/acceptance-29-publish-owner-sites.mjs
//   node scripts/acceptance-29-publish-owner-sites.mjs --http-only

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
import {
  HOSTED_OWNER_GITHUB_ID,
  installHostedClerkRoutes,
  startHostedClerkFixture,
} from "./lib/hosted-clerk-fixture.mjs";

const HTTP_ONLY = process.argv.includes("--http-only");
const UNAVAILABLE = "This page is unavailable";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAAmUlEQVR4nO3QMREAIBDAsNeAFrTg3wnIyECH7L3O2uf+bHSA1gAdoDVAB2gN0AFaA3SA1gAdoDVAB2gN0AFaA3SA1gAdoDVAB2gN0AFaA3SA1gAdoDVAB2gN0AHaA1PhsXiYBcCpAAAAAElFTkSuQmCC",
  "base64",
);

function multipart(files) {
  const boundary = "----notable29assets";
  const chunks = [];
  for (const file of files) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`,
      ),
    );
    chunks.push(Buffer.isBuffer(file.body) ? file.body : Buffer.from(file.body));
    chunks.push(Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    body: Buffer.concat(chunks),
  };
}

async function main() {
  const redactor = createRedactor();
  const lifecycle = createLifecycle();
  installSignalHandlers(lifecycle);
  const stopWatchdog = installWatchdog(900_000, lifecycle, { label: "ACCEPTANCE 29" });
  const checks = createChecks();
  const { check, summary } = checks;
  let clerkFixture = null;

  try {
    const workspace = createTempWorkspace("notable-29-");
    lifecycle.register(() => workspace.cleanup());
    let worker = null;
    lifecycle.register(() => worker?.stop());
    const persistDir = workspace.path("state");
    const assetsDir = workspace.path("assets");
    const envDir = workspace.path("env");
    const shotsDir = prepareOutputDir(process.env.ACCEPTANCE_29_SHOTS, "notable-29-shots");
    console.log(`Screenshots: ${shotsDir}`);

    const creds = syntheticCredentials("acceptance29");
    redactor.add(creds.sessionSecret);
    const sql = (command) => d1Query({ config: DEFAULT_CONFIG, persistDir, command, redactor });

    const hostedAccounts = [
      {
        clerkUserId: "user_owner",
        githubId: HOSTED_OWNER_GITHUB_ID,
        githubLogin: "satryaputra",
        imageUrl: "https://avatars.githubusercontent.test/u/9001",
      },
      {
        clerkUserId: "user_alice",
        githubId: "2501",
        githubLogin: "alice-sites",
        imageUrl: "https://avatars.githubusercontent.test/u/2501",
      },
    ];
    clerkFixture = await startHostedClerkFixture(hostedAccounts);
    lifecycle.register(() => clerkFixture?.stop());

    buildIsolatedAssets(assetsDir, { redactor, mode: "hosted" });
    migrateLocal({ config: DEFAULT_CONFIG, persistDir, redactor });

    const ts = Date.now();
    sql(
      `INSERT INTO users (id, email, password_hash, first_name, last_name, is_admin, disabled, created_at, updated_at, last_login_at) VALUES ('user-owner-29', 'owner@acceptance29.test', 'unusable-hosted-hash', 'Hosted', 'Owner', 1, 0, ${ts}, ${ts}, NULL)`,
    );
    sql(
      `INSERT INTO users (id, email, password_hash, first_name, last_name, is_admin, disabled, created_at, updated_at, last_login_at) VALUES ('user-alice-29', 'alice@acceptance29.test', 'unusable-hosted-hash', 'Alice', 'Sites', 0, 0, ${ts}, ${ts}, NULL)`,
    );
    sql(
      `INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at) VALUES ('user-owner-29', 'user_owner', '${HOSTED_OWNER_GITHUB_ID}', 'satryaputra', ${ts}, ${ts})`,
    );
    sql(
      `INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at) VALUES ('user-alice-29', 'user_alice', '2501', 'alice-sites', ${ts}, ${ts})`,
    );
    sql(
      `INSERT INTO hosted_reserved_names (name, user_id, created_at) VALUES ('satryaputra', 'user-owner-29', ${ts})`,
    );
    sql(
      `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('alice-sites', 'user-alice-29', NULL, ${ts})`,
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
        OWNER_GITHUB_ID: HOSTED_OWNER_GITHUB_ID,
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

    const ownerHeaders = {
      authorization: `Bearer ${clerkFixture.sessionToken("user_owner")}`,
      origin: worker.base,
    };
    const aliceHeaders = {
      authorization: `Bearer ${clerkFixture.sessionToken("user_alice")}`,
      origin: worker.base,
    };

    const site = await request(worker.base, "/api/files", {
      method: "POST",
      headers: ownerHeaders,
      json: { name: "Owner Launch", kind: "static-site" },
    });
    check("Owner can create an HTML site", site.status === 200, `status ${site.status}`);
    const siteId = site.json?.id;
    const assets = multipart([
      {
        name: "index.html",
        type: "text/html",
        body: `<!doctype html><html><head><link rel="stylesheet" href="css/site.css"><title>Owner Launch</title><script type="module" src="js/app.js"></script></head><body><h1>Owner Launch</h1><img src="img/dot.png" alt="dot"><p id="module-status"></p></body></html>`,
      },
      {
        name: "js/app.js",
        type: "text/javascript",
        body: `import { message } from "./message.js"; document.getElementById("module-status").textContent = message;`,
      },
      {
        name: "js/message.js",
        type: "text/javascript",
        body: `export const message = "Relative module loaded";`,
      },
      { name: "css/site.css", type: "text/css", body: "h1{color:rgb(18, 52, 86)}" },
      { name: "img/dot.png", type: "image/png", body: PNG },
    ]);
    const uploaded = await request(worker.base, `/api/files/${siteId}/assets`, {
      method: "POST",
      headers: { ...ownerHeaders, ...assets.headers },
      body: assets.body,
    });
    check(
      "Owner can upload nested site assets",
      uploaded.status === 200,
      `status ${uploaded.status}`,
    );

    const published = await request(worker.base, `/api/files/${siteId}/publication`, {
      method: "PUT",
      headers: ownerHeaders,
      json: { allowDownload: true },
    });
    check("Owner can publish an HTML site", published.status === 200, `status ${published.status}`);
    check(
      "published site uses a readable slug",
      published.json?.publication?.slug === "owner-launch",
      String(published.json?.publication?.slug ?? ""),
    );

    const opened = await request(worker.base, "/satryaputra/owner-launch");
    check("public site URL redirects into isolated rendering", opened.status === 302);
    const location = String(opened.headers.get("location") ?? "");
    check("isolated render path is signed", location.startsWith("/public-sites/"));
    const html = await request(worker.base, location);
    check(
      "isolated site serves the entry HTML",
      html.status === 200 && html.text.includes("Owner Launch"),
    );
    check("isolated site has no Notable banner", !html.text.includes("Try free"));
    check(
      "isolated site is sandboxed away from the workspace session",
      String(html.headers.get("content-security-policy") ?? "").includes("sandbox") &&
        !String(html.headers.get("content-security-policy") ?? "").includes("allow-same-origin"),
    );
    const prefix = location.replace(/index\.html$/, "");
    const css = await request(worker.base, `${prefix}css/site.css`);
    check("nested CSS asset loads", css.status === 200 && css.text.includes("rgb(18, 52, 86)"));
    const img = await request(worker.base, `${prefix}img/dot.png`);
    check("nested image asset loads", img.status === 200);

    const fileUpload = await request(worker.base, "/api/files/upload?name=preview.png", {
      method: "POST",
      headers: { ...ownerHeaders, "content-type": "image/png" },
      body: PNG,
    });
    check(
      "Owner can upload a generic file",
      fileUpload.status === 200,
      `status ${fileUpload.status}`,
    );
    const fileId = fileUpload.json?.id;
    const publishedFile = await request(worker.base, `/api/files/${fileId}/publication`, {
      method: "PUT",
      headers: ownerHeaders,
      json: { allowDownload: true },
    });
    check("Owner can publish a generic file", publishedFile.status === 200);
    const preview = await request(worker.base, "/satryaputra/preview-png");
    check("generic file public page is readable", preview.status === 200);
    check(
      "generic file page exposes the public preview address",
      preview.text.includes("/api/public/satryaputra/files/preview-png/raw"),
    );
    const raw = await request(worker.base, "/api/public/satryaputra/files/preview-png/raw");
    check("generic file preview bytes are served", raw.status === 200);
    const downloadOn = await request(
      worker.base,
      "/api/public/satryaputra/files/preview-png/download",
    );
    check("generic file download succeeds while allowed", downloadOn.status === 200);
    await request(worker.base, `/api/files/${fileId}/publication`, {
      method: "PATCH",
      headers: ownerHeaders,
      json: { allowDownload: false },
    });
    const downloadOff = await request(
      worker.base,
      "/api/public/satryaputra/files/preview-png/download",
    );
    check(
      "generic file download is refused after the setting is turned off",
      downloadOff.status === 403,
    );
    const stillPreview = await request(
      worker.base,
      "/api/public/satryaputra/files/preview-png/raw",
    );
    check("generic file preview remains usable with downloads off", stillPreview.status === 200);
    await request(worker.base, `/api/files/${fileId}/publication`, {
      method: "PATCH",
      headers: ownerHeaders,
      json: { allowDownload: true },
    });

    const memberSite = await request(worker.base, "/api/files", {
      method: "POST",
      headers: aliceHeaders,
      json: { name: "Member site", kind: "static-site" },
    });
    check("regular member cannot create an HTML site", memberSite.status === 403);

    if (!HTTP_ONLY) {
      await browserJourney(worker.base, {
        check,
        shotsDir,
        redactor,
        lifecycle,
        clerkFixture,
        sql,
        siteId,
      });
    }

    const warmed = await request(worker.base, location);
    check("site asset is reachable before withdrawal", warmed.status === 200);
    await request(worker.base, `/api/files/${siteId}/publication`, {
      method: "DELETE",
      headers: ownerHeaders,
    });
    const withdrawnPage = await request(worker.base, "/satryaputra/owner-launch");
    check("withdrawn site URL returns generic 404", withdrawnPage.status === 404);
    check("withdrawn site URL uses the unavailable page", withdrawnPage.text.includes(UNAVAILABLE));
    const withdrawnAsset = await request(worker.base, location);
    check("saved site asset address stops working after withdrawal", withdrawnAsset.status === 404);
  } catch (error) {
    check("acceptance-29 script completed without unexpected errors", false, redactor.error(error));
  } finally {
    stopWatchdog();
    await lifecycle.run();
  }

  const total = summary();
  console.log("");
  console.log(`Acceptance 29 checks: ${total.passed}/${total.total} passed`);
  if (total.failed.length) {
    console.log("Failures:");
    for (const failure of total.failed) {
      console.log(`- ${failure.name} (${redactor.text(failure.detail)})`);
    }
    process.exitCode = 1;
  }
}

async function browserJourney(base, opts) {
  const { check, shotsDir, redactor, lifecycle, clerkFixture, sql, siteId } = opts;
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({
    headless: true,
    args: ["--disable-dev-shm-usage"],
  });
  lifecycle.register(() => browser.close().catch(() => undefined));
  try {
    const ownerContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await installHostedClerkRoutes(ownerContext, clerkFixture);
    const ownerPage = await ownerContext.newPage();
    ownerPage.setDefaultTimeout(20_000);
    clerkFixture.setCurrentUser("user_owner");
    await ownerPage.goto(`${base}/login`);
    await ownerPage.getByRole("button", { name: "Continue with GitHub" }).click();
    await ownerPage.waitForURL((url) => url.pathname === "/dashboard");
    await ownerPage.goto(`${base}/f/${siteId}`);
    await ownerPage.getByRole("button", { name: "Share" }).click();
    const publicChoice = ownerPage.getByRole("button", { name: "Anyone can read this item." });
    await publicChoice.waitFor();
    check("Owner Share dialog offers Public for an HTML site", await publicChoice.isVisible());
    await ownerPage.screenshot({ path: `${shotsDir}/owner-share.png`, fullPage: true });
    await ownerPage.goto(`${base}/satryaputra/owner-launch`);
    await ownerPage.getByRole("heading", { name: "Owner Launch" }).waitFor();
    await ownerPage.getByText("Relative module loaded").waitFor();
    check("relative module scripts run on the isolated site", true);
    const isolation = await ownerPage.evaluate(async () => {
      let storageBlocked = false;
      try {
        void window.localStorage.length;
        void document.cookie;
      } catch {
        storageBlocked = true;
      }
      let sessionReadable = false;
      try {
        const response = await fetch("/api/me", { credentials: "include" });
        sessionReadable = response.ok;
      } catch {
        // The opaque origin cannot read the workspace response.
      }
      return { storageBlocked, sessionReadable, origin: window.origin };
    });
    check(
      "site opened by the signed-in Owner cannot access workspace storage or session",
      isolation.storageBlocked && !isolation.sessionReadable && isolation.origin === "null",
      JSON.stringify(isolation),
    );
    await ownerContext.close();

    const guest = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await guest.newPage();
    page.setDefaultTimeout(20_000);
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(redactor.error(error)));
    await page.goto(`${base}/satryaputra`);
    await page.getByRole("link", { name: "Owner Launch" }).click();
    await page.waitForURL((url) => url.pathname.startsWith("/public-sites/"));
    check(
      "profile opens the HTML site in the isolated context",
      page.url().includes("/public-sites/"),
    );
    await page.getByRole("heading", { name: "Owner Launch" }).waitFor();
    const color = await page.locator("h1").evaluate((el) => getComputedStyle(el).color);
    check("nested stylesheet applies on the published site", color === "rgb(18, 52, 86)", color);
    const body = await page.locator("body").innerText();
    check(
      "published site shows no workspace controls",
      !body.includes("Dashboard") && !body.includes("Try free"),
    );
    const cookies = await page.evaluate(async () => {
      try {
        const resp = await fetch("/api/me", { credentials: "include" });
        return { status: resp.status, body: await resp.text() };
      } catch (error) {
        return { status: 0, body: String(error) };
      }
    });
    check(
      "site content cannot read the workspace session",
      cookies.status !== 200,
      `status ${cookies.status}`,
    );
    await page.screenshot({ path: `${shotsDir}/site.png`, fullPage: true });

    await page.goto(`${base}/satryaputra/preview-png`);
    await page.getByRole("heading", { name: "preview.png" }).waitFor();
    const previewImage = page.locator("[data-testid='file-viewer-image'] img");
    await previewImage.waitFor();
    check("generic file preview is visible", await previewImage.isVisible());
    const previewBox = await page.locator("[data-testid='file-viewer-image']").boundingBox();
    check(
      "generic file preview has enough height to read the file",
      (previewBox?.height ?? 0) >= 500,
      `height ${previewBox?.height ?? 0}`,
    );
    check(
      "generic file preview offers Download while allowed",
      await page.getByRole("button", { name: "Download" }).isVisible(),
    );
    await page.screenshot({ path: `${shotsDir}/file.png`, fullPage: true });

    await page.route("**/api/public/satryaputra/owner-launch/render-session", (route) =>
      route.fulfill({ status: 404, contentType: "application/json", body: "{}" }),
    );
    await page.goto(`${base}/satryaputra`);
    await page.getByRole("link", { name: "Owner Launch" }).click();
    await page.getByRole("heading", { name: UNAVAILABLE }).waitFor();
    check("unavailable site opened from the profile shows the unavailable page", true);
    await page.unroute("**/api/public/satryaputra/owner-launch/render-session");

    sql(`UPDATE files SET deleted_at = ${Date.now()} WHERE id = '${siteId}'`);
    await page.goto(`${base}/satryaputra/owner-launch`);
    await page.getByText(UNAVAILABLE).waitFor();
    check(
      "warmed reader cannot keep a trashed HTML site",
      (await page.locator("body").innerText()).includes(UNAVAILABLE),
    );
    sql(`UPDATE files SET deleted_at = NULL WHERE id = '${siteId}'`);

    check("browser journey raised no page errors", pageErrors.length === 0, pageErrors.join("; "));
    await guest.close();
  } catch (error) {
    check("browser journey completed", false, redactor.error(error));
  }
}

await main();
