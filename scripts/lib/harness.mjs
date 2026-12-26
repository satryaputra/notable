// biome-ignore-all lint/suspicious/noConsole: CLI script helper reports to stdout
// Shared harness for the HTTP/Playwright acceptance scripts.
//
// Goals:
//   * Every script owns disposable OS temp directories created with mkdtemp
//     under its own child of os.tmpdir(). Never recursively delete a
//     user-supplied path, build output or screenshot directory.
//   * Every script starts its own local Worker (`wrangler dev --local`,
//     `--persist-to` its own temp state, generated `--env-file` with
//     synthetic credentials, `--assets` from an isolated temp build). No
//     root `.dev.vars`, no arbitrary remote base URL, no shared dev data.
//   * Spawned processes are always torn down as a process tree (Windows
//     taskkill /T, POSIX process group) with bounded shutdown, including on
//     failure or timeout.
//   * Tokens and secrets are never printed in console output, errors, CLI
//     failures or generated detail strings.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const WRANGLER_BIN = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
export const VITE_BIN = path.join(ROOT, "node_modules", "vite", "bin", "vite.js");
export const DEFAULT_CONFIG = path.join(ROOT, "wrangler.toml");

// ── Redaction ──────────────────────────────────────────────────────
const PATH_PATTERNS = [
  /(\/api\/share\/)[^/?#\s"'`]+/g,
  /(\/shared\/)[^/?#\s"'`]+/g,
  /(\/share\/)[^/?#\s"'`]+/g,
  /(\/api\/invites\/)[^/?#\s"'`]+/g,
  /(\/invite\/)[^/?#\s"'`]+/g,
  /([?&](?:token|shareToken|share_token|inviteToken)=)[^&#\s"'`]+/gi,
];

export function redactText(value, secrets = []) {
  let text = String(value ?? "");
  for (const secret of secrets) {
    if (typeof secret !== "string" || secret.length < 4) continue;
    text = text.split(secret).join("[redacted]");
  }
  for (const pattern of PATH_PATTERNS) {
    text = text.replace(pattern, "$1[redacted]");
  }
  return text;
}

export function createRedactor() {
  const secrets = new Set();
  return {
    add(value) {
      if (typeof value === "string" && value.length >= 4) secrets.add(value);
    },
    text(value) {
      return redactText(value, secrets);
    },
    error(error) {
      const message = String(error?.message ?? error)
        .split(/\r?\n/)
        .find((line) => line.trim().length > 0);
      return redactText(message ?? "unknown error", secrets).slice(0, 400);
    },
  };
}

// ── Checks ─────────────────────────────────────────────────────────
export function createChecks() {
  const results = [];
  const check = (name, pass, detail = "") => {
    const ok = !!pass;
    results.push({ name, pass: ok, detail });
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
    return ok;
  };
  const checkStatus = (name, res, expected) =>
    check(name, res.status === expected, `status ${res.status}, expected ${expected}`);
  const summary = () => {
    const failed = results.filter((r) => !r.pass);
    return { total: results.length, passed: results.length - failed.length, failed, results };
  };
  return { check, checkStatus, summary, results };
}

// ── Temp directories ──────────────────────────────────────────────
export function createTempWorkspace(prefix) {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  return {
    root,
    path: (...parts) => path.join(root, ...parts),
    // Windows may hold SQLite handles briefly after the Worker exits.
    cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
  };
}

/**
 * Output directory for screenshots/evidence. If the caller supplies an env
 * directory we create it if missing and never delete or clear it; otherwise
 * a fresh temp child directory is created and left in place for inspection.
 */
export function prepareOutputDir(envValue, prefix) {
  const dir = envValue ? path.resolve(envValue) : mkdtempSync(path.join(tmpdir(), `${prefix}-`));
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function writeEnvFile(filePath, vars) {
  const lines = Object.entries(vars)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => `${key}=${String(value)}`);
  writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");
}

export function syntheticCredentials(prefix) {
  const suffix = randomBytes(8).toString("hex");
  return {
    email: `${prefix}-${suffix}@example.test`,
    password: `synthetic-${prefix}-password-${randomBytes(10).toString("hex")}`,
    sessionSecret: `synthetic-${prefix}-session-${randomBytes(24).toString("hex")}`,
  };
}

// ── Child process environment ─────────────────────────────────────
export function localEnv(extra = {}) {
  const env = {
    ...process.env,
    CI: "1",
    WRANGLER_SEND_METRICS: "false",
    NO_UPDATE_NOTIFIER: "1",
    CLOUDFLARE_TELEMETRY_DISABLED: "1",
    ...extra,
  };
  // Never let local disposable tests accidentally use remote credentials.
  delete env.CLOUDFLARE_API_TOKEN;
  delete env.CLOUDFLARE_ACCOUNT_ID;
  return env;
}

// ── Bounded waits ─────────────────────────────────────────────────
/**
 * Race `promise` against a timer. The timer is always cleared (resolve,
 * reject or timeout) so it never holds the process open or fires later.
 * Pass `message` to reject on timeout; omit it to resolve `"timeout"`.
 */
export async function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      if (typeof message === "string") reject(new Error(message));
      else resolve("timeout");
    }, ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** True once a spawned child has exited normally or been terminated by a signal. */
export function hasChildExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

// ── Bounded process-tree shutdown ─────────────────────────────────
export async function stopChildProcess(child, { timeoutMs = 3000 } = {}) {
  if (!child || hasChildExited(child)) return;
  const exited = new Promise((resolve) => {
    child.once("exit", () => resolve("exited"));
  });

  const killTree = (signal) => {
    if (!child.pid) return;
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        timeout: Math.max(1000, timeoutMs),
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
  };

  killTree("SIGTERM");
  const outcome = await withTimeout(exited, timeoutMs);
  if (outcome === "timeout") killTree("SIGKILL");
  // Wait one short bounded tick for the OS to reap the process.
  await withTimeout(exited, 750);
}

// ── Command execution ────────────────────────────────────────────
export function runNode(scriptPath, args, { redactor, timeout = 180000 } = {}) {
  try {
    return execFileSync(process.execPath, [scriptPath, ...args], {
      cwd: ROOT,
      env: localEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout,
    });
  } catch (error) {
    const raw = [
      `command failed: ${path.basename(scriptPath)} ${args.join(" ")}`,
      error?.stdout ? String(error.stdout) : "",
      error?.stderr ? String(error.stderr) : "",
      error?.message ? String(error.message) : "",
    ]
      .filter(Boolean)
      .join("\n");
    const safe = redactor ? redactor.text(raw) : redactText(raw);
    throw new Error(safe.slice(0, 4000));
  }
}

export function runWrangler(args, { redactor, timeout = 180000 } = {}) {
  return runNode(WRANGLER_BIN, args, { redactor, timeout });
}

export function buildIsolatedAssets(outDir, { redactor, mode } = {}) {
  mkdirSync(outDir, { recursive: true });
  const args = ["build", "--outDir", outDir, "--emptyOutDir"];
  if (mode) args.push("--mode", mode);
  runNode(VITE_BIN, args, { redactor, timeout: 300000 });
}

export function migrateLocal({ config, persistDir, redactor }) {
  runWrangler(
    ["d1", "migrations", "apply", "DB", "--config", config, "--local", "--persist-to", persistDir],
    { redactor, timeout: 180000 },
  );
}

export function d1Query({ config, persistDir, command, redactor }) {
  const output = runWrangler(
    [
      "d1",
      "execute",
      "DB",
      "--config",
      config,
      "--local",
      "--persist-to",
      persistDir,
      "--command",
      command,
      "--json",
    ],
    { redactor, timeout: 120000 },
  );
  const start = output.indexOf("[");
  if (start < 0) return [];
  const parsed = JSON.parse(output.slice(start));
  return parsed[0]?.results ?? [];
}

// ── Local Worker lifecycle ────────────────────────────────────────
export function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

export async function startLocalWorker({
  config = DEFAULT_CONFIG,
  persistDir,
  assetsDir,
  envDir,
  envVars = {},
  redactor,
  startupTimeoutMs = 90000,
}) {
  const port = await getFreePort();
  const resolvedVars = typeof envVars === "function" ? envVars(port) : envVars;
  mkdirSync(envDir, { recursive: true });
  const envFile = path.join(envDir, `worker-${port}.env`);
  writeEnvFile(envFile, {
    DEPLOYMENT_MODE: resolvedVars.DEPLOYMENT_MODE,
    HOSTED_DOMAIN: resolvedVars.HOSTED_DOMAIN,
    REGISTRATION_ENABLED: resolvedVars.REGISTRATION_ENABLED,
    SUPER_ADMIN_EMAIL: resolvedVars.SUPER_ADMIN_EMAIL,
    SUPER_ADMIN_PASSWORD: resolvedVars.SUPER_ADMIN_PASSWORD,
    SESSION_SECRET: resolvedVars.SESSION_SECRET,
    OWNER_GITHUB_ID: resolvedVars.OWNER_GITHUB_ID,
    CLERK_SECRET_KEY: resolvedVars.CLERK_SECRET_KEY,
    CLERK_PUBLISHABLE_KEY: resolvedVars.CLERK_PUBLISHABLE_KEY,
    CLERK_JWT_KEY: resolvedVars.CLERK_JWT_KEY,
    CLERK_ISSUER: resolvedVars.CLERK_ISSUER,
    CLERK_API_URL: resolvedVars.CLERK_API_URL,
  });

  const child = spawn(
    process.execPath,
    [
      WRANGLER_BIN,
      "dev",
      "--config",
      config,
      "--env-file",
      envFile,
      "--local",
      "--persist-to",
      persistDir,
      "--assets",
      assetsDir,
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--show-interactive-dev-session=false",
    ],
    {
      cwd: ROOT,
      env: localEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    },
  );

  let log = "";
  const append = (chunk) => {
    log = (log + String(chunk)).slice(-20000);
  };
  child.stdout?.on("data", append);
  child.stderr?.on("data", append);

  const base = `http://localhost:${port}`;
  const stop = () => stopChildProcess(child, { timeoutMs: 3000 });
  const deadline = Date.now() + startupTimeoutMs;
  while (Date.now() < deadline) {
    if (hasChildExited(child)) {
      const safeLog = redactor ? redactor.text(log) : redactText(log);
      await stop();
      throw new Error(`local Worker exited early:\n${safeLog}`.slice(0, 4000));
    }
    try {
      const resp = await fetch(`${base}/api/me`);
      if (resp.status > 0) {
        // Drain body so the socket is released.
        await resp.arrayBuffer().catch(() => undefined);
        return { child, port, base, stop, log: () => log };
      }
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  await stop();
  const safeLog = redactor ? redactor.text(log) : redactText(log);
  throw new Error(`local Worker did not start on port ${port}:\n${safeLog}`.slice(0, 4000));
}

// ── HTTP helpers ──────────────────────────────────────────────────
export async function request(base, pathname, opts = {}) {
  const headers = new Headers(opts.headers || {});
  if (opts.cookie) headers.set("cookie", opts.cookie);
  let body = opts.body;
  if (opts.json !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(opts.json);
  }
  const resp = await fetch(`${base}${pathname}`, {
    method: opts.method || "GET",
    headers,
    body,
    redirect: "manual",
  });
  const bytes = Buffer.from(await resp.arrayBuffer());
  const text = bytes.toString("utf8");
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // Non-JSON response.
  }
  return { status: resp.status, headers: resp.headers, text, bytes, json };
}

export function cookieFromResponse(res) {
  const setCookies =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [res.headers.get("set-cookie")].filter(Boolean);
  return setCookies
    .map((c) => c.split(";")[0])
    .filter(Boolean)
    .join("; ");
}

export async function login(base, email, password) {
  const res = await request(base, "/api/auth/login", {
    method: "POST",
    json: { email, password },
  });
  if (res.status !== 200) {
    throw new Error(`owner login failed with status ${res.status}`);
  }
  return { cookie: cookieFromResponse(res), user: res.json };
}

// ── Cleanup registry + watchdog ───────────────────────────────────
export function createLifecycle() {
  const cleanups = [];
  let running = false;
  let finished = false;
  return {
    register(fn) {
      cleanups.push(fn);
      return () => {
        const index = cleanups.indexOf(fn);
        if (index >= 0) cleanups.splice(index, 1);
      };
    },
    async run({ timeoutMs = 8000 } = {}) {
      if (running || finished) return;
      running = true;
      const tasks = cleanups.splice(0).reverse();
      const work = (async () => {
        for (const fn of tasks) {
          try {
            await fn();
          } catch {
            // best effort cleanup
          }
        }
      })();
      try {
        await withTimeout(work, timeoutMs);
      } finally {
        running = false;
        finished = true;
      }
    },
  };
}

export function installWatchdog(ms, lifecycle, { label = "GLOBAL" } = {}) {
  const timer = setTimeout(async () => {
    console.log(`${label} TIMEOUT (${Math.round(ms / 1000)}s)`);
    await lifecycle.run();
    process.exit(2);
  }, ms);
  return () => clearTimeout(timer);
}

export function installSignalHandlers(lifecycle) {
  const handler = async () => {
    await lifecycle.run();
    process.exit(130);
  };
  process.once("SIGINT", handler);
  process.once("SIGTERM", handler);
}

export function attachSanitizedErrorListeners(redactor) {
  process.on("uncaughtException", (error) => {
    console.log(`FAIL uncaught error - ${redactor.error(error)}`);
    process.exitCode = 1;
  });
  process.on("unhandledRejection", (reason) => {
    console.log(`FAIL unhandled rejection - ${redactor.error(reason)}`);
    process.exitCode = 1;
  });
}
