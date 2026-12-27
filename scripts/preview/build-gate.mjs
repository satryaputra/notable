#!/usr/bin/env node
/**
 * Unprivileged eligibility gate for the hosted preview artifact build.
 *
 * Runs on pull_request events with read-only GITHUB_TOKEN permissions and no
 * deployment credentials. The actual allow/deny decision is delegated to the
 * shared pure policy in ./policy.mjs (`eligibility({pr, files, ciPassed,
 * trusted, enabled})`) so this module only gathers facts from GitHub's REST
 * API and fails closed whenever a fact cannot be established.
 *
 * GitHub Actions outputs:
 *   eligible, reason, merge_sha, artifact_name, pr_number, head_sha, base_sha
 * The artifact name includes run id and run attempt so uploads are immutable.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const BASE_BRANCH = "main";
export const ARTIFACT_PREFIX = "notable-preview";
export const REQUIRED_CHECK_NAMES = Object.freeze(["Build", "Unit tests", "Lint and format"]);
export const MAX_CI_ATTEMPTS = 60;
export const DEFAULT_CI_RETRY_MS = 15_000;
export const MAX_CI_RETRY_INTERVAL_MS = 30_000;
export const MAX_CI_WAIT_MS = 15 * 60 * 1000;
const defaultWait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SHA_RE = /^[0-9a-f]{40}$/;
const OUTPUT_KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const MAX_PAGES = 10;
const PAGE_SIZE = 100;

/** Automation kill switch: only the exact string "true" enables previews. */
export function parseEnabled(value) {
  return value === "true";
}

/** GitHub merge commits are lowercase 40-character SHAs. */
export function validateMergeSha(sha) {
  return typeof sha === "string" && SHA_RE.test(sha);
}

/** Only OWNER/MEMBER/COLLABORATOR human accounts are trusted. */
export function isTrustedAuthor(association, user = {}) {
  if (!["OWNER", "MEMBER", "COLLABORATOR"].includes(association)) return false;
  if (user?.type === "Bot") return false;
  const login = typeof user?.login === "string" ? user.login.toLowerCase() : "";
  return login !== "" && !login.endsWith("[bot]") && !login.startsWith("dependabot");
}

function timestampOf(entry) {
  const ms = Date.parse(entry?.updated_at ?? entry?.created_at ?? entry?.completed_at ?? "");
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * All required workflows must have completed successfully on the expected head
 * commit, with only the latest status per context considered (older pending
 * statuses do not block a context that has since succeeded).
 */
export function ciPassedFromChecks({ checkRuns = [], statuses = [] } = {}, expectedHeadSha = null) {
  const runs = Array.isArray(checkRuns) ? checkRuns : [];
  const state = Array.isArray(statuses) ? statuses : [];
  if (runs.length === 0) return { passed: false, reason: "ci-pending" };

  const sha = expectedHeadSha ?? runs.find((run) => run?.head_sha)?.head_sha ?? null;
  const byName = new Map();
  for (const run of runs) {
    if (!run || typeof run.name !== "string" || run.head_sha !== sha) continue;
    const existing = byName.get(run.name);
    if (!existing || timestampOf(run) >= timestampOf(existing)) byName.set(run.name, run);
  }
  for (const name of REQUIRED_CHECK_NAMES) {
    const run = byName.get(name);
    if (run?.status !== "completed") return { passed: false, reason: "ci-pending" };
    if (run.conclusion !== "success") return { passed: false, reason: "ci-failed" };
  }

  const latestStatuses = new Map();
  for (const status of state) {
    if (!status || typeof status.context !== "string") continue;
    const existing = latestStatuses.get(status.context);
    if (!existing || timestampOf(status) >= timestampOf(existing)) {
      latestStatuses.set(status.context, status);
    }
  }
  for (const status of latestStatuses.values()) {
    if (status.state === "pending" || status.state == null) {
      return { passed: false, reason: "ci-pending" };
    }
    if (status.state !== "success") return { passed: false, reason: "ci-failed" };
  }
  return { passed: true, reason: "ci-passed" };
}

/** Append sanitized key=value lines to a GitHub Actions output file. */
export function writeOutputs(outputs, file) {
  const lines = [];
  for (const [rawKey, rawValue] of Object.entries(outputs ?? {})) {
    if (!OUTPUT_KEY_RE.test(rawKey)) continue;
    const value = String(rawValue ?? "")
      .replace(/[\r\n\0]+/g, " ")
      .trim();
    lines.push(`${rawKey}=${value}\n`);
  }
  if (lines.length > 0) appendFileSync(file, lines.join(""), "utf8");
}

function failed(reason, overrides = {}) {
  return {
    eligible: false,
    reason,
    outputs: {
      eligible: "false",
      reason,
      ...overrides,
      artifact_name: "",
      merge_sha: "",
    },
  };
}

function positiveInt(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? String(n) : null;
}

/** Immutable artifact name for an exact PR, run id and run attempt. */
export function artifactName(prNumber, runId, runAttempt) {
  return `${ARTIFACT_PREFIX}-${prNumber}-${runId}-${runAttempt}`;
}

async function collectPages(apiGet, firstRoute, combine) {
  let accumulated = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const separator = firstRoute.includes("?") ? "&" : "?";
    const route = `${firstRoute}${separator}per_page=${PAGE_SIZE}&page=${page}`;
    const response = await apiGet(route);
    const chunk = Array.isArray(response)
      ? response
      : (response?.items ?? response?.check_runs ?? []);
    if (!Array.isArray(chunk)) throw new Error("unexpected paginated response");
    accumulated = combine(accumulated, chunk);
    if (chunk.length < PAGE_SIZE) return accumulated;
  }
  throw new Error("pagination limit exceeded");
}

