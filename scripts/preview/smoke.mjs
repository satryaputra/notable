#!/usr/bin/env node
// Fail-closed HTTPS smoke probe for the Phase 1 private preview proof of
// concept (issue #62). It verifies that Cloudflare Access challenges an
// unauthenticated request, then probes the static private Worker response
// using Access service tokens. It never follows redirects, talks only to one
// exact stable Preview host, obeys a timeout and never prints credentials.

import { readFileSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";
import {
  PREVIEW_BASE_DOMAIN,
  PROBE_BODY,
  PROBE_PATH,
  ROBOTS_TAG,
  STABLE_HOST_PATTERN,
} from "../../worker/preview-probe-constants.js";

export { PREVIEW_BASE_DOMAIN, PROBE_BODY, PROBE_PATH, ROBOTS_TAG, STABLE_HOST_PATTERN };
export const ACCESS_LOGIN_HOST = "satryaputra.cloudflareaccess.com";
export const ACCESS_LOGIN_PATH_PREFIX = "/cdn-cgi/access/login/";
export const DEFAULT_TIMEOUT_MS = 10_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export class SmokeError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SmokeError";
    this.code = code;
  }
}

export function stableHostFromInput({ host, pr } = {}) {
  if (host !== undefined && pr !== undefined) {
    throw new SmokeError("INVALID_HOST", "specify either --host or --pr, not both");
  }
  if (host !== undefined) {
    if (typeof host !== "string" || !STABLE_HOST_PATTERN.test(host)) {
      throw new SmokeError("INVALID_HOST", "target must be an exact stable pr-N preview host");
    }
    return host;
  }
  const prText = typeof pr === "number" ? String(pr) : pr;
  if (typeof prText !== "string" || !/^[1-9][0-9]*$/.test(prText)) {
    throw new SmokeError("INVALID_HOST", "PR number must be a positive integer");
  }
  const candidate = `pr-${prText}.${PREVIEW_BASE_DOMAIN}`;
  if (!STABLE_HOST_PATTERN.test(candidate) || !Number.isSafeInteger(Number(prText))) {
    throw new SmokeError("INVALID_HOST", "PR number is out of range");
  }
  return candidate;
}

export function isVersionHost(host) {
  return (
    typeof host === "string" &&
    /^[a-f0-9]{8}$/.test(host.split(".")[0]) &&
    host.slice(8) === `.${PREVIEW_BASE_DOMAIN}`
  );
}

export function isAccessLoginRedirect(response, expectedHost) {
  if (!REDIRECT_STATUSES.has(response.status)) return false;
  if (!STABLE_HOST_PATTERN.test(expectedHost) && !isVersionHost(expectedHost)) return false;
  const location = response.headers.get("location");
  if (!location) return false;
  let url;
  try {
    url = new URL(location);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    url.hostname === ACCESS_LOGIN_HOST &&
    url.port === "" &&
    url.hash === "" &&
    url.pathname === `${ACCESS_LOGIN_PATH_PREFIX}${expectedHost}`
  );
}

