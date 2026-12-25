#!/usr/bin/env node
// Isolated hosted-mode local development for Notable.
//
//   pnpm dev:hosted
//
// Starts the hosted Worker (wrangler dev, :8813) and Vite (:5113) with
// disposable D1 + R2 storage under .wrangler/hosted. This never reads or
// writes normal local data (.wrangler/state) and never contacts production
// bindings: wrangler dev runs with --local, and --env-file selects
// .dev.vars.hosted or its example instead of a developer's root .dev.vars.
//
// The Worker's hosted domain is http://localhost:5113 (the Vite origin, which
// the hosted Vite proxy forwards with the browser's Host header) and
// REGISTRATION_ENABLED stays false. Apply schema migrations automatically
// before starting.
//
// Child processes are stopped as a process tree (Windows taskkill /T) with a
// bounded shutdown so Ctrl+C or an early exit never leaves Wrangler/Vite
// running.

// biome-ignore-all lint/suspicious/noConsole: CLI script reports to stdout
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const ROOT = path.resolve(import.meta.dirname, "..");
const WRANGLER_BIN = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const VITE_BIN = path.join(ROOT, "node_modules", "vite", "bin", "vite.js");
const CONFIG = path.join(ROOT, "wrangler.hosted.toml");
const HOSTED_VARS = path.join(ROOT, ".dev.vars.hosted");
const ENV_FILE = existsSync(HOSTED_VARS)
  ? HOSTED_VARS
  : path.join(ROOT, ".dev.vars.hosted.example");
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
// Hosted dev always targets its own isolated Worker; drop a developer's
// self-hosted override and remote credentials.
delete childEnv.WORKER_ORIGIN;
delete childEnv.CLOUDFLARE_API_TOKEN;
delete childEnv.CLOUDFLARE_ACCOUNT_ID;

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
if (migrate.error || migrate.status !== 0) {
  if (migrate.error) console.error(String(migrate.error.message ?? migrate.error));
  process.exit(migrate.status ?? 1);
}

const children = new Set();
let shuttingDown = false;

function killTree(child, signal) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      timeout: 3000,
    });
  } else {
    try {
      process.kill(-child.pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        // already gone
      }
    }
  }
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  const active = [...children].filter((child) => child.exitCode === null);
  for (const child of active) killTree(child, "SIGTERM");
  if (active.length === 0) {
    process.exit(code);
    return;
  }

  let remaining = active.length;
  for (const child of active) {
    child.once("exit", () => {
      remaining -= 1;
      if (remaining === 0) {
        clearTimeout(forceTimer);
        process.exit(code);
      }
    });
  }
  const forceTimer = setTimeout(() => {
    for (const child of active) killTree(child, "SIGKILL");
    setTimeout(() => process.exit(code), 500);
  }, 3000);
  forceTimer.unref();
}

const spawnChild = (command, args, label) => {
  const child = spawn(process.execPath, [command, ...args], {
    cwd: ROOT,
    env: childEnv,
    stdio: "inherit",
    detached: process.platform !== "win32",
  });
  children.add(child);
  child.on("exit", (code) => {
    children.delete(child);
    if (!shuttingDown) {
      console.error(`${label} exited with code ${code ?? 1}`);
      shutdown(code ?? 1);
    }
  });
  child.on("error", (error) => {
    if (!shuttingDown) {
      console.error(`${label} failed to start: ${String(error.message ?? error)}`);
      shutdown(1);
    }
  });
  return child;
};

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
process.on("uncaughtException", (error) => {
  console.error(`Hosted dev error: ${String(error.message ?? error)}`);
  shutdown(1);
});
process.on("unhandledRejection", (reason) => {
  console.error(`Hosted dev error: ${String(reason?.message ?? reason)}`);
  shutdown(1);
});

console.log(`Starting hosted Worker on http://localhost:${WORKER_PORT} ...`);
spawnChild(
  WRANGLER_BIN,
  [
    "dev",
    "--config",
    CONFIG,
    "--env-file",
    ENV_FILE,
    // Pin HOSTED_DOMAIN to the Vite origin and track NOTABLE_HOSTED_WEB_PORT
    // so the Worker's exact-origin check matches local hosted development.
    "--var",
    `HOSTED_DOMAIN:http://localhost:${WEB_PORT}`,
    // wrangler.hosted.toml has no custom domain; act as the Vite origin so
    // the Worker's exact-origin check matches local hosted development.
    "--local-upstream",
    `localhost:${WEB_PORT}`,
    "--ip",
    "127.0.0.1",
    "--port",
    WORKER_PORT,
    "--persist-to",
    PERSIST_DIR,
    "--local",
    "--show-interactive-dev-session=false",
  ],
  "Hosted Worker",
);

console.log(`Starting hosted web client on http://localhost:${WEB_PORT} ...`);
spawnChild(VITE_BIN, ["--mode", "hosted", "--port", WEB_PORT], "Hosted web client");
