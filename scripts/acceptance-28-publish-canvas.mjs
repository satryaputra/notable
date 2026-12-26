#!/usr/bin/env node
// biome-ignore-all lint/suspicious/noConsole: CLI script reports to stdout
// Issue #28 acceptance: publish Whiteboards and Diagrams, guest canvas journeys.
//
//   node scripts/acceptance-28-publish-canvas.mjs
//   node scripts/acceptance-28-publish-canvas.mjs --http-only

import { writeFileSync } from "node:fs";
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
  runWrangler,
  startLocalWorker,
  syntheticCredentials,
} from "./lib/harness.mjs";

const HTTP_ONLY = process.argv.includes("--http-only");
const OWNER_GITHUB_ID = "9381";
const UNAVAILABLE = "This page is unavailable";

function whiteboardBlob(label) {
  return JSON.stringify({
    kind: "excalidraw",
    elements: [
      {
        id: "text-public",
        type: "text",
        x: 48,
        y: 64,
        width: 180,
        height: 24,
        angle: 0,
        strokeColor: "#1e1e1e",
        backgroundColor: "transparent",
        fillStyle: "solid",
        strokeWidth: 2,
        strokeStyle: "solid",
        roughness: 1,
        opacity: 100,
        groupIds: [],
        frameId: null,
        roundness: null,
        seed: 2,
        version: 1,
        versionNonce: 2,
        isDeleted: false,
        boundElements: null,
        updated: 1,
        link: null,
        locked: false,
        text: label,
        fontSize: 20,
        fontFamily: 1,
        textAlign: "left",
        verticalAlign: "top",
        baseline: 18,
        containerId: null,
        originalText: label,
        autoResize: true,
        lineHeight: 1.25,
      },
    ],
    appState: { viewBackgroundColor: "#ffffff" },
    files: {},
  });
}

function diagramBlob(label) {
  return JSON.stringify({
    kind: "drawio",
    xml: `<mxfile host="Notable" version="1.0"><diagram id="d1" name="Page-1"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="2" value="${label}" vertex="1" parent="1"><mxGeometry x="40" y="40" width="160" height="60" as="geometry"/></mxCell></root></mxGraphModel></diagram></mxfile>`,
  });
}