function withTimeout(promise, timeoutMs, code) {
  let timer;
  return new Promise((resolve, reject) => {
    timer = setTimeout(
      () => reject(new SmokeError(code, `request timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function fetchOnce(url, headers, timeoutMs, fetchImpl) {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    return await fetchImpl(url, {
      method: "GET",
      headers,
      redirect: "manual",
      cache: "no-store",
      signal,
    });
  } catch (error) {
    if (signal.aborted || error?.name === "TimeoutError" || error?.name === "AbortError") {
      throw new SmokeError("TIMEOUT", `request timed out after ${timeoutMs}ms`);
    }
    throw new SmokeError("NETWORK_ERROR", "HTTPS probe request failed");
  }
}

function robotsTokens(value) {
  return new Set(
    String(value ?? "")
      .toLowerCase()
      .split(",")
      .map((token) => token.trim())
      .filter(Boolean),
  );
}

export async function runSmoke(options = {}) {
  const host = stableHostFromInput(options);
  const expectedAllowedHost = options.expectedAllowedHost;
  if (expectedAllowedHost !== undefined && expectedAllowedHost !== host) {
    throw new SmokeError("HOST_NOT_ALLOWED", "host does not match the configured preview host");
  }

  const clientId = options.clientId;
  const clientSecret = options.clientSecret;
  if (
    typeof clientId !== "string" ||
    clientId.trim() === "" ||
    typeof clientSecret !== "string" ||
    clientSecret.trim() === ""
  ) {
    throw new SmokeError("MISSING_CREDENTIALS", "Access service token credentials are required");
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new SmokeError("INVALID_TIMEOUT", "timeout must be a positive integer in milliseconds");
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = `https://${host}${PROBE_PATH}`;

  // Phase 1: unauthenticated HTTPS Access challenge. No service credentials.
  // Only the exact Access login redirect proves Access is enforcing this host.
  const challengeResponse = await fetchOnce(url, {}, timeoutMs, fetchImpl);
  if (!isAccessLoginRedirect(challengeResponse, host)) {
    if (REDIRECT_STATUSES.has(challengeResponse.status)) {
      // Never follow a redirect: credentials must not leave the exact stable host.
      throw new SmokeError("UNEXPECTED_REDIRECT", "refused to follow an unexpected redirect");
    }
    if (challengeResponse.status === 200) {
      throw new SmokeError(
        "ACCESS_NOT_ENFORCED",
        "preview answered 200 without an Access challenge",
      );
    }
    throw new SmokeError("UNEXPECTED_ACCESS_STATUS", "unexpected Access status");
  }

  // Phase 2: authenticated static probe on the same exact stable host only,
  // after the Access challenge has been verified.
  const headers = {
    "CF-Access-Client-Id": clientId,
    "CF-Access-Client-Secret": clientSecret,
  };
  const probeResponse = await fetchOnce(url, headers, timeoutMs, fetchImpl);
  if (REDIRECT_STATUSES.has(probeResponse.status)) {
    throw new SmokeError("UNEXPECTED_REDIRECT", "refused to follow an unexpected redirect");
  }
  if (probeResponse.status !== 200) {
    throw new SmokeError("PROBE_FAILED", "authenticated probe failed");
  }

  const tokens = robotsTokens(probeResponse.headers.get("x-robots-tag"));
  if (!tokens.has("noindex") || !tokens.has("nofollow")) {
    throw new SmokeError("PROBE_FAILED", "authenticated probe is missing noindex, nofollow");
  }

  const body = await withTimeout(probeResponse.text(), timeoutMs, "TIMEOUT");
  if (body !== PROBE_BODY || body.includes(clientId) || body.includes(clientSecret)) {
    throw new SmokeError("PROBE_FAILED", "authenticated probe returned an unexpected body");
  }

  return {
    ok: true,
    host,
    url,
    accessChallenge: { mode: "redirect" },
    probe: { status: 200, robotsTag: ROBOTS_TAG },
  };
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === "--host" || flag === "--pr" || flag === "--timeout-ms" || flag === "--config") {
      if (value === undefined || value.startsWith("--")) {
        throw new SmokeError("INVALID_ARGS", `missing value for ${flag}`);
      }
      options[flag] = value;
      i += 1;
    } else {
      throw new SmokeError("INVALID_ARGS", `unknown argument ${flag}`);
    }
  }
  return options;
}

function readConfigAllowedHost(configPath) {
  const raw = readFileSync(configPath, "utf8");
  const matches = raw
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .map((line) => /^PREVIEW_ALLOWED_HOST\s*=\s*"([^"]+)"\s*$/.exec(line)?.[1])
    .filter(Boolean);
  if (matches.length !== 1 || !STABLE_HOST_PATTERN.test(matches[0])) {
    throw new SmokeError("CONFIG_HOST_INVALID", "config must declare exactly one stable pr-N host");
  }
  return matches[0];
}

async function main(argv = process.argv.slice(2)) {
  try {
    const args = parseArgs(argv);
    const expectedAllowedHost = args["--config"]
      ? readConfigAllowedHost(args["--config"])
      : undefined;
    const result = await runSmoke({
      host: args["--host"],
      pr: args["--pr"],
      expectedAllowedHost,
      timeoutMs: args["--timeout-ms"] ? Number(args["--timeout-ms"]) : DEFAULT_TIMEOUT_MS,
      clientId: process.env.PREVIEW_ACCESS_CLIENT_ID,
      clientSecret: process.env.PREVIEW_ACCESS_CLIENT_SECRET,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    const code = error instanceof SmokeError ? error.code : "SMOKE_FAILED";
    const message = error instanceof SmokeError ? error.message : "smoke probe failed";
    console.error(`${code}: ${message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
