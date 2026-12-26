// Local browser regression for issues #24 (hosted owner administration) and
// #25 (account deletion and recovery).
//
// Important: the cache context is deliberately NEVER passed to
// `installHostedClerkRoutes` or `context.route(...)`. Playwright routing turns
// off Chromium's HTTP cache, which would hide stale cached thumbnails. Instead
// Chromium's own host resolver blocks all non-local DNS so there are no
// external calls while the real browser cache stays active.

import { mkdirSync } from "node:fs";
import path from "node:path";
import { installHostedClerkRoutes } from "./hosted-clerk-fixture.mjs";

const UNAVAILABLE = "This page is unavailable";

async function launchBrowser(lifecycle) {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({
    headless: true,
    args: [
      "--disable-dev-shm-usage",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
    ],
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

async function closeMenus(page) {
  for (let i = 0; i < 3; i++) {
    const item = page.getByRole("menuitem").first();
    if (!(await item.isVisible().catch(() => false))) break;
    await page.keyboard.press("Escape");
  }
}

async function probe(page, target) {
  return page.evaluate(async (url) => {
    const resp = await fetch(url, { credentials: "include", cache: "default" });
    const contentType = resp.headers.get("content-type") ?? "";
    const textual = /json|text|xml|javascript/i.test(contentType);
    const text = textual ? (await resp.text()).slice(0, 40_000) : "";
    const bytes = textual ? text.length : (await resp.arrayBuffer()).byteLength;
    return {
      status: resp.status,
      contentType,
      cacheControl: resp.headers.get("cache-control") ?? "",
      text,
      bytes,
    };
  }, target);
}

async function activeProbes(page, fx) {
  return {
    me: await probe(page, "/api/me"),
    workspaceThumb: await probe(page, fx.workspaceThumbUrl),
    share: await probe(page, fx.shareUrl),
    shareThumb: await probe(page, fx.shareThumbUrl),
    publicItem: await probe(page, fx.publicItemUrl),
    publicThumb: await probe(page, fx.publicThumbUrl),
    publicAttachment: await probe(page, fx.publicAttachmentUrl),
    publicDownload: await probe(page, fx.publicDownloadUrl),
  };
}

async function deniedProbes(page, fx) {
  return {
    me: await probe(page, "/api/me"),
    workspaceThumb: await probe(page, fx.workspaceThumbUrl),
    share: await probe(page, fx.shareUrl),
    shareThumb: await probe(page, fx.shareThumbUrl),
    publicItem: await probe(page, fx.publicItemUrl),
    publicThumb: await probe(page, fx.publicThumbUrl),
    publicAttachment: await probe(page, fx.publicAttachmentUrl),
    publicDownload: await probe(page, fx.publicDownloadUrl),
  };
}

function hasNoPersonalData(res, sentinels) {
  return sentinels.every((sentinel) => !res.text.includes(sentinel));
}

function isUsableStatus(status) {
  return Number.isInteger(status) && status >= 200 && status < 500;
}

function checkActiveProbes(label, results, fx, check, statuses) {
  const {
    me,
    workspaceThumb,
    share,
    shareThumb,
    publicItem,
    publicThumb,
    publicAttachment,
    publicDownload,
  } = results;
  for (const res of Object.values(results)) statuses.push(res.status);
  check(
    `[${label}] member workspace is authenticated`,
    me.status === 200 && me.text.includes(fx.member.username) && me.text.includes(fx.member.email),
    `status ${me.status}`,
  );
  check(
    `[${label}] same-URL workspace thumbnail reads with no-store`,
    workspaceThumb.status === 200 &&
      /no-store/i.test(workspaceThumb.cacheControl) &&
      workspaceThumb.text.includes(fx.thumbMarker),
    `status ${workspaceThumb.status}, cache ${workspaceThumb.cacheControl}`,
  );
  check(
    `[${label}] active Share link and thumbnail read`,
    share.status === 200 &&
      /no-store/i.test(share.cacheControl) &&
      share.text.includes(fx.sharedBody) &&
      shareThumb.status === 200 &&
      /no-store/i.test(shareThumb.cacheControl) &&
      shareThumb.text.includes(fx.thumbMarker),
    `share ${share.status}, thumb ${shareThumb.status}`,
  );
  check(
    `[${label}] public URL, media and note download read`,
    publicItem.status === 200 &&
      publicItem.text.includes(fx.noteBody) &&
      publicThumb.status === 200 &&
      /no-store/i.test(publicThumb.cacheControl) &&
      publicThumb.text.includes(fx.thumbMarker) &&
      publicAttachment.status === 200 &&
      publicAttachment.contentType.includes("image/png") &&
      publicAttachment.bytes === fx.pngBytes.length &&
      publicDownload.status === 200 &&
      publicDownload.text.includes(fx.noteBody),
    `item ${publicItem.status}, thumb ${publicThumb.status}, attachment ${publicAttachment.status}, download ${publicDownload.status}`,
  );
}

function checkDeniedProbes(label, results, fx, check, statuses) {
  const expected = {
    me: 401,
    workspaceThumb: 401,
    share: 404,
    shareThumb: 404,
    publicItem: 404,
    publicThumb: 404,
    publicAttachment: 404,
    publicDownload: 404,
  };
  for (const [name, res] of Object.entries(results)) {
    statuses.push(res.status);
    const ok =
      res.status === expected[name] &&
      hasNoPersonalData(res, fx.sentinels) &&
      !/(public|max-age)/i.test(res.cacheControl) &&
      (name === "share" || name === "shareThumb" ? /no-store/i.test(res.cacheControl) : true);
    check(
      `[${label}] ${name} denied with zero personal data`,
      ok,
      `status ${res.status}, expected ${expected[name]}, cache ${res.cacheControl}`,
    );
  }
}

function cacheHitsFor(servedFromCache, base, target) {
  const absolute = new URL(target, base).href;
  return [...servedFromCache].filter((url) => url === absolute).length;
}

async function checkPublicHtml(
  label,
  page,
  expectedStatus,
  fx,
  check,
  statuses,
  noJsServedFromCache,
) {
  const resp = await page.goto(fx.publicUrl, { waitUntil: "domcontentloaded" });
  const status = resp?.status() ?? 0;
  statuses.push(status);
  const html = await page.content();
  const cacheControl = resp?.headers()["cache-control"] ?? "";
  const clean = fx.sentinels.every((sentinel) => !html.includes(sentinel));
  check(
    `[${label}] public HTML status and revalidation`,
    status === expectedStatus && /must-revalidate/i.test(cacheControl),
    `status ${status}, expected ${expectedStatus}, cache ${cacheControl}`,
  );
  if (expectedStatus === 200) {
    check(
      `[${label}] public HTML still shows the Note`,
      html.includes(fx.noteBody) && html.includes(fx.publicName),
    );
  } else {
    check(
      `[${label}] unavailable public HTML hides all personal data`,
      html.includes(UNAVAILABLE) && clean && noJsServedFromCache.size === 0,
      `contains unavailable=${html.includes(UNAVAILABLE)}, clean=${clean}`,
    );
  }
}

export async function hostedLifecycleRegressionJourney(base, fx, fixture, opts) {
  const { check, shotsDir, redactor, lifecycle, request, hostedHeaders } = opts;
  mkdirSync(shotsDir, { recursive: true });
  const browser = await launchBrowser(lifecycle);
  const pageErrors = [];
  const statuses = [];
  let uiContext = null;
  let cacheContext = null;
  let noJsContext = null;
  let memberContext = null;

  try {
    // ── Un-intercepted context with Chromium's real HTTP cache ─────
    cacheContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await cacheContext.addCookies([
      {
        name: "__session",
        value: fixture.sessionToken(fx.member.clerkUserId),
        url: base,
        sameSite: "Lax",
      },
    ]);
    const cachePage = await cacheContext.newPage();
    attachErrors(cachePage, pageErrors, redactor);
    const cdp = await cacheContext.newCDPSession(cachePage);
    await cdp.send("Network.enable");
    const servedFromCache = new Set();
    const responseUrls = new Map();
    cdp.on("Network.requestWillBeSent", ({ requestId, request }) => {
      responseUrls.set(requestId, request.url);
    });
    cdp.on("Network.responseReceived", ({ requestId, response }) => {
      responseUrls.set(requestId, response.url);
    });
    cdp.on("Network.requestServedFromCache", ({ requestId }) => {
      const url = responseUrls.get(requestId);
      if (url) servedFromCache.add(url);
    });

    // Start on a local JSON document so no SPA/Clerk script ever loads here.
    const entry = await cachePage.goto(`${base}/api/me`);
    statuses.push(entry?.status() ?? 0);
    check(
      "[baseline] un-intercepted cache context signs in with synthetic cookie",
      entry?.status() === 200 && (await cachePage.content()).includes(fx.member.username),
      `status ${entry?.status()}`,
    );

    // Separate un-intercepted, JS-disabled context warms the SSR public URL.
    noJsContext = await browser.newContext({
      baseURL: base,
      javaScriptEnabled: false,
      viewport: { width: 1280, height: 800 },
    });
    const noJsPage = await noJsContext.newPage();
    const noJsCdp = await noJsContext.newCDPSession(noJsPage);
    await noJsCdp.send("Network.enable");
    const noJsServedFromCache = new Set();
    const noJsRequestUrls = new Map();
    noJsCdp.on("Network.requestWillBeSent", ({ requestId, request }) => {
      noJsRequestUrls.set(requestId, request.url);
    });
    noJsCdp.on("Network.requestServedFromCache", ({ requestId }) => {
      const url = noJsRequestUrls.get(requestId);
      // Static styles and icons may be cached independently of the protected Note.
      if (url === new URL(fx.publicUrl, base).href) noJsServedFromCache.add(url);
    });

    checkActiveProbes("active", await activeProbes(cachePage, fx), fx, check, statuses);
    await checkPublicHtml("active", noJsPage, 200, fx, check, statuses, noJsServedFromCache);
    check(
      "[baseline] cached URLs were not served from browser cache while active",
      cacheHitsFor(servedFromCache, base, fx.workspaceThumbUrl) === 0 &&
        cacheHitsFor(servedFromCache, base, fx.shareUrl) === 0,
      `cache hits ${servedFromCache.size}`,
    );

    // ── #24: owner suspends a member from Settings → Admin ─────────
    uiContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await installHostedClerkRoutes(uiContext, fixture);
    const ownerPage = await uiContext.newPage();
    attachErrors(ownerPage, pageErrors, redactor);
    await hostedSignIn(ownerPage, fixture, base, fx.owner.clerkUserId);
    await ownerPage.goto(`${base}/settings`);
    await ownerPage.locator("#admin").waitFor();
    const memberActions = ownerPage.getByRole("button", {
      name: `Actions for ${fx.member.username}`,
    });
    await memberActions.waitFor();
    check(
      "[owner] hosted admin shows member inventory without invites or promotion",
      (await ownerPage.getByText("Invites").count()) === 0 &&
        (await ownerPage.getByRole("button", { name: /Create & copy link/ }).count()) === 0 &&
        (await ownerPage
          .getByRole("button", { name: `Actions for ${fx.owner.username}` })
          .count()) === 1,
    );
    await memberActions.click();
    await ownerPage.getByRole("menuitem", { name: "Suspend" }).click();
    await ownerPage.getByText("Suspended", { exact: true }).waitFor();
    check("[owner] member is marked Suspended", true);

    checkDeniedProbes("suspended", await deniedProbes(cachePage, fx), fx, check, statuses);
    await checkPublicHtml("suspended", noJsPage, 404, fx, check, statuses, noJsServedFromCache);
    check(
      "[suspended] warmed thumbnail and Share link were not served from browser cache",
      cacheHitsFor(servedFromCache, base, fx.workspaceThumbUrl) === 0 &&
        cacheHitsFor(servedFromCache, base, fx.shareUrl) === 0,
      `cache hits ${servedFromCache.size}`,
    );

    // ── #24: owner restores the member ────────────────────────────
    await memberActions.click();
    await ownerPage.getByRole("menuitem", { name: "Restore access" }).click();
    await ownerPage.getByText("Suspended", { exact: true }).waitFor({ state: "detached" });
    check("[owner] member is restored", true);
    checkActiveProbes("restored", await activeProbes(cachePage, fx), fx, check, statuses);
    await checkPublicHtml("restored", noJsPage, 200, fx, check, statuses, noJsServedFromCache);

    // ── #24/#25: owner requests confirmed account deletion ─────────
    await memberActions.click();
    const ownerDelete = ownerPage.getByRole("menuitem", { name: "Delete account…" });
    await ownerDelete.waitFor();
    check(
      "[owner] immediate admin delete and role changes are not offered",
      (await ownerPage.getByRole("menuitem", { name: "Delete…" }).count()) === 0 &&
        (await ownerPage.getByRole("menuitem", { name: "Make admin" }).count()) === 0,
    );
    await ownerDelete.click();
    const confirm = ownerPage
      .getByRole("alertdialog")
      .filter({ hasText: `Schedule deletion for ${fx.member.username}?` });
    await confirm.waitFor();
    await confirm.getByRole("button", { name: "Request deletion" }).click();
    await ownerPage.getByText(`Deletion requested for ${fx.member.username}.`).waitFor();
    check("[owner] deletion was requested through confirmation", true);
    await failShot(ownerPage, shotsDir, "owner-admin-deletion");

    checkDeniedProbes("owner-deletion", await deniedProbes(cachePage, fx), fx, check, statuses);
    await checkPublicHtml(
      "owner-deletion",
      noJsPage,
      404,
      fx,
      check,
      statuses,
      noJsServedFromCache,
    );
    check(
      "[owner-deletion] warmed thumbnail and Share link were not served from browser cache",
      cacheHitsFor(servedFromCache, base, fx.workspaceThumbUrl) === 0 &&
        cacheHitsFor(servedFromCache, base, fx.shareUrl) === 0,
      `cache hits ${servedFromCache.size}`,
    );

    // Recover through the verified member's HTTP recovery endpoint.
    const ownerRecover = await request(base, "/api/me/deletion/recover", {
      method: "POST",
      headers: hostedHeaders(fx.member.clerkUserId),
    });
    statuses.push(ownerRecover.status);
    check(
      "[recovered] verified member recovers from Owner-requested deletion",
      ownerRecover.status === 200 && ownerRecover.json?.ok === true,
      `status ${ownerRecover.status}`,
    );
    checkActiveProbes("recovered", await activeProbes(cachePage, fx), fx, check, statuses);
    await checkPublicHtml("recovered", noJsPage, 200, fx, check, statuses, noJsServedFromCache);
    await closeMenus(ownerPage);
    await uiContext.close();
    uiContext = null;

    // ── #25: member self-service deletion and recovery in browser ──
    memberContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await installHostedClerkRoutes(memberContext, fixture);
    const memberPage = await memberContext.newPage();
    attachErrors(memberPage, pageErrors, redactor);
    await hostedSignIn(memberPage, fixture, base, fx.member.clerkUserId);
    await memberPage.goto(`${base}/settings`);
    await memberPage.getByRole("heading", { name: "Settings" }).waitFor();
    await memberPage.getByRole("button", { name: "Delete account…" }).click();
    await memberPage.getByRole("button", { name: "Confirm deletion" }).click();
    await memberPage.getByText("Deletion is pending.").waitFor();
    await memberPage.getByRole("link", { name: "Recover account" }).waitFor();
    check("[member] confirmed self-service deletion shows recovery window", true);

    checkDeniedProbes("member-deletion", await deniedProbes(cachePage, fx), fx, check, statuses);
    await checkPublicHtml(
      "member-deletion",
      noJsPage,
      404,
      fx,
      check,
      statuses,
      noJsServedFromCache,
    );
    await memberPage.goto(`${base}/settings`);
    await memberPage.waitForURL((url) => url.pathname === "/login");
    const lockedHtml = await memberPage.content();
    check(
      "[member-deletion] workspace settings redirect to login with no personal data",
      fx.sentinels.every((sentinel) => !lockedHtml.includes(sentinel)),
    );

    await memberPage.goto(`${base}/account-recovery`);
    await memberPage.getByRole("button", { name: "Recover account" }).waitFor();
    await memberPage.getByRole("button", { name: "Recover account" }).click();
    await memberPage.waitForURL((url) => url.pathname === "/dashboard");
    await memberPage.goto(`${base}/files`);
    await memberPage.getByText(fx.publicName).waitFor();
    check("[member] recovery restores the workspace in the browser", true);
    await failShot(memberPage, shotsDir, "member-recovered-workspace");

    checkActiveProbes("final", await activeProbes(cachePage, fx), fx, check, statuses);
    await checkPublicHtml("final", noJsPage, 200, fx, check, statuses, noJsServedFromCache);
    check(
      "[final] browser cache never served a stale denial or stale content",
      cacheHitsFor(servedFromCache, base, fx.workspaceThumbUrl) === 0 &&
        cacheHitsFor(servedFromCache, base, fx.shareUrl) === 0 &&
        cacheHitsFor(servedFromCache, base, fx.publicUrl) === 0,
      `cache hits ${servedFromCache.size}`,
    );
    check(
      "[regression] all HTTP statuses were usable (no 5xx)",
      statuses.length > 0 && statuses.every(isUsableStatus),
      `statuses ${statuses.join(",")}`,
    );
    check(
      "[regression] no page errors",
      pageErrors.length === 0,
      pageErrors.slice(0, 3).join(" | "),
    );
  } catch (error) {
    check(
      "[regression] browser journey completed without unexpected errors",
      false,
      redactor.error(error instanceof Error ? (error.stack ?? error.message) : error),
    );
  } finally {
    await cacheContext?.close().catch(() => undefined);
    await noJsContext?.close().catch(() => undefined);
    await uiContext?.close().catch(() => undefined);
    await memberContext?.close().catch(() => undefined);
  }
}
