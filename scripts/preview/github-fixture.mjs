import assert from "node:assert/strict";

const HEAD = "1111111111111111111111111111111111111111";
const BASE = "2222222222222222222222222222222222222222";
const MERGE = "3333333333333333333333333333333333333333";
const NEW_HEAD = "4444444444444444444444444444444444444444";
const NEW_MERGE = "5555555555555555555555555555555555555555";
const NEW_BASE = "6666666666666666666666666666666666666666";
const REPO = "satryaputra/notable";
const PR = 62;
const WORKFLOW_ID = 4242;
const RUN_ID = 777;
const RUN_ATTEMPT = 2;
const ARTIFACT_ID = 9001;
const ARTIFACT_NAME = `notable-preview-${PR}-${RUN_ID}-${RUN_ATTEMPT}`;
const FUTURE = "2099-01-01T00:00:00Z";

function pr(overrides = {}) {
  return {
    number: PR,
    state: "open",
    draft: false,
    merged: false,
    closed_at: null,
    title: "Add private previews",
    body: "",
    user: { login: "satryaputra", type: "User" },
    author_association: "OWNER",
    labels: [],
    merge_commit_sha: MERGE,
    head: { ref: "feature/preview-build", sha: HEAD, repo: { full_name: REPO } },
    base: { ref: "main", sha: BASE, repo: { full_name: REPO } },
    ...overrides,
  };
}

function checkRun(name, overrides = {}) {
  return {
    name,
    head_sha: HEAD,
    status: "completed",
    conclusion: "success",
    ...overrides,
  };
}

function workflowRun(overrides = {}) {
  return {
    id: RUN_ID,
    workflow_id: WORKFLOW_ID,
    run_attempt: RUN_ATTEMPT,
    event: "pull_request",
    status: "completed",
    conclusion: "success",
    head_sha: HEAD,
    head_branch: "feature/preview-build",
    head_repository: { full_name: REPO },
    pull_requests: [
      {
        number: PR,
        head: { sha: HEAD, repo: { full_name: REPO } },
        base: { sha: BASE, repo: { full_name: REPO } },
      },
    ],
    actor: { login: "satryaputra", type: "User" },
    ...overrides,
  };
}

function artifact(overrides = {}) {
  return {
    id: ARTIFACT_ID,
    name: ARTIFACT_NAME,
    expired: false,
    expires_at: FUTURE,
    workflow_run: { id: RUN_ID, run_attempt: RUN_ATTEMPT, head_sha: HEAD },
    ...overrides,
  };
}

/**
 * In-memory stand-in for the GitHub REST API with no network or I/O.
 * Mutators let a test change a fact between requests (e.g. stale PR identity).
 */
function fakeGithub(overrides = {}) {
  const state = {
    prRecord: pr(),
    files: ["src/app/App.tsx"],
    checkRuns: [checkRun("Build"), checkRun("Unit tests"), checkRun("Lint and format")],
    statuses: [],
    workflows: [
      { id: 1111, path: ".github/workflows/test.yml", name: "Unit tests" },
      { id: WORKFLOW_ID, path: ".github/workflows/preview-build.yml", name: "Preview build" },
    ],
    runs: [workflowRun({ id: RUN_ID, run_attempt: 1, conclusion: "failure" }), workflowRun()],
    artifacts: [artifact()],
    mainSha: BASE,
    mergeCommit: { sha: MERGE, parents: [{ sha: BASE }, { sha: HEAD }] },
    useRunsFallback: false,
    ...overrides,
  };
  const calls = [];
  const mutators = new Map();

  function paginate(pathname, params, items, key) {
    const perPage = Number(params.get("per_page"));
    const page = Number(params.get("page"));
    assert.equal(perPage, 100, `expected per_page=100 for ${pathname}`);
    assert.ok(page >= 1);
    const slice = items.slice((page - 1) * perPage, page * perPage);
    return key ? { total_count: items.length, [key]: slice } : slice;
  }

  const request = async (path, options) => {
    calls.push({ path, options });
    const [pathname, query] = path.split("?");
    const params = new URLSearchParams(query ?? "");
    const mutate = mutators.get(pathname);
    if (mutate) mutate();

    if (pathname === `/pulls/${PR}`) return state.prRecord;
    if (pathname === `/pulls/${PR}/files`) {
      return paginate(
        pathname,
        params,
        state.files.map((filename) => ({ filename })),
      );
    }
    if (pathname === `/commits/${HEAD}/check-runs`) {
      return paginate(pathname, params, state.checkRuns, "check_runs");
    }
    if (pathname === `/commits/${HEAD}/statuses`) {
      return paginate(pathname, params, state.statuses);
    }
    if (pathname === "/actions/workflows") {
      return paginate(pathname, params, state.workflows, "workflows");
    }
    if (pathname === `/actions/workflows/${WORKFLOW_ID}/runs`) {
      if (state.useRunsFallback) {
        const error = new Error("GitHub API 404");
        error.status = 404;
        throw error;
      }
      assert.equal(params.get("event"), "pull_request");
      return paginate(pathname, params, state.runs, "workflow_runs");
    }
    if (pathname === "/actions/runs" && params.get("workflow_id") === String(WORKFLOW_ID)) {
      assert.equal(params.get("event"), "pull_request");
      return paginate(pathname, params, state.runs, "workflow_runs");
    }
    if (pathname === `/actions/runs/${RUN_ID}/artifacts`) {
      return paginate(pathname, params, state.artifacts, "artifacts");
    }
    if (pathname === "/commits/main") return { sha: state.mainSha };
    if (pathname === `/commits/${MERGE}`) return state.mergeCommit;

    const error = new Error(`GitHub API 404: ${pathname}`);
    error.status = 404;
    throw error;
  };

  return {
    state,
    calls,
    request,
    on(pathname, fn) {
      mutators.set(pathname, fn);
    },
  };
}

function expectedShape() {
  return {
    repository: REPO,
    pr_number: PR,
    head_sha: HEAD,
    base_sha: BASE,
    merge_sha: MERGE,
    run_id: String(RUN_ID),
    run_attempt: String(RUN_ATTEMPT),
    artifact_name: ARTIFACT_NAME,
    workflow_conclusion: "success",
    trusted: true,
    eligible: true,
    enabled: "true",
    author_association: "OWNER",
    author: { login: "satryaputra", type: "User" },
  };
}

export {
  ARTIFACT_ID,
  ARTIFACT_NAME,
  artifact,
  BASE,
  checkRun,
  expectedShape,
  FUTURE,
  fakeGithub,
  HEAD,
  MERGE,
  NEW_BASE,
  NEW_HEAD,
  NEW_MERGE,
  PR,
  pr,
  REPO,
  RUN_ATTEMPT,
  RUN_ID,
  WORKFLOW_ID,
  workflowRun,
};