async function main() {
  const redactor = createRedactor();
  const lifecycle = createLifecycle();
  installSignalHandlers(lifecycle);
  const stopWatchdog = installWatchdog(900_000, lifecycle, { label: "ACCEPTANCE 28" });
  const checks = createChecks();
  const { check, summary } = checks;

  try {
    const workspace = createTempWorkspace("notable-28-");
    lifecycle.register(() => workspace.cleanup());
    let worker = null;
    lifecycle.register(() => worker?.stop());
    const persistDir = workspace.path("state");
    const assetsDir = workspace.path("assets");
    const envDir = workspace.path("env");
    const shotsDir = prepareOutputDir(process.env.ACCEPTANCE_28_SHOTS, "notable-28-shots");
    console.log(`Screenshots: ${shotsDir}`);

    const creds = syntheticCredentials("acceptance28");
    redactor.add(creds.sessionSecret);
    const sql = (command) => d1Query({ config: DEFAULT_CONFIG, persistDir, command, redactor });

    buildIsolatedAssets(assetsDir, { redactor, mode: "hosted" });
    migrateLocal({ config: DEFAULT_CONFIG, persistDir, redactor });

    const ts = Date.now();
    sql(
      `INSERT INTO users (id, email, password_hash, first_name, last_name, is_admin, disabled, created_at, updated_at, last_login_at) VALUES ('user-owner-28', 'owner@acceptance28.test', 'unusable-hosted-hash', 'Hosted', 'Owner', 1, 0, ${ts}, ${ts}, NULL)`,
    );
    sql(
      `INSERT INTO users (id, email, password_hash, first_name, last_name, is_admin, disabled, created_at, updated_at, last_login_at) VALUES ('user-alice-28', 'alice@acceptance28.test', 'unusable-hosted-hash', 'Alice', 'Canvas', 0, 0, ${ts}, ${ts}, NULL)`,
    );
    sql(
      `INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at) VALUES ('user-owner-28', 'user_owner_28', '${OWNER_GITHUB_ID}', 'satryaputra', ${ts}, ${ts})`,
    );
    sql(
      `INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at) VALUES ('user-alice-28', 'user_alice_28', '2381', 'alice-canvas', ${ts}, ${ts})`,
    );
    sql(
      `INSERT INTO hosted_reserved_names (name, user_id, created_at) VALUES ('satryaputra', 'user-owner-28', ${ts})`,
    );
    sql(
      `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('alice-canvas', 'user-alice-28', NULL, ${ts})`,
    );
    sql(
      `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES ('board-playwright-28', 'user-alice-28', NULL, 'Playwright board', 'excalidraw', 1, 240, NULL, 0, 0, ${ts}, ${ts}, NULL, NULL, NULL)`,
    );
    sql(
      `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES ('diagram-playwright-28', 'user-alice-28', NULL, 'Playwright diagram', 'drawio', 1, 240, NULL, 0, 0, ${ts}, ${ts}, NULL, NULL, NULL)`,
    );
    sql(
      `INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, allow_download, source, public_pin, public_position, created_at, updated_at) VALUES ('pub-board-28', 'user-alice-28', 'file', 'board-playwright-28', 'playwright-board', 1, 'direct', NULL, NULL, ${ts}, ${ts})`,
    );
    sql(
      `INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, allow_download, source, public_pin, public_position, created_at, updated_at) VALUES ('pub-diagram-28', 'user-alice-28', 'file', 'diagram-playwright-28', 'playwright-diagram', 1, 'direct', NULL, NULL, ${ts}, ${ts})`,
    );

    const boardFile = workspace.path("playwright-board.json");
    const diagramFile = workspace.path("playwright-diagram.json");
    writeFileSync(boardFile, whiteboardBlob("Visible board"));
    writeFileSync(diagramFile, diagramBlob("Visible diagram"));
    runWrangler(
      [
        "r2",
        "object",
        "put",
        "notable-self-hosted/scenes/board-playwright-28.json",
        "--file",
        boardFile,
        "--content-type",
        "application/json",
        "--local",
        "--persist-to",
        persistDir,
        "--config",
        DEFAULT_CONFIG,
      ],
      { redactor },
    );
    runWrangler(
      [
        "r2",
        "object",
        "put",
        "notable-self-hosted/scenes/diagram-playwright-28.json",
        "--file",
        diagramFile,
        "--content-type",
        "application/json",
        "--local",
        "--persist-to",
        persistDir,
        "--config",
        DEFAULT_CONFIG,
      ],
      { redactor },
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
        OWNER_GITHUB_ID,
        SESSION_SECRET: creds.sessionSecret,
      }),
      redactor,
    });

    const boardPage = await request(worker.base, "/alice-canvas/playwright-board");
    check(
      "live public Whiteboard returns HTML",
      boardPage.status === 200,
      `status ${boardPage.status}`,
    );
    check("SSR Whiteboard includes title metadata", boardPage.text.includes("Playwright board"));
    check("SSR Whiteboard includes kind label", boardPage.text.includes("Whiteboard"));
    check("SSR includes canonical metadata", boardPage.text.includes('rel="canonical"'));
    check("public Whiteboard page has no promotional banner", !boardPage.text.includes("Try free"));
    check(
      "live public Whiteboard revalidates caches",
      String(boardPage.headers.get("cache-control") ?? "").includes("must-revalidate"),
    );

    const diagramPage = await request(worker.base, "/alice-canvas/playwright-diagram");
    check(
      "live public Diagram returns HTML",
      diagramPage.status === 200,
      `status ${diagramPage.status}`,
    );
    check("SSR Diagram includes kind label", diagramPage.text.includes("Diagram"));
    check("public Diagram page has no promotional banner", !diagramPage.text.includes("Try free"));

    const drawioPage = await fetch(`${worker.base}/drawio/index.html?embed=1`);
    const drawioHtml = await drawioPage.text();
    check(
      "draw.io editor assets stay reachable for public Diagrams",
      drawioPage.status === 200 &&
        drawioHtml.includes("grapheditor") &&
        !drawioHtml.includes(UNAVAILABLE),
      `status ${drawioPage.status}`,
    );

    const boardJson = await request(worker.base, "/api/public/alice-canvas/items/playwright-board");
    check("public Whiteboard JSON includes scene", boardJson.status === 200);
    check("public Whiteboard JSON omits file id", !boardJson.text.includes("board-playwright-28"));

    const downloadOn = await request(
      worker.base,
      "/api/public/alice-canvas/items/playwright-board/download",
    );
    check("Whiteboard download succeeds while Allow downloads is on", downloadOn.status === 200);

    sql(`UPDATE hosted_publications SET allow_download = 0 WHERE id = 'pub-board-28'`);
    const downloadOff = await request(
      worker.base,
      "/api/public/alice-canvas/items/playwright-board/download",
    );
    check(
      "Whiteboard download is refused after Allow downloads is turned off",
      downloadOff.status === 403,
    );
    sql(`UPDATE hosted_publications SET allow_download = 1 WHERE id = 'pub-board-28'`);

    if (!HTTP_ONLY) {
      await browserJourney(worker.base, { check, shotsDir, redactor, lifecycle, sql });
    }

    sql(`DELETE FROM hosted_publications WHERE id = 'pub-board-28'`);
    const withdrawn = await request(worker.base, "/alice-canvas/playwright-board");
    check("withdrawn Whiteboard URL returns generic 404", withdrawn.status === 404);
    check(
      "withdrawn Whiteboard URL uses the unavailable page",
      withdrawn.text.includes(UNAVAILABLE),
    );

    sql(`UPDATE users SET disabled = 1 WHERE id = 'user-alice-28'`);
    const suspended = await request(worker.base, "/alice-canvas/playwright-diagram");
    check("suspended author Diagram returns generic 404", suspended.status === 404);
  } catch (error) {
    check("acceptance-28 script completed without unexpected errors", false, redactor.error(error));
  } finally {
    stopWatchdog();
    await lifecycle.run();
  }

  const total = summary();
  console.log("");
  console.log(`Acceptance 28 checks: ${total.passed}/${total.total} passed`);
  if (total.failed.length) {
    console.log("Failures:");
    for (const failure of total.failed) {
      console.log(`- ${failure.name} (${redactor.text(failure.detail)})`);
    }
    process.exitCode = 1;
  }
}

