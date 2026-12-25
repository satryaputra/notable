#!/usr/bin/env node
// Isolated hosted-mode local development for Notable.
//
//   pnpm dev:hosted
//
// Starts the hosted Worker (wrangler dev, :8813) and Vite (:5113) with
// disposable D1 + R2 storage under .wrangler/hosted. This never reads or
// writes normal local data (.wrangler/state) and never contacts production
// bindings: wrangler dev runs with --local, and --env-file selects
// .dev.vars.hosted.example instead of a developer's root .dev.vars.
//
// The Worker's hosted domain is `localhost` for local development and
// REGISTRATION_ENABLED stays false. Apply schema migrations automatically
// before starting.

// biome-ignore-all lint/suspicious/noConsole: CLI script reports to stdout
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const ROOT = path.resolve(import.meta.dirname, "..");
const WRANGLER_BIN = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const VITE_BIN = path.join(ROOT, "node_modules", "vite", "bin", "vite.js");
const CONFIG = path.join(ROOT, "wrangler.hosted.toml");
const ENV_FILE = path.join(ROOT, ".dev.vars.hosted.example");
const PERSIST_DIR = path.join(ROOT, ".wrangler", "hosted");
const ASSETS_DIR = path.join(ROOT, "dist-hosted");
const WORKER_PORT = process.env.NOTABLE_HOSTED_WORKER_PORT || "8813";
const WEB_PORT = process.env.NOTABLE_HOSTED_WEB_PORT || "5113";

const childEnv = {
  ...process.env,
  CI: "1",
  WRANGLER_SEND_METRICS: "false",
  NO_UPDATE_NOTIFIER: "1",
  NOTABLE_WORKER_PORT: WORKER_PORT,
  NOTABLE_DEV_PORT: WEB_PORT,
};

if (!existsSync(path.join(ASSETS_DIR, "index.html"))) {
  mkdirSync(ASSETS_DIR, { recursive: true });
  writeFileSync(
    path.join(ASSETS_DIR, "index.html"),
    '<!doctype html><html lang="en"><head><meta charset="UTF-8" /><title>Notable hosted dev</title></head><body><p>Use the Vite dev server at http://localhost:' +
      WEB_PORT +
      " for the hosted client.</p></body></html>\n",
  );
}

console.log(
  `Applying D1 migrations to disposable hosted local data (${path.relative(ROOT, PERSIST_DIR)})...`,
);
const migrate = spawnSync(
  process.execPath,
  [
    WRANGLER_BIN,
    "d1",
    "migrations",
    "apply",
    "DB",
    "--config",
    CONFIG,
    "--local",
    "--persist-to",
    PERSIST_DIR,
  ],
  { cwd: ROOT, env: childEnv, stdio: "inherit" },
);
if (migrate.status !== 0) {
  process.exit(migrate.status ?? 1);
}

console.log(`Starting hosted Worker on http://localhost:${WORKER_PORT} ...`);
const worker = spawn(
  process.execPath,
  [
    WRANGLER_BIN,
    "dev",
    "--config",
    CONFIG,
    "--env-file",
    ENV_FILE,
    "--host",
    "localhost",
    "--port",
    WORKER_PORT,
    "--persist-to",
    PERSIST_DIR,
    "--local",
    "--show-interactive-dev-session=false",
  ],
  { cwd: ROOT, env: childEnv, stdio: "inherit" },
);

console.log(`Starting hosted web client on http://localhost:${WEB_PORT} ...`);
const web = spawn(process.execPath, [VITE_BIN, "--mode", "hosted", "--port", WEB_PORT], {
  cwd: ROOT,
  env: childEnv,
  stdio: "inherit",
});

let shuttingDown = false;
function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of [worker, web]) {
    if (!child.killed) child.kill();
  }
  setTimeout(() => process.exit(code), 250);
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
worker.on("exit", (code) => {
  if (!shuttingDown) {
    console.error(`Hosted Worker exited with code ${code ?? 1}`);
    shutdown(code ?? 1);
  }
});
web.on("exit", (code) => {
  if (!shuttingDown) {
    console.error(`Hosted web client exited with code ${code ?? 1}`);
    shutdown(code ?? 1);
  }
});
