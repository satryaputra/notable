#!/usr/bin/env node
/**
 * Resolve the current trusted preview artifact identity from GitHub REST facts.
 *
 * This module is a pure fact-gathering and verification layer over the existing
 * unprivileged gate (./build-gate.mjs) and shared policy (./policy.mjs). It
 * never executes, imports or evaluates anything derived from PR data, never
 * sleeps, never performs network I/O itself, and returns null (fail closed)
 * whenever a required fact is missing, stale, ambiguous or untrusted.
 *
 * `sourceForPr({ prNumber, request })` receives a caller-supplied `request(path,
 * options?)` that takes repository-relative paths (for example `/pulls/62`,
 * `/actions/workflows`, `/commits/main`) and returns parsed JSON, throwing an
 * error with `.status` on HTTP failures.
 */
import {
  artifactName,
  BASE_BRANCH,
  decide,
  isTrustedAuthor,
  validateMergeSha,
} from "./build-gate.mjs";
import * as policy from "./policy.mjs";

const OWNER_REPO = policy.OWNER_REPO;
const [OWNER, REPO] = OWNER_REPO.split("/");
const PREVIEW_WORKFLOW_PATHS = new Set([
  ".github/workflows/preview-build.yml",
  "preview-build.yml",
]);
const PER_PAGE = 100;
const MAX_PAGES = 10;