/**
 * Gather REST facts, load the shared policy, and return the eligibility
 * decision plus sanitized GitHub Actions outputs.
 */
export async function decide(options = {}) {
  const {
    event,
    enabled,
    owner,
    repo,
    runId,
    runAttempt,
    apiGet,
    loadPolicy,
    wait = defaultWait,
    maxAttempts = MAX_CI_ATTEMPTS,
    retryDelayMs = DEFAULT_CI_RETRY_MS,
  } = options;

  if (!parseEnabled(enabled)) return failed("disabled");

  const eventPr = event?.pull_request;
  const prNumber = positiveInt(eventPr?.number);
  const runIdText = positiveInt(runId);
  const runAttemptText = positiveInt(runAttempt);
  if (!prNumber || !runIdText || !runAttemptText || typeof apiGet !== "function") {
    return failed("invalid-gate-input");
  }
  if (eventPr?.base?.ref !== BASE_BRANCH) return failed("wrong-base-branch");
  if (!validateMergeSha(eventPr.base?.sha)) return failed("missing-base-sha");
  // The payload can contain the previous merge. Recheck the run SHA against
  // the live PR on every attempt before the build verifies both parents.
  const mergeSha = options.runnerSha ?? eventPr.merge_commit_sha;
  if (!validateMergeSha(mergeSha)) return failed("missing-merge-sha");
  if (!validateMergeSha(eventPr.head?.sha)) return failed("missing-head-sha");

  const name = artifactName(prNumber, runIdText, runAttemptText);
  const identity = {
    pr_number: prNumber,
    head_sha: eventPr.head.sha,
    base_sha: typeof eventPr.base.sha === "string" ? eventPr.base.sha : "",
    merge_sha: mergeSha,
    artifact_name: name,
  };

  const attempts = Math.min(
    Math.max(positiveInt(maxAttempts) ?? MAX_CI_ATTEMPTS, 1),
    MAX_CI_ATTEMPTS,
  );
  const baseDelay = Math.max(positiveInt(retryDelayMs) ?? DEFAULT_CI_RETRY_MS, 1);

  let policy;
  try {
    if (typeof loadPolicy !== "function") throw new Error("missing policy loader");
    policy = await loadPolicy();
    if (typeof policy?.eligibility !== "function") throw new Error("missing eligibility");
  } catch {
    return failed("policy-unavailable", identity);
  }

  let pr;
  let files;
  let trusted;
  let ci = { passed: false, reason: "ci-pending" };
  let waitedMs = 0;
  try {
    const repoSlug = `${owner}/${repo}`;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const fresh = await apiGet(`/repos/${repoSlug}/pulls/${prNumber}`);
      if (!fresh || typeof fresh !== "object") throw new Error("missing PR response");
      const headChanged = fresh.head?.sha !== eventPr.head.sha;
      const baseChanged = fresh.base?.ref !== BASE_BRANCH || fresh.base?.sha !== eventPr.base.sha;
      const mergeChanged = fresh.merge_commit_sha !== mergeSha;
      if (headChanged || baseChanged || mergeChanged) {
        options.log?.(`PR mismatch: head=${headChanged} base=${baseChanged} merge=${mergeChanged}`);
        return failed("stale-pr", identity);
      }
      pr = fresh;
      files = await collectPages(
        apiGet,
        `/repos/${repoSlug}/pulls/${prNumber}/files`,
        (acc, chunk) => [...acc, ...chunk.map((file) => file?.filename ?? "")],
      );
      trusted = isTrustedAuthor(pr.author_association, pr.user);

      // Check non-CI eligibility before waiting, so ineligible PRs fail fast.
      const preflight = await policy.eligibility({
        pr,
        files,
        ciPassed: true,
        trusted,
        enabled: true,
      });
      if (preflight?.eligible !== true) {
        return failed(
          typeof preflight?.reason === "string" ? preflight.reason : "policy-unavailable",
          identity,
        );
      }

      const headSha = pr.head.sha;
      const checkResponse = await collectPages(
        apiGet,
        `/repos/${repoSlug}/commits/${headSha}/check-runs`,
        (acc, chunk) => ({
          total_count: (acc.total_count ?? 0) + chunk.length,
          check_runs: [...(acc.check_runs ?? []), ...chunk],
        }),
      );
      const checkRuns = Array.isArray(checkResponse)
        ? checkResponse
        : (checkResponse.check_runs ?? []);
      const statuses = await collectPages(
        apiGet,
        `/repos/${repoSlug}/commits/${headSha}/statuses`,
        (acc, chunk) => [...acc, ...chunk],
      );
      ci = ciPassedFromChecks({ checkRuns, statuses }, headSha);
      if (ci.passed || ci.reason !== "ci-pending") break;
      const remaining = MAX_CI_WAIT_MS - waitedMs;
      if (remaining <= 0 || attempt === attempts) break;
      const interval = Math.min(
        baseDelay * 2 ** Math.min(attempt - 1, 4),
        MAX_CI_RETRY_INTERVAL_MS,
      );
      const sleepMs = Math.min(interval, remaining);
      if (typeof wait !== "function") throw new Error("missing wait implementation");
      await wait(sleepMs);
      waitedMs += sleepMs;
    }
  } catch {
    return failed("api-unavailable", identity);
  }

  let decision;
  try {
    decision = await policy.eligibility({
      pr,
      files,
      ciPassed: ci.passed,
      trusted,
      enabled: parseEnabled(enabled),
    });
  } catch {
    return failed("policy-unavailable", identity);
  }

  const reason = typeof decision?.reason === "string" ? decision.reason : "policy-unavailable";
  if (decision?.eligible !== true) return failed(reason, identity);
  return {
    eligible: true,
    reason,
    outputs: {
      eligible: "true",
      reason,
      ...identity,
    },
  };
}

