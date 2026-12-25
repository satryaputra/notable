#!/usr/bin/env node
// biome-ignore-all lint/suspicious/noConsole: CLI script reports to stdout
// Issue #17 acceptance: Private/Share dialog, stable links, inherited access.
//
// Self-contained local run (no root `.dev.vars`, no shared dev state):
//
//   node scripts/acceptance-17-share-dialog.mjs
//   node scripts/acceptance-17-share-dialog.mjs --http-only

import process from "node:process";
import { browserJourney } from "./lib/acceptance17-browser.mjs";
import { createFixture } from "./lib/acceptance17-fixtures.mjs";
import { verifyShareManagement } from "./lib/acceptance17-http.mjs";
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
  startLocalWorker,
  syntheticCredentials,
} from "./lib/harness.mjs";

const HTTP_ONLY = process.argv.includes("--http-only");

function collectTokens(value, add, seen = new Set()) {
  if (!value || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  for (const [key, child] of Object.entries(value)) {
    if (key === "token" && typeof child === "string") add(child);
    else collectTokens(child, add, seen);
  }
}

async function main() {
  const redactor = createRedactor();
  const lifecycle = createLifecycle();
  installSignalHandlers(lifecycle);
  const stopWatchdog = installWatchdog(600_000, lifecycle, { label: "ACCEPTANCE 17" });
  const checks = createChecks();
  const { check, summary } = checks;

  try {
    const workspace = createTempWorkspace("notable-17-");
    lifecycle.register(() => workspace.cleanup());
    let worker = null;
    lifecycle.register(() => worker?.stop());
    const persistDir = workspace.path("state");
    const assetsDir = workspace.path("assets");
    const envDir = workspace.path("env");
    const shotsDir = prepareOutputDir(process.env.ACCEPTANCE_17_SHOTS, "notable-17-shots");
    console.log(`Screenshots: ${shotsDir}`);

    const creds = syntheticCredentials("acceptance17");
    redactor.add(creds.password);
    redactor.add(creds.sessionSecret);
    const sql = (command) => d1Query({ config: DEFAULT_CONFIG, persistDir, command, redactor });

    buildIsolatedAssets(assetsDir, { redactor });
    migrateLocal({ config: DEFAULT_CONFIG, persistDir, redactor });

    worker = await startLocalWorker({
      config: DEFAULT_CONFIG,
      persistDir,
      assetsDir,
      envDir,
      envVars: {
        SUPER_ADMIN_EMAIL: creds.email,
        SUPER_ADMIN_PASSWORD: creds.password,
        SESSION_SECRET: creds.sessionSecret,
      },
      redactor,
    });

    const fx = await createFixture(worker.base, creds.email, creds.password, sql);
    collectTokens(fx, (t) => redactor.add(t));
    await verifyShareManagement(worker.base, fx, {
      check,
      registerToken: (token) => redactor.add(token),
    });
    collectTokens(fx, (t) => redactor.add(t));
    if (!HTTP_ONLY) {
      await browserJourney(worker.base, fx, {
        check,
        shotsDir,
        redactor,
        lifecycle,
        ownerEmail: creds.email,
        ownerPassword: creds.password,
      });
    }
  } catch (error) {
    check("acceptance-17 script completed without unexpected errors", false, redactor.error(error));
  } finally {
    stopWatchdog();
    await lifecycle.run();
  }

  const total = summary();
  console.log("");
  console.log(`Acceptance 17 checks: ${total.passed}/${total.total} passed`);
  if (total.failed.length) {
    console.log("Failures:");
    for (const failure of total.failed) {
      console.log(`- ${failure.name} (${redactor.text(failure.detail)})`);
    }
    process.exitCode = 1;
  }
}

await main();