/** Strict positive integer parsing for numeric IDs used in API routes. */
function positiveInt(value) {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === "string" && /^[1-9][0-9]*$/.test(value)) {
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

function timestampOf(run) {
  const ms = Date.parse(run?.run_started_at ?? run?.created_at ?? "");
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Adapt `request` to the `/repos/{owner}/{repo}/...` routes used by `decide`.
 * Only validated positive integers and SHAs ever reach the resulting path.
 */
function repoRelativeRequest(request) {
  const prefix = `/repos/${OWNER_REPO}`;
  return async (route) => {
    if (typeof route !== "string" || !route.startsWith(`${prefix}/`)) {
      throw new Error("unexpected GitHub route");
    }
    const relative = route.slice(prefix.length);
    if (!relative.startsWith("/pulls/") && !relative.startsWith("/commits/")) {
      throw new Error("unexpected GitHub route");
    }
    return request(relative);
  };
}

/** Collect all pages of a GitHub list endpoint, failing closed on truncation. */
async function collectPages(request, route, key, query = "") {
  const items = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const separator = route.includes("?") ? "&" : "?";
    const extra = query ? `${query}&` : "";
    const response = await request(`${route}${separator}${extra}per_page=${PER_PAGE}&page=${page}`);
    const chunk = response?.[key];
    if (!Array.isArray(chunk)) throw new Error("unexpected paginated response");
    items.push(...chunk);
    const total = positiveInt(response.total_count);
    if (chunk.length < PER_PAGE) {
      if (total !== null && total > items.length) throw new Error("truncated pagination");
      return items;
    }
    if (total !== null && total > items.length && page === MAX_PAGES) {
      throw new Error("pagination limit exceeded");
    }
  }
  throw new Error("pagination limit exceeded");
}

function assertFreshPrShape(pr, prNumber) {
  if (!pr || typeof pr !== "object" || Array.isArray(pr)) throw new Error("invalid PR response");
  if (positiveInt(pr.number) !== prNumber) throw new Error("PR number mismatch");
  if (pr.state !== "open" || pr.merged === true || pr.closed_at != null) {
    throw new Error("PR is not open");
  }
  if (pr.draft === true) throw new Error("draft PR");
  if (pr.base?.ref !== BASE_BRANCH) throw new Error("wrong base branch");
  if (pr.base?.repo?.full_name !== OWNER_REPO || pr.head?.repo?.full_name !== OWNER_REPO) {
    throw new Error("untrusted repository");
  }
  for (const sha of [pr.head?.sha, pr.base?.sha, pr.merge_commit_sha]) {
    if (!validateMergeSha(sha)) throw new Error("invalid PR SHA");
  }
  if (!isTrustedAuthor(pr.author_association, pr.user)) throw new Error("untrusted author");
}

/** Resolve the single workflow whose path is exactly preview-build.yml. */
async function findWorkflowId(request) {
  const workflows = await collectPages(request, "/actions/workflows", "workflows");
  const matches = workflows.filter((entry) => PREVIEW_WORKFLOW_PATHS.has(entry?.path));
  if (matches.length !== 1) throw new Error("preview workflow not unique");
  const id = positiveInt(matches[0].id);
  if (id === null) throw new Error("invalid workflow id");
  return id;
}

function matchesAssociatedPr(run, pr) {
  if (run.head_repository?.full_name !== OWNER_REPO) return false;
  for (const actor of [run.actor, run.triggering_actor]) {
    if (!actor) continue;
    if (actor.type === "Bot") return false;
    const login = typeof actor.login === "string" ? actor.login.toLowerCase() : "";
    if (login.endsWith("[bot]") || login.startsWith("dependabot")) return false;
  }
  if (Array.isArray(run.pull_requests)) {
    return run.pull_requests.some((entry) => {
      if (positiveInt(entry?.number) !== pr.number) return false;
      if (entry.head?.sha !== undefined && entry.head.sha !== pr.head.sha) return false;
      if (entry.base?.sha !== undefined && entry.base.sha !== pr.base.sha) return false;
      if (entry.head?.repo?.full_name !== undefined && entry.head.repo.full_name !== OWNER_REPO) {
        return false;
      }
      if (entry.base?.repo?.full_name !== undefined && entry.base.repo.full_name !== OWNER_REPO) {
        return false;
      }
      return true;
    });
  }
  return false;
}

async function fetchRuns(request, workflowId, head) {
  try {
    return await collectPages(
      request,
      `/actions/workflows/${workflowId}/runs`,
      "workflow_runs",
      `event=pull_request&head_sha=${head}`,
    );
  } catch {
    return collectPages(
      request,
      "/actions/runs",
      "workflow_runs",
      `workflow_id=${workflowId}&event=pull_request&head_sha=${head}`,
    );
  }
}

/** Find the latest attempt of the latest successful pull_request build of this merge SHA. */
async function selectRun(request, workflowId, pr) {
  const runs = await fetchRuns(request, workflowId, pr.head.sha);
  const latestByRun = new Map();
  for (const run of runs) {
    if (!run || typeof run !== "object" || Array.isArray(run)) continue;
    const id = positiveInt(run.id);
    const attempt = positiveInt(run.run_attempt);
    if (id === null || attempt === null) continue;
    if (positiveInt(run.workflow_id) !== workflowId) continue;
    if (run.event !== "pull_request") continue;
    if (run.head_sha !== pr.head.sha) continue;
    if (!matchesAssociatedPr(run, pr)) continue;
    const existing = latestByRun.get(id);
    if (!existing || attempt > existing.attempt) latestByRun.set(id, { run, attempt });
  }
  const latest = [...latestByRun.values()].sort(
    (a, b) =>
      timestampOf(b.run) - timestampOf(a.run) || positiveInt(b.run.id) - positiveInt(a.run.id),
  );
  const chosen = latest[0]?.run;
  if (chosen?.status !== "completed" || chosen.conclusion !== "success")
    throw new Error("no successful preview build run");
  return { id: positiveInt(chosen.id), run_attempt: positiveInt(chosen.run_attempt) };
}

/** Confirm current main head and both parents of the synthetic GitHub merge commit. */
async function verifyMainAndParents(request, pr) {
  const main = await request("/commits/main");
  const mainSha = main?.sha;
  if (!validateMergeSha(mainSha) || mainSha !== pr.base.sha) {
    throw new Error("main head moved");
  }
  const merge = await request(`/commits/${pr.merge_commit_sha}`);
  if (merge?.sha !== undefined && merge.sha !== pr.merge_commit_sha) {
    throw new Error("merge commit mismatch");
  }
  const parents = Array.isArray(merge?.parents) ? merge.parents : [];
  if (
    parents.length !== 2 ||
    !validateMergeSha(parents[0]?.sha) ||
    !validateMergeSha(parents[1]?.sha) ||
    parents[0].sha !== mainSha ||
    parents[1].sha !== pr.head.sha
  ) {
    throw new Error("invalid merge parents");
  }
}

/** Require one unique, unexpired, immutable artifact from the exact build run. */
async function selectArtifact(request, pr, run) {
  const name = artifactName(pr.number, run.id, run.run_attempt);
  const artifacts = await collectPages(request, `/actions/runs/${run.id}/artifacts`, "artifacts");
  const matches = artifacts.filter((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    if (item.name !== name) return false;
    if (item.expired !== false) return false;
    for (const key of ["expires_at", "expired_at"]) {
      const raw = item[key];
      if (raw === undefined || raw === null) continue;
      const expires = Date.parse(raw);
      if (!Number.isFinite(expires) || expires <= Date.now()) return false;
    }
    if (item.workflow_run?.id !== undefined && positiveInt(item.workflow_run.id) !== run.id) {
      return false;
    }
    if (
      item.workflow_run?.run_attempt !== undefined &&
      positiveInt(item.workflow_run.run_attempt) !== run.run_attempt
    ) {
      return false;
    }
    if (item.workflow_run?.head_sha !== undefined && item.workflow_run.head_sha !== pr.head.sha) {
      return false;
    }
    return true;
  });
  if (matches.length !== 1) throw new Error("preview artifact not unique and unexpired");
  const artifactId = matches[0].id;
  if (positiveInt(artifactId) === null) throw new Error("invalid artifact id");
  return { artifactId, name };
}

/**
 * Return `{ expected, artifactId }` for the current trusted preview build, or
 * null when the PR is ineligible or no current trusted successful build exists.
 */
export async function sourceForPr({ prNumber: rawPrNumber, request } = {}) {
  try {
    const prNumber = positiveInt(rawPrNumber);
    if (prNumber === null || typeof request !== "function") return null;

    const pr = await request(`/pulls/${prNumber}`);
    assertFreshPrShape(pr, prNumber);

    const workflowId = await findWorkflowId(request);
    const run = await selectRun(request, workflowId, pr);

    const decision = await decide({
      event: { pull_request: pr },
      enabled: "true",
      owner: OWNER,
      repo: REPO,
      runId: run.id,
      runAttempt: run.run_attempt,
      apiGet: repoRelativeRequest(request),
      loadPolicy: async () => policy,
      maxAttempts: 1,
      retryDelayMs: 1,
      wait: async () => {
        throw new Error("no waits");
      },
    });
    if (decision.eligible !== true) return null;
    if (decision.outputs.merge_sha !== pr.merge_commit_sha) return null;
    if (decision.outputs.artifact_name !== artifactName(prNumber, run.id, run.run_attempt)) {
      return null;
    }

    await verifyMainAndParents(request, pr);
    const { artifactId, name } = await selectArtifact(request, pr, run);

    const expected = {
      repository: OWNER_REPO,
      pr_number: prNumber,
      head_sha: pr.head.sha,
      base_sha: pr.base.sha,
      merge_sha: pr.merge_commit_sha,
      run_id: String(run.id),
      run_attempt: String(run.run_attempt),
      artifact_name: name,
      workflow_conclusion: "success",
      trusted: true,
      eligible: true,
      enabled: "true",
      author_association: pr.author_association,
      author: { login: pr.user.login, type: pr.user.type },
    };
    return { expected, artifactId };
  } catch {
    return null;
  }
}