async function githubApiGet() {
  const token = process.env.GH_TOKEN;
  if (!token) throw new Error("missing GH_TOKEN");
  return async (route) => {
    const response = await fetch(`https://api.github.com${route}`, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "notable-preview-build-gate",
      },
    });
    if (!response.ok) throw new Error(`GitHub API ${response.status}`);
    return response.json();
  };
}

async function main() {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  const outputFile = process.env.GITHUB_OUTPUT;
  const [owner, repo] = String(process.env.GITHUB_REPOSITORY ?? "").split("/");
  if (!eventPath || !outputFile) throw new Error("missing GitHub event or output path");

  const event = JSON.parse(readFileSync(eventPath, "utf8"));
  const result = await decide({
    event,
    runnerSha: process.env.GITHUB_SHA,
    log: (message) => process.stdout.write(`${message}\n`),
    enabled: process.env.PREVIEW_ENABLED,
    owner,
    repo,
    runId: process.env.GITHUB_RUN_ID,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT,
    apiGet: await githubApiGet(),
    loadPolicy: async () => import("./policy.mjs"),
  });
  writeOutputs(result.outputs, outputFile);
  process.stdout.write(`preview gate: ${result.reason}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    process.stderr.write(`preview gate failed: ${error.message}\n`);
    if (process.env.GITHUB_OUTPUT) {
      writeOutputs(failed("gate-error").outputs, process.env.GITHUB_OUTPUT);
    }
  });
}
