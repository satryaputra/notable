import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getPlatformProxy } from "wrangler";
import { consumeHostedRateLimit } from "./hosted-rate-limit";
import type { Env } from "./types";

// Local D1 rehearsal for hosted request throttles. Concurrent consumers
// must not overshoot a bucket because D1 applies one conditional upsert.

const ROOT = process.cwd();
const WRANGLER_BIN = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const WRANGLER_CONFIG = path.join(ROOT, "wrangler.toml");
const LIMIT = 5;
const WINDOW_MS = 60_000;

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

let tempRoot = "";
let persistDir = "";
let emptyEnvFile = "";
let proxy: Awaited<ReturnType<typeof getPlatformProxy>> | null = null;
let env: Env;

function wranglerEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CI: "1",
    WRANGLER_SEND_METRICS: "false",
    NO_UPDATE_NOTIFIER: "1",
  };
}

async function openProxy(): Promise<void> {
  proxy = await getPlatformProxy({
    configPath: WRANGLER_CONFIG,
    persist: { path: path.join(persistDir, "v3") },
    remoteBindings: false,
    envFiles: [emptyEnvFile],
  });
  env = proxy.env as Env;
}

beforeAll(async () => {
  tempRoot = mkdtempSync(path.join(tmpdir(), "notable-hosted-rate-limit-"));
  persistDir = path.join(tempRoot, "state");
  emptyEnvFile = path.join(tempRoot, "empty.env");
  mkdirSync(persistDir, { recursive: true });
  writeFileSync(emptyEnvFile, "");
  execFileSync(
    process.execPath,
    [
      WRANGLER_BIN,
      "d1",
      "migrations",
      "apply",
      "DB",
      "--config",
      WRANGLER_CONFIG,
      "--local",
      "--persist-to",
      persistDir,
    ],
    {
      cwd: ROOT,
      env: wranglerEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  await openProxy();
}, 120_000);

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM hosted_rate_limits").run();
});

afterAll(async () => {
  await proxy?.dispose();
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

describe("hosted rate limit consumption", () => {
  it("lets only the configured number of concurrent requests consume an empty bucket", async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        consumeHostedRateLimit(env, "empty-bucket", LIMIT, WINDOW_MS),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(LIMIT);
    expect(results.filter((allowed) => !allowed)).toHaveLength(20 - LIMIT);
  });

  it("lets only one concurrent request consume a nearly exhausted bucket", async () => {
    for (let i = 0; i < LIMIT - 1; i += 1) {
      expect(await consumeHostedRateLimit(env, "nearly-full", LIMIT, WINDOW_MS)).toBe(true);
    }
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        consumeHostedRateLimit(env, "nearly-full", LIMIT, WINDOW_MS),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results.filter((allowed) => !allowed)).toHaveLength(11);
  });
});