async function browserJourney(base, opts) {
  const { check, shotsDir, redactor, lifecycle, sql } = opts;
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({
    headless: true,
    args: ["--disable-dev-shm-usage"],
  });
  lifecycle.register(() => browser.close().catch(() => undefined));
  try {
    await runViewport(browser, base, { width: 1280, height: 900 }, "desktop", check, shotsDir);
    await runViewport(browser, base, { width: 390, height: 844 }, "mobile", check, shotsDir);

    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(25_000);
    await page.goto(`${base}/alice-canvas/playwright-board`);
    await page.getByRole("heading", { name: "Playwright board", exact: true }).waitFor();
    sql(`UPDATE files SET deleted_at = ${Date.now()} WHERE id = 'board-playwright-28'`);
    await page.reload();
    await page.getByText(UNAVAILABLE).waitFor();
    check(
      "warmed reader cannot keep a trashed Whiteboard",
      (await page.locator("body").innerText()).includes(UNAVAILABLE),
    );
    sql(`UPDATE files SET deleted_at = NULL WHERE id = 'board-playwright-28'`);
    await context.close();
  } catch (error) {
    check("browser journey completed", false, redactor.error(error));
  }
}

async function runViewport(browser, base, viewport, label, check, shotsDir) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  page.setDefaultTimeout(25_000);
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));

  await page.goto(`${base}/alice-canvas`);
  await page.getByRole("link", { name: "Playwright board" }).click();
  await page.waitForURL("**/alice-canvas/playwright-board");
  check(
    `${label}: profile opens the Whiteboard in the same tab`,
    page.url().includes("/playwright-board"),
  );
  await page.getByRole("heading", { name: "Playwright board", exact: true }).waitFor();
  await page.getByTestId("public-whiteboard-viewer").waitFor();
  check(
    `${label}: Whiteboard reader offers Copy link`,
    await page.getByRole("button", { name: "Copy link" }).isVisible(),
  );
  check(
    `${label}: Whiteboard reader offers fullscreen`,
    await page.getByRole("button", { name: "Enter fullscreen" }).isVisible(),
  );
  check(
    `${label}: Whiteboard reader has no promotional banner`,
    !(await page.locator("body").innerText()).includes("Try free"),
  );
  check(
    `${label}: Whiteboard reader has no editor Share action`,
    !(await page.getByRole("button", { name: "Share" }).count()),
  );
  await page.screenshot({ path: `${shotsDir}/${label}-board.png`, fullPage: true });
  await page.reload();
  await page.getByTestId("public-whiteboard-viewer").waitFor();
  check(
    `${label}: Whiteboard reload stays read-only`,
    await page.getByTestId("public-whiteboard-viewer").isVisible(),
  );

  await page.getByRole("link", { name: "alice-canvas" }).click();
  await page.waitForURL("**/alice-canvas");
  await page.getByRole("link", { name: "Playwright diagram" }).click();
  await page.waitForURL("**/alice-canvas/playwright-diagram");
  await page.getByTestId("public-diagram-viewer").waitFor();
  const diagramFrame = page.frameLocator('[data-testid="public-diagram-viewer"] iframe');
  await diagramFrame.getByText("Visible diagram").waitFor({ timeout: 30_000 });
  const diagramFrameText = await diagramFrame.locator("body").innerText();
  check(
    `${label}: Diagram viewer renders the published drawing`,
    diagramFrameText.includes("Visible diagram") && !diagramFrameText.includes(UNAVAILABLE),
  );
  check(
    `${label}: Diagram reader offers fullscreen`,
    await page.getByRole("button", { name: "Enter fullscreen" }).isVisible(),
  );
  check(
    `${label}: Diagram reader has no promotional banner`,
    !(await page.locator("body").innerText()).includes("Try free"),
  );
  await page.screenshot({ path: `${shotsDir}/${label}-diagram.png`, fullPage: true });
  await page.reload();
  await page.getByTestId("public-diagram-viewer").waitFor();
  await page
    .frameLocator('[data-testid="public-diagram-viewer"] iframe')
    .getByText("Visible diagram")
    .waitFor({ timeout: 30_000 });
  check(`${label}: Diagram reload stays readable`, page.url().includes("/playwright-diagram"));

  check(
    `${label}: browser journey raised no page errors`,
    pageErrors.length === 0,
    pageErrors.join("; "),
  );
  await context.close();
}

await main();
