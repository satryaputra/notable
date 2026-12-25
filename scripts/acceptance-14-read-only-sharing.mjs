#!/usr/bin/env node
// biome-ignore-all lint/suspicious/noConsole: CLI script reports to stdout
// Issue #14 acceptance: read-only visitor links in both deployment modes.
//
// Self-contained local run (no root `.dev.vars`, no shared dev state):
//
//   node scripts/acceptance-14-read-only-sharing.mjs
//   node scripts/acceptance-14-read-only-sharing.mjs --http-only
//
// The script builds the SPA into a disposable temp assets directory, starts
// its own local Worker (`wrangler dev --local --persist-to <temp>`) with a
// generated env file of synthetic credentials, seeds fixtures, exercises the
// Worker over HTTP and (unless --http-only) drives the browser with
// Playwright. Only its own temp directories/processes are cleaned up.
//
// Env:
//   ACCEPTANCE_14_SHOTS   Optional screenshot output directory (preserved).
//                           Defaults to a fresh OS temp child directory.

import process from "node:process";
import { browserJourney } from "./lib/acceptance14-browser.mjs";
import { createFixture } from "./lib/acceptance14-fixtures.mjs";
import {
  verifyActiveReads,
  verifyDirectWritesRejected,
  verifyInactiveTokens,
  verifyOriginalUnchanged,
  verifyOwnerApiWritesRejected,
  verifyRevocationAndCache,
} from "./lib/acceptance14-http.mjs";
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
  const stopWatchdog = installWatchdog(600_000, lifecycle, { label: "ACCEPTANCE 14" });
  const checks = createChecks();
  const { check, checkStatus, summary } = checks;

  try {
    const workspace = createTempWorkspace("notable-14-");
    lifecycle.register(() => workspace.cleanup());
    // Cleanup runs in reverse order. Release the Worker before removing its state.
    let worker = null;
    lifecycle.register(() => worker?.stop());
    const persistDir = workspace.path("state");
    const assetsDir = workspace.path("assets");
    const envDir = workspace.path("env");
    const shotsDir = prepareOutputDir(process.env.ACCEPTANCE_14_SHOTS, "notable-14-shots");
    console.log(`Screenshots: ${shotsDir}`);

    const creds = syntheticCredentials("acceptance14");
    redactor.add(creds.password);
    redactor.add(creds.sessionSecret);
    const sql = (command) => d1Query({ config: DEFAULT_CONFIG, persistDir, command, redactor });

    buildIsolatedAssets(assetsDir, { redactor });
    migrateLocal({ config: DEFAULT_CONFIG, persistDir, redactor });

    // Seed through the default self-hosted Worker.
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
    worker.mode = "self-hosted";
    const fx = await createFixture(worker.base, creds.email, creds.password, sql);
    collectTokens(fx, (t) => redactor.add(t));

    for (const mode of ["self-hosted", "hosted"]) {
      if (!worker || worker.mode !== mode) {
        await worker?.stop();
        worker = await startLocalWorker({
          config: DEFAULT_CONFIG,
          persistDir,
          assetsDir,
          envDir,
          envVars: (port) => ({
            DEPLOYMENT_MODE: mode === "hosted" ? "hosted" : undefined,
            HOSTED_DOMAIN: mode === "hosted" ? `http://localhost:${port}` : undefined,
            REGISTRATION_ENABLED: mode === "hosted" ? "false" : undefined,
            SUPER_ADMIN_EMAIL: creds.email,
            SUPER_ADMIN_PASSWORD: creds.password,
            SESSION_SECRET: creds.sessionSecret,
          }),
          redactor,
        });
        worker.mode = mode;
      }
      const base = worker.base;
      if (mode === "hosted") fx.newFolderShare = fx.hostedFolderShare;
      if (mode === "self-hosted") {
        await verifyOwnerApiWritesRejected(base, fx, { check });
      }
      await verifyActiveReads(base, fx, mode, { check, checkStatus });
      await verifyInactiveTokens(base, fx, mode, { check });
      await verifyDirectWritesRejected(base, fx, mode, { check });
      await verifyOriginalUnchanged(base, fx, mode, { check });
      if (!HTTP_ONLY) {
        await browserJourney(base, fx, mode, {
          check,
          shotsDir,
          redactor,
          lifecycle,
          ownerEmail: creds.email,
          ownerPassword: creds.password,
          revokeShare: async (token) => {
            if (mode === "self-hosted") {
              const res = await request(base, `/api/shares/${token}`, {
                method: "DELETE",
                cookie: fx.cookie,
              });
              if (res.status !== 200) {
                throw new Error(`revoke failed with status ${res.status}`);
              }
            } else {
              sql(`UPDATE shares SET revoked_at = ${Date.now()} WHERE token = '${token}'`);
            }
          },
        });
      }
      await verifyOriginalUnchanged(base, fx, mode, { check });
      if (mode === "self-hosted") {
        await verifyRevocationAndCache(base, fx, mode, { check });
        await verifyOriginalUnchanged(base, fx, mode, { check });
      }
    }
  } catch (error) {
    check("acceptance-14 script completed without unexpected errors", false, redactor.error(error));
  } finally {
    stopWatchdog();
    await lifecycle.run();
  }

  const total = summary();
  console.log("");
  console.log(`Acceptance 14 checks: ${total.passed}/${total.total} passed`);
  if (total.failed.length) {
    console.log("Failures:");
    for (const failure of total.failed) {
      console.log(`- ${failure.name} (${redactor.text(failure.detail)})`);
    }
    process.exitCode = 1;
  }
}

await main();
