#!/usr/bin/env node
// biome-ignore-all lint/suspicious/noConsole: CLI script reports to stdout
// Issue #26 review revisions: Cloudflare D Grid and List on desktop and mobile.
//
// Local-only run (no remote writes):
//   node scripts/acceptance-26-public-profile.mjs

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
import { installHostedClerkRoutes, startHostedClerkFixture } from "./lib/hosted-clerk-fixture.mjs";

const OWNER_GITHUB_ID = "9302";

async function main() {
  const redactor = createRedactor();
  const lifecycle = createLifecycle();
  installSignalHandlers(lifecycle);
  const stopWatchdog = installWatchdog(900_000, lifecycle, { label: "ACCEPTANCE 26" });
  const { check, summary } = createChecks();

  try {
    const workspace = createTempWorkspace("notable-26-");
    lifecycle.register(() => workspace.cleanup());
    let worker = null;
    lifecycle.register(() => worker?.stop());
    const persistDir = workspace.path("state");
    const assetsDir = workspace.path("assets");
    const envDir = workspace.path("env");
    let clerkFixture = null;
    lifecycle.register(() => clerkFixture?.stop());
    const shotsDir = prepareOutputDir(process.env.ACCEPTANCE_26_SHOTS, "notable-26-shots");
    console.log(`Screenshots: ${shotsDir}`);

    const creds = syntheticCredentials("acceptance26");
    redactor.add(creds.sessionSecret);
    const sql = (command) => d1Query({ config: DEFAULT_CONFIG, persistDir, command, redactor });

    buildIsolatedAssets(assetsDir, { redactor, mode: "hosted" });
    migrateLocal({ config: DEFAULT_CONFIG, persistDir, redactor });

    const ts = Date.now();
    sql(
      `INSERT INTO users (id, email, password_hash, first_name, last_name, is_admin, disabled, created_at, updated_at, last_login_at) VALUES ('user-owner-26', 'owner@acceptance26.test', 'unusable-hosted-hash', 'Satrya', 'Putra', 1, 0, ${ts}, ${ts}, NULL)`,
    );
    sql(
      `INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at) VALUES ('user-owner-26', 'user_owner_26', '${OWNER_GITHUB_ID}', 'satryaputra', ${ts}, ${ts})`,
    );
    sql(
      `INSERT INTO hosted_reserved_names (name, user_id, created_at) VALUES ('satryaputra', 'user-owner-26', ${ts})`,
    );
    sql(
      `INSERT INTO folders (id, owner, parent_id, name, created_at, updated_at, deleted_at, trashed_via, starred_at, icon, color, description, status, pinned_at) VALUES ('folder-checkout-26', 'user-owner-26', NULL, 'Checkout service', ${ts}, ${ts}, NULL, NULL, NULL, 'server', 'violet', NULL, NULL, NULL)`,
    );
    sql(
      `INSERT INTO folders (id, owner, parent_id, name, created_at, updated_at, deleted_at, trashed_via, starred_at, icon, color, description, status, pinned_at) VALUES ('folder-runbooks-26', 'user-owner-26', NULL, 'Incident runbooks', ${ts}, ${ts}, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`,
    );

    const rootFiles = [
      ["note-receipt-26", "Receipt runbook", "notes", 503, "receipt-runbook"],
      ["diagram-pipeline-26", "Order event pipeline", "drawio", 3072, "order-event-pipeline"],
      ["board-sketches-26", "Checkout sketches", "excalidraw", 10240, "checkout-sketches"],
      ["site-retry-26", "Retry schedule", "static-site", 1024, "retry-schedule"],
    ];
    const nestedFiles = [
      ["note-deploy-26", "Deploy checklist", "folder-checkout-26"],
      ["note-rollback-26", "Rollback plan", "folder-checkout-26"],
      ["note-oncall-26", "On-call contacts", "folder-checkout-26"],
      ["note-receipt-incident-26", "Receipt incident", "folder-runbooks-26"],
      ["note-payment-retry-26", "Payment retry", "folder-runbooks-26"],
    ];
    for (const [id, name, kind, size, slug] of rootFiles) {
      sql(
        `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES ('${id}', 'user-owner-26', NULL, '${name}', '${kind}', 1, ${size}, NULL, 0, 0, ${ts}, ${ts}, NULL, NULL, NULL)`,
      );
      sql(
        `INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, allow_download, source, public_pin, public_position, created_at, updated_at) VALUES ('pub-${id}', 'user-owner-26', 'file', '${id}', '${slug}', 1, 'direct', NULL, NULL, ${ts}, ${ts})`,
      );
    }
    for (const [id, name, folderId] of nestedFiles) {
      sql(
        `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES ('${id}', 'user-owner-26', '${folderId}', '${name}', 'notes', 1, 320, NULL, 0, 0, ${ts}, ${ts}, NULL, NULL, NULL)`,
      );
      sql(
        `INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, allow_download, source, public_pin, public_position, created_at, updated_at) VALUES ('pub-${id}', 'user-owner-26', 'file', '${id}', '${id}', 1, 'inherited', NULL, NULL, ${ts}, ${ts})`,
      );
    }
    for (const [id, slug] of [
      ["pub-folder-checkout-26", "checkout-service"],
      ["pub-folder-runbooks-26", "incident-runbooks"],
    ]) {
      const targetId = id.includes("checkout") ? "folder-checkout-26" : "folder-runbooks-26";
      sql(
        `INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, allow_download, source, public_pin, public_position, created_at, updated_at) VALUES ('${id}', 'user-owner-26', 'folder', '${targetId}', '${slug}', 1, 'direct', NULL, NULL, ${ts}, ${ts})`,
      );
    }

    clerkFixture = await startHostedClerkFixture([
      {
        clerkUserId: "user_owner_26",
        githubId: OWNER_GITHUB_ID,
        githubLogin: "satryaputra",
        imageUrl: "https://avatars.githubusercontent.test/u/9302",
      },
    ]);
    worker = await startLocalWorker({
      config: DEFAULT_CONFIG,
      persistDir,
      assetsDir,
      envDir,
      envVars: (port) => ({
        DEPLOYMENT_MODE: "hosted",
        HOSTED_DOMAIN: `http://localhost:${port}`,
        REGISTRATION_ENABLED: "false",
        OWNER_GITHUB_ID,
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

    const profile = await request(worker.base, "/api/public");
    const items = profile.json?.items ?? [];
    check(
      "profile seeds two folders and four published files",
      profile.status === 200 &&
        items.filter((item) => item.type === "folder").length === 2 &&
        items.filter((item) => item.type === "file").length === 4,
      `status ${profile.status}: ${JSON.stringify(items.map((item) => item.name))}`,
    );

    const ssr = await request(worker.base, "/");
    check(
      "server-rendered profile carries the Cloudflare D banner and metadata",
      ssr.status === 200 &&
        ssr.text.includes("Try free") &&
        ssr.text.includes('class="btn btn-ink"') &&
        ssr.text.includes('<link rel="canonical"') &&
        ssr.text.includes('property="og:title"') &&
        ssr.text.includes('aria-label="Grid view" aria-current="page"') &&
        !ssr.text.includes("Dashboard"),
      `status ${ssr.status}`,
    );

    const { chromium } = await import("playwright");
    const browser = await chromium.launch({
      headless: true,
      args: ["--disable-dev-shm-usage"],
    });
    lifecycle.register(() => browser.close().catch(() => undefined));

    async function openProfile(viewport, suffix = "", signedIn = false) {
      const context = await browser.newContext({ viewport });
      lifecycle.register(() => context.close().catch(() => undefined));
      await installHostedClerkRoutes(context, clerkFixture);
      if (signedIn) {
        await context.addCookies([
          {
            name: "__session",
            value: clerkFixture.sessionToken("user_owner_26"),
            url: worker.base,
          },
        ]);
        await context.route(`${clerkFixture.controlUrl}/control/session`, async (route) => {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            headers: { "access-control-allow-origin": "*" },
            body: JSON.stringify({
              signedIn: true,
              clerkUserId: "user_owner_26",
              token: clerkFixture.sessionToken("user_owner_26"),
            }),
          });
        });
      }
      const page = await context.newPage();
      page.setDefaultTimeout(20_000);
      await page.goto(`${worker.base}/${suffix}`);
      await page.getByRole("heading", { name: "satryaputra's public files" }).waitFor();
      await page.locator('button[aria-label="Grid view"]').waitFor();
      return { context, page };
    }

    async function wordmarkClearance(page) {
      const mark = await page.locator('svg[aria-label="Cloudflare"]').boundingBox();
      const dash = await page.locator("#architecture svg rect[stroke-dasharray]").boundingBox();
      const gap = mark && dash ? dash.y - (mark.y + mark.height) : null;
      const aligned = mark && dash && Math.abs(mark.x - dash.x) <= 2;
      return {
        mark,
        dash,
        gap,
        valid: Boolean(aligned && gap !== null && Math.abs(gap - 8) <= 0.5),
      };
    }

    // ─── Desktop 1600 × 900 ───────────────────────────────────────────
    const desktop = await openProfile({ width: 1600, height: 900 });
    const desktopPage = desktop.page;
    const hero = desktopPage.locator("main section").first();
    const heroBox = await hero.boundingBox();
    check(
      "desktop content is centered at 1056px",
      Boolean(heroBox) && Math.round(heroBox.width) === 1056 && Math.round(heroBox.x) === 272,
      JSON.stringify(heroBox),
    );
    check(
      "desktop hero is 286px tall",
      Boolean(heroBox) && Math.round(heroBox.height) === 286,
      JSON.stringify(heroBox),
    );

    const tryFree = desktopPage.locator("a[href='/login']", { hasText: "Try free" });
    const tryColor = await tryFree.evaluate((el) => getComputedStyle(el).color);
    check("Try free has a high-contrast white label", tryColor === "rgb(255, 255, 255)", tryColor);
    const selfHosted = desktopPage.locator("a[href='https://github.com/satryaputra/notable']");
    const viewArchitecture = desktopPage.locator("a[href='#architecture']");
    check(
      "only Try free and Self hosted remain in the hero actions",
      (await tryFree.count()) === 1 &&
        (await selfHosted.innerText()) === "Self hosted" &&
        (await viewArchitecture.count()) === 0 &&
        (await desktopPage.getByText("View architecture").count()) === 0,
    );
    await tryFree.click();
    await desktopPage.waitForURL("**/login");
    check("Try free opens the sign-in flow", desktopPage.url().endsWith("/login"));
    await desktopPage.goBack();
    await desktopPage.getByRole("heading", { name: "satryaputra's public files" }).waitFor();

    const desktopWordmark = await wordmarkClearance(desktopPage);
    check(
      "desktop Cloudflare wordmark sits above the dashed outline with clearance",
      desktopWordmark.valid,
      JSON.stringify(desktopWordmark),
    );

    const diagram = desktopPage.locator("#architecture svg:has(rect[stroke-dasharray])").first();
    const connectors = diagram.locator("path");
    const connectorCount = await connectors.count();
    const diagramBox = await diagram.boundingBox();
    const connectorBoxes = await connectors.evaluateAll((nodes) =>
      nodes.map((node) => {
        const box = node.getBoundingClientRect();
        return { x: box.x, y: box.y, width: box.width, height: box.height };
      }),
    );
    check(
      "desktop diagram arrows are visible and unclipped",
      connectorCount >= 2 &&
        Boolean(diagramBox) &&
        connectorBoxes.every(
          (box) =>
            box.width > 0 &&
            box.height > 0 &&
            box.x >= heroBox.x &&
            box.x + box.width <= heroBox.x + heroBox.width,
        ),
      JSON.stringify({ connectorCount, diagramBox, connectorBoxes }),
    );

    const gridToggle = desktopPage.getByRole("button", { name: "Grid view" });
    const listToggle = desktopPage.getByRole("button", { name: "List view" });
    check(
      "Grid toggle starts active",
      (await gridToggle.getAttribute("aria-pressed")) === "true" &&
        (await listToggle.getAttribute("aria-pressed")) === "false",
    );
    const fileCards = await desktopPage
      .locator(
        'main a[href*="/receipt-runbook"], main a[href*="/order-event-pipeline"], main a[href*="/checkout-sketches"], main a[href*="/retry-schedule"]',
      )
      .evaluateAll((nodes) =>
        nodes.map((node) => {
          const box = node.getBoundingClientRect();
          return { x: box.x, y: box.y, width: box.width, height: box.height };
        }),
      );
    check(
      "desktop Grid has four file preview columns",
      fileCards.length === 4 &&
        new Set(fileCards.map((box) => Math.round(box.x))).size === 4 &&
        new Set(fileCards.map((box) => Math.round(box.y))).size === 1,
      JSON.stringify(fileCards),
    );
    await desktopPage.screenshot({ path: `${shotsDir}/desktop-grid.png`, fullPage: true });

    await listToggle.click();
    await desktopPage.waitForURL("**/?view=list");
    await desktopPage.waitForFunction(
      () =>
        document.querySelector('button[aria-label="List view"]')?.getAttribute("aria-pressed") ===
        "true",
    );
    check(
      "List toggle becomes active",
      (await listToggle.getAttribute("aria-pressed")) === "true" &&
        (await gridToggle.getAttribute("aria-pressed")) === "false",
    );
    const listHeader = desktopPage.locator("thead tr");
    const headerBox = await listHeader.boundingBox();
    const headerBg = await listHeader.evaluate((el) => getComputedStyle(el).backgroundColor);
    check(
      "List header is 40px and shaded",
      Boolean(headerBox) &&
        Math.round(headerBox.height) === 40 &&
        headerBg === "rgb(248, 248, 248)",
      JSON.stringify({ headerBox, headerBg }),
    );
    const listRows = await desktopPage.locator("tbody tr").evaluateAll((nodes) =>
      nodes.map((node) => {
        const box = node.getBoundingClientRect();
        const icon = node.querySelector("td:first-child a > *");
        const iconBox = icon?.getBoundingClientRect();
        return {
          height: box.height,
          iconWidth: iconBox?.width ?? 0,
          iconHeight: iconBox?.height ?? 0,
        };
      }),
    );
    check(
      "List has 48px inset rows with 24px type icons",
      listRows.length === 6 &&
        listRows.every(
          (row) =>
            Math.round(row.height) === 48 &&
            Math.round(row.iconWidth) === 24 &&
            Math.round(row.iconHeight) === 24,
        ),
      JSON.stringify(listRows),
    );
    // Doop 07 List places Modified and Size 208px and 92px from the right edge.
    const trailing = await desktopPage.locator("table").evaluate((table) => {
      const right = table.getBoundingClientRect().right;
      return Array.from(table.rows, (row) =>
        Array.from(row.cells, (cell) => ({
          offset: Math.round(right - cell.getBoundingClientRect().left),
          align: getComputedStyle(cell).textAlign,
        })),
      );
    });
    check(
      "Modified and Size headers and values line up with the List design",
      (await listHeader.locator("th").allTextContents()).join("|") === "Name|Modified|Size" &&
        trailing.length === 7 &&
        trailing.every(
          (row) =>
            row.length === 3 &&
            row[1].align === "left" &&
            row[2].align === "left" &&
            Math.abs(row[1].offset - 208) <= 1 &&
            Math.abs(row[2].offset - 92) <= 1,
        ),
      JSON.stringify(trailing),
    );
    await desktopPage.screenshot({ path: `${shotsDir}/desktop-list.png`, fullPage: true });
    await desktop.context.close();

    // ─── Mobile 390 × 844 ─────────────────────────────────────────────
    const mobile = await openProfile({ width: 390, height: 844 });
    const mobilePage = mobile.page;
    const mobileHero = await mobileHeroBox(mobilePage);
    const mobileArrows = await mobilePage
      .locator("#architecture svg:has(rect[stroke-dasharray])")
      .first()
      .locator("path")
      .evaluateAll((nodes) =>
        nodes.map((node) => {
          const box = node.getBoundingClientRect();
          return { x: box.x, y: box.y, width: box.width, height: box.height };
        }),
      );
    check(
      "mobile diagram arrows scale inside the viewport without clipping",
      mobileArrows.length >= 2 &&
        mobileArrows.every(
          (box) =>
            box.width > 0 &&
            box.x >= 0 &&
            box.x + box.width <= 390 &&
            box.y >= mobileHero.y &&
            box.y + box.height <= mobileHero.y + mobileHero.height,
        ),
      JSON.stringify({ mobileHero, mobileArrows }),
    );
    const mobileWordmark = await wordmarkClearance(mobilePage);
    check(
      "mobile Cloudflare wordmark clears the dashed outline",
      mobileWordmark.valid,
      JSON.stringify(mobileWordmark),
    );
    check(
      "mobile Grid shows folders and file previews in one column",
      (await mobilePage.getByRole("link", { name: /Checkout service/ }).isVisible()) &&
        (await mobilePage.getByRole("link", { name: /Receipt runbook/ }).isVisible()),
    );
    await mobilePage.screenshot({ path: `${shotsDir}/mobile-visitor-grid.png`, fullPage: true });

    await mobilePage.getByRole("button", { name: "List view" }).click();
    await mobilePage.waitForURL("**/?view=list");
    await mobilePage.waitForFunction(
      () =>
        document.querySelector('button[aria-label="List view"]')?.getAttribute("aria-pressed") ===
        "true",
    );
    check(
      "mobile List keeps the active toggle and Modified column",
      (await mobilePage.getByRole("button", { name: "List view" }).getAttribute("aria-pressed")) ===
        "true" && (await mobilePage.getByRole("columnheader", { name: "Modified" }).count()) === 1,
    );
    await mobilePage.screenshot({ path: `${shotsDir}/mobile-visitor-list.png`, fullPage: true });
    await mobile.context.close();

    // ─── Mobile heading wrapping and owner/visitor controls ─────────────
    for (const width of [320, 360, 390, 430]) {
      const sized = await openProfile({ width, height: 844 });
      const geometry = await measureMobileHeader(sized.page);
      check(
        `${width}px heading wraps in at most two lines without clipping`,
        geometry.heading.height <= 57 &&
          geometry.suffix.height <= 29 &&
          geometry.scrollWidth <= geometry.viewportWidth,
        JSON.stringify(geometry),
      );
      check(
        `${width}px visitor sees just the switch at the left edge`,
        Math.abs(geometry.toggle.x - geometry.who.x) <= 1 && geometry.edit === null,
        JSON.stringify(geometry),
      );
      if (width === 390)
        await sized.page.screenshot({ path: `${shotsDir}/mobile-visitor-390.png`, fullPage: true });
      await sized.context.close();
    }

    const ownerMobile = await openProfile({ width: 390, height: 844 }, "", true);
    const ownerGeometry = await measureMobileHeader(ownerMobile.page);
    check(
      "mobile owner has a two-row header with matched 34px controls and a 16px pencil",
      Boolean(ownerGeometry.edit) &&
        Math.abs(ownerGeometry.controls.y - ownerGeometry.who.bottom - 12) <= 2 &&
        Math.abs(ownerGeometry.firstItem.y - ownerGeometry.controls.bottom - 16) <= 2 &&
        Math.abs(ownerGeometry.toggle.height - ownerGeometry.edit.height) <= 1 &&
        Math.abs(ownerGeometry.toggle.x - ownerGeometry.who.x) <= 1 &&
        Math.abs(ownerGeometry.edit.right - ownerGeometry.who.right) <= 1 &&
        Math.round(ownerGeometry.edit.height) === 34 &&
        Boolean(ownerGeometry.editPencil) &&
        Math.round(ownerGeometry.editPencil.width) === 16 &&
        Math.round(ownerGeometry.editPencil.height) === 16 &&
        ownerGeometry.editIconHidden === "true",
      JSON.stringify(ownerGeometry),
    );
    await ownerMobile.page.screenshot({
      path: `${shotsDir}/mobile-owner-grid.png`,
      fullPage: true,
    });
    await ownerMobile.context.close();

    // Hero stacks below lg; only the top nav height switches at md (768px).
    for (const width of [768, 820, 900]) {
      const tablet = await openProfile({ width, height: 900 });
      const geometry = await tablet.page.evaluate(() => {
        const rect = (element) => {
          const box = element?.getBoundingClientRect();
          return box
            ? {
                x: box.x,
                y: box.y,
                width: box.width,
                height: box.height,
                bottom: box.bottom,
              }
            : null;
        };
        return {
          hero: rect(document.querySelector("main section")),
          copy: rect(document.querySelector("main section > div")),
          diagram: rect(document.querySelector("#architecture")),
          navHeight: document.querySelector("main")?.previousElementSibling?.getBoundingClientRect()
            .height,
          scrollWidth: document.documentElement.scrollWidth,
          viewportWidth: window.innerWidth,
        };
      });
      check(
        `${width}px hero stacks below the copy with no clipping`,
        Boolean(geometry.hero) &&
          Boolean(geometry.copy) &&
          Boolean(geometry.diagram) &&
          geometry.copy.bottom <= geometry.diagram.y + 1 &&
          geometry.diagram.width <= geometry.hero.width + 1 &&
          geometry.scrollWidth <= geometry.viewportWidth &&
          geometry.navHeight === 80,
        JSON.stringify(geometry),
      );
      await tablet.context.close();
    }
  } catch (error) {
    check("acceptance-26 script completed without unexpected errors", false, redactor.error(error));
  } finally {
    stopWatchdog();
    await lifecycle.run();
  }

  const total = summary();
  console.log("");
  console.log(`Acceptance 26 checks: ${total.passed}/${total.total} passed`);
  if (total.failed.length) {
    console.log("Failures:");
    for (const failure of total.failed) {
      console.log(`- ${failure.name} (${redactor.text(failure.detail)})`);
    }
    process.exitCode = 1;
  }
}

async function mobileHeroBox(page) {
  const box = await page.locator("#architecture").boundingBox();
  return box ?? { x: 0, y: 0, width: 0, height: 0 };
}

async function measureMobileHeader(page) {
  return page.evaluate(() => {
    const rect = (element) => {
      const box = element?.getBoundingClientRect();
      return box
        ? {
            x: box.x,
            y: box.y,
            width: box.width,
            height: box.height,
            bottom: box.bottom,
            right: box.right,
          }
        : null;
    };
    const heading = document.querySelector("main h2");
    const who = heading?.parentElement;
    const controls = who?.nextElementSibling;
    const toggle = document.querySelector('button[aria-label="Grid view"]')?.parentElement;
    const edit = [...document.querySelectorAll("main a")].find((link) =>
      link.textContent?.includes("Edit layout"),
    );
    const pencil = edit?.querySelector("svg");
    return {
      heading: rect(heading),
      suffix: rect(heading?.querySelector("span:last-child")),
      who: rect(who),
      controls: rect(controls),
      toggle: rect(toggle),
      edit: rect(edit),
      editPencil: rect(pencil),
      editIconHidden: pencil?.getAttribute("aria-hidden") ?? null,
      firstItem: rect(controls?.parentElement?.nextElementSibling?.querySelector("a")),
      scrollWidth: document.documentElement.scrollWidth,
      viewportWidth: window.innerWidth,
    };
  });
}

await main();
