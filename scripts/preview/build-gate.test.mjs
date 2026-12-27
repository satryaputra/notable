import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
  ciPassedFromChecks,
  decide,
  isTrustedAuthor,
  MAX_CI_RETRY_INTERVAL_MS,
  MAX_CI_WAIT_MS,
  parseEnabled,
  REQUIRED_CHECK_NAMES,
  validateMergeSha,
  writeOutputs,
} from "./build-gate.mjs";

const HEAD = "1111111111111111111111111111111111111111";
const BASE = "2222222222222222222222222222222222222222";
const MERGE = "3333333333333333333333333333333333333333";
const REPO = "satryaputra/notable";

function pr(overrides = {}) {
  return {
    number: 62,
    state: "open",
    draft: false,
    merged: false,
    title: "Add private preview builds",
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

// Faithful to the eligibility({pr, files, ciPassed, trusted, enabled}) contract
// in scripts/preview/policy.mjs, developed in parallel.
function contractPolicy(result = { eligible: true, reason: "eligible" }) {
  let lastInput;
  return {
    lastInput: () => lastInput,
    eligibility: async (input) => {
      lastInput = input;
      return result;
    },
  };
}

function defaultApi(
  prRecord = pr(),
  { files = ["src/app/App.tsx"], checkRuns, statuses = [] } = {},
) {
  const runs = checkRuns ?? [
    checkRun("Build"),
    checkRun("Unit tests"),
    checkRun("Lint and format"),
  ];
  return async (route) => {
    if (route === `/repos/${REPO}/pulls/${prRecord.number}`) return prRecord;
    if (route.startsWith(`/repos/${REPO}/pulls/${prRecord.number}/files`)) {
      return files.map((filename) => ({ filename }));
    }
    if (route.startsWith(`/repos/${REPO}/commits/${prRecord.head.sha}/check-runs`)) {
      return { total_count: runs.length, check_runs: runs };
    }
    if (route.startsWith(`/repos/${REPO}/commits/${prRecord.head.sha}/statuses`)) {
      return statuses;
    }
    throw new Error(`unexpected API route: ${route}`);
  };
}

function decisionOptions(overrides = {}) {
  const policy = overrides.loadPolicy ? null : contractPolicy();
  return {
    event: { pull_request: pr() },
    enabled: "true",
    owner: "satryaputra",
    repo: "notable",
    runId: "12345",
    runAttempt: "1",
    apiGet: defaultApi(),
    loadPolicy: async () => policy ?? overrides.loadPolicy,
    wait: async () => {},
    ...overrides,
  };
}

describe("trusted author policy from base", () => {
  it("trusts only OWNER, MEMBER and COLLABORATOR associations", () => {
    for (const association of ["OWNER", "MEMBER", "COLLABORATOR"]) {
      assert.equal(isTrustedAuthor(association, { login: "dev", type: "User" }), true);
    }
    for (const association of ["CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "NONE", undefined]) {
      assert.equal(isTrustedAuthor(association, { login: "dev", type: "User" }), false);
    }
  });

  it("never trusts Bot accounts even with a collaborator association", () => {
    assert.equal(isTrustedAuthor("MEMBER", { login: "dependabot[bot]", type: "Bot" }), false);
  });

  it("enables automation only on the exact string true", () => {
    assert.equal(parseEnabled("true"), true);
    for (const value of ["false", "TRUE", "1", "", undefined]) {
      assert.equal(parseEnabled(value), false);
    }
  });

  it("requires a 40-character lowercase merge SHA", () => {
    assert.equal(validateMergeSha(MERGE), true);
    assert.equal(validateMergeSha("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"), false);
    assert.equal(validateMergeSha("abc123"), false);
    assert.equal(validateMergeSha(null), false);
  });
});

describe("CI conclusion for the current head commit", () => {
  it("passes only when all required workflows succeeded with no pending or failing checks", () => {
    assert.deepEqual(
      ciPassedFromChecks({
        checkRuns: [checkRun("Build"), checkRun("Unit tests"), checkRun("Lint and format")],
        statuses: [],
      }),
      { passed: true, reason: "ci-passed" },
    );
  });

  it("rejects missing, pending, failing or mismatched head check runs", () => {
    assert.equal(
      ciPassedFromChecks({ checkRuns: [checkRun("Build"), checkRun("Unit tests")], statuses: [] })
        .reason,
      "ci-pending",
    );
    assert.equal(
      ciPassedFromChecks({
        checkRuns: [
          checkRun("Build"),
          checkRun("Unit tests"),
          checkRun("Lint and format", { status: "in_progress", conclusion: null }),
        ],
        statuses: [],
      }).passed,
      false,
    );
    assert.equal(
      ciPassedFromChecks({
        checkRuns: [
          checkRun("Build", { conclusion: "failure" }),
          checkRun("Unit tests"),
          checkRun("Lint and format"),
        ],
        statuses: [],
      }).reason,
      "ci-failed",
    );
    assert.equal(
      ciPassedFromChecks({
        checkRuns: [
          checkRun("Build", { head_sha: HEAD }),
          checkRun("Unit tests", { head_sha: HEAD }),
          checkRun("Lint and format", { head_sha: BASE }),
        ],
        statuses: [],
      }).reason,
      "ci-pending",
    );
    assert.equal(
      ciPassedFromChecks({
        checkRuns: [checkRun("Build"), checkRun("Unit tests"), checkRun("Lint and format")],
        statuses: [{ state: "pending", context: "external" }],
      }).reason,
      "ci-pending",
    );
  });
});

describe("expected head SHA and superseded statuses", () => {
  it("requires all three checks on the expected head SHA, ignoring older runs", () => {
    const expected = "8888888888888888888888888888888888888888";
    const older = checkRun("Unit tests", { head_sha: HEAD });
    assert.deepEqual(
      ciPassedFromChecks(
        {
          checkRuns: [
            older,
            checkRun("Build", { head_sha: expected }),
            checkRun("Lint and format", { head_sha: expected }),
          ],
          statuses: [],
        },
        expected,
      ),
      { passed: false, reason: "ci-pending" },
    );
    assert.deepEqual(
      ciPassedFromChecks(
        {
          checkRuns: [
            older,
            checkRun("Build", { head_sha: expected }),
            checkRun("Unit tests", { head_sha: expected }),
            checkRun("Lint and format", { head_sha: expected }),
          ],
          statuses: [],
        },
        expected,
      ),
      { passed: true, reason: "ci-passed" },
    );
  });

  it("uses the latest status per context even when prior pending statuses remain", () => {
    const older = "2026-12-27T06:00:00Z";
    const newer = "2026-12-27T06:05:00Z";
    const runs = [checkRun("Build"), checkRun("Unit tests"), checkRun("Lint and format")];
    for (const statuses of [
      [
        { context: "external", state: "pending", created_at: older },
        { context: "external", state: "success", created_at: newer },
      ],
      [
        { context: "external", state: "success", created_at: newer },
        { context: "external", state: "pending", created_at: older },
      ],
    ]) {
      assert.deepEqual(ciPassedFromChecks({ checkRuns: runs, statuses }, HEAD), {
        passed: true,
        reason: "ci-passed",
      });
    }
    assert.equal(
      ciPassedFromChecks(
        {
          checkRuns: runs,
          statuses: [
            { context: "external", state: "success", created_at: older },
            { context: "external", state: "pending", created_at: newer },
          ],
        },
        HEAD,
      ).reason,
      "ci-pending",
    );
  });
});

describe("preview build gate", () => {
  it("is disabled by default and never calls the policy or GitHub", async () => {
    let apiCalls = 0;
    let policyCalls = 0;
    const result = await decide(
      decisionOptions({
        enabled: "false",
        apiGet: async () => {
          apiCalls += 1;
          throw new Error("must not call API");
        },
        loadPolicy: async () => {
          policyCalls += 1;
          return contractPolicy();
        },
      }),
    );
    assert.equal(result.eligible, false);
    assert.equal(result.reason, "disabled");
    assert.equal(apiCalls, 0);
    assert.equal(policyCalls, 0);
  });

  it("passes the REST PR object, changed files, CI, trust and enabled to eligibility", async () => {
    const policy = contractPolicy();
    const result = await decide(decisionOptions({ loadPolicy: async () => policy }));

    assert.equal(result.eligible, true);
    assert.equal(result.reason, "eligible");
    assert.deepEqual(Object.keys(policy.lastInput()).sort(), [
      "ciPassed",
      "enabled",
      "files",
      "pr",
      "trusted",
    ]);
    assert.equal(policy.lastInput().pr.merge_commit_sha, MERGE);
    assert.equal(policy.lastInput().pr.number, 62);
    assert.deepEqual(policy.lastInput().files, ["src/app/App.tsx"]);
    assert.equal(policy.lastInput().ciPassed, true);
    assert.equal(policy.lastInput().trusted, true);
    assert.equal(policy.lastInput().enabled, true);
    assert.equal(result.outputs.merge_sha, MERGE);
    assert.equal(result.outputs.artifact_name, "notable-preview-62-12345-1");
  });

  it("propagates policy rejections with the exact reason and no artifact name", async () => {
    const result = await decide(
      decisionOptions({
        loadPolicy: async () => contractPolicy({ eligible: false, reason: "skip-preview" }),
      }),
    );
    assert.equal(result.eligible, false);
    assert.equal(result.reason, "skip-preview");
    assert.equal(result.outputs.artifact_name, "");
  });

  it("rejects a stale PR whose head or merge SHA changed since the event", async () => {
    const stale = pr({
      merge_commit_sha: MERGE,
      head: { ...pr().head, sha: "4444444444444444444444444444444444444444" },
    });
    const result = await decide(
      decisionOptions({
        event: { pull_request: pr() },
        apiGet: defaultApi(stale),
      }),
    );
    assert.equal(result.eligible, false);
    assert.equal(result.reason, "stale-pr");
  });

  it("pins a synchronize build to the runner even when the payload has an older merge", async () => {
    const event = { action: "synchronize", pull_request: pr({ merge_commit_sha: "b".repeat(40) }) };
    const current = await decide(decisionOptions({ event, runnerSha: MERGE }));
    assert.equal(current.eligible, true);
    assert.equal(current.outputs.merge_sha, MERGE);

    const stale = await decide(
      decisionOptions({ event: { pull_request: pr() }, runnerSha: "b".repeat(40) }),
    );
    assert.equal(stale.reason, "stale-pr");
  });

  it("uses the runner merge SHA for a null event SHA only when the live PR matches", async () => {
    const event = { pull_request: pr({ merge_commit_sha: null }) };
    const valid = await decide(decisionOptions({ event, runnerSha: MERGE }));
    assert.equal(valid.eligible, true);
    assert.equal(valid.outputs.merge_sha, MERGE);
    const stale = await decide(decisionOptions({ event, runnerSha: "a".repeat(40) }));
    assert.equal(stale.reason, "stale-pr");
  });

  it("fails closed when the merge SHA is absent or policy loading fails", async () => {
    const noMerge = await decide(
      decisionOptions({
        event: { pull_request: pr({ merge_commit_sha: null }) },
      }),
    );
    assert.equal(noMerge.eligible, false);
    assert.equal(noMerge.reason, "missing-merge-sha");

    const noPolicy = await decide(
      decisionOptions({
        loadPolicy: async () => {
          throw new Error("missing policy.mjs");
        },
      }),
    );
    assert.equal(noPolicy.eligible, false);
    assert.equal(noPolicy.reason, "policy-unavailable");
  });
});

describe("gate integrity and fail-closed behavior", () => {
  it("rejects when the live PR merge SHA changed since the event", async () => {
    const changedMerge = pr({ merge_commit_sha: "5555555555555555555555555555555555555555" });
    const result = await decide(
      decisionOptions({
        event: { pull_request: pr() },
        apiGet: defaultApi(changedMerge),
      }),
    );
    assert.equal(result.eligible, false);
    assert.equal(result.reason, "stale-pr");
    assert.equal(result.outputs.artifact_name, "");
  });

  it("rejects events not targeting main and fails closed when GitHub is unreachable", async () => {
    const offMain = await decide(
      decisionOptions({
        event: { pull_request: pr({ base: { ...pr().base, ref: "release" } }) },
      }),
    );
    assert.equal(offMain.eligible, false);
    assert.equal(offMain.reason, "wrong-base-branch");

    const unreachable = await decide(
      decisionOptions({
        apiGet: async () => {
          throw new Error("network down");
        },
      }),
    );
    assert.equal(unreachable.eligible, false);
    assert.equal(unreachable.reason, "api-unavailable");
    assert.equal(unreachable.outputs.artifact_name, "");
  });

  it("reports CI and trust facts honestly to the policy and exports full identity", async () => {
    const policy = contractPolicy();
    const failedCi = await decide(
      decisionOptions({
        loadPolicy: async () => policy,
        apiGet: defaultApi(pr(), {
          checkRuns: [
            checkRun("Build"),
            checkRun("Unit tests", { conclusion: "failure" }),
            checkRun("Lint and format"),
          ],
        }),
      }),
    );
    assert.equal(failedCi.eligible, true, "the gate delegates the final allow decision to policy");
    assert.equal(policy.lastInput().ciPassed, false);
    assert.equal(policy.lastInput().trusted, true);

    const untrusted = await decide(
      decisionOptions({
        loadPolicy: async () => policy,
        apiGet: defaultApi(pr({ author_association: "CONTRIBUTOR" })),
      }),
    );
    assert.equal(untrusted.eligible, true);
    assert.equal(policy.lastInput().trusted, false);
    assert.equal(untrusted.outputs.pr_number, "62");
    assert.equal(untrusted.outputs.head_sha, HEAD);
    assert.equal(untrusted.outputs.base_sha, BASE);
    assert.equal(untrusted.outputs.merge_sha, MERGE);
    assert.equal(untrusted.outputs.artifact_name, "notable-preview-62-12345-1");
  });
});

describe("bounded CI retries while pending", () => {
  function pendingRun(name) {
    return checkRun(name, { status: "in_progress", conclusion: null });
  }

  function virtualWaiter() {
    let elapsed = 0;
    const waits = [];
    return {
      waits,
      elapsed: () => elapsed,
      wait: async (ms) => {
        waits.push(ms);
        elapsed += ms;
      },
    };
  }

  function refusingWhenCiFailsPolicy() {
    let lastInput;
    return {
      lastInput: () => lastInput,
      eligibility: async (input) => {
        lastInput = input;
        return input.ciPassed
          ? { eligible: true, reason: "eligible" }
          : { eligible: false, reason: "ci-not-passed" };
      },
    };
  }

  it("retries pending CI with waits and fresh PR identity checks until green", async () => {
    const waits = [];
    let prChecks = 0;
    let ciChecks = 0;
    const policy = contractPolicy();
    const apiGet = async (route) => {
      if (route === `/repos/${REPO}/pulls/62`) {
        prChecks += 1;
        return pr();
      }
      if (route.startsWith(`/repos/${REPO}/commits/${HEAD}/check-runs`)) {
        ciChecks += 1;
        const runs =
          ciChecks === 1
            ? [checkRun("Build"), checkRun("Unit tests"), pendingRun("Lint and format")]
            : [checkRun("Build"), checkRun("Unit tests"), checkRun("Lint and format")];
        return { total_count: runs.length, check_runs: runs };
      }
      return defaultApi()(route);
    };

    const result = await decide(
      decisionOptions({
        apiGet,
        loadPolicy: async () => policy,
        wait: async (ms) => waits.push(ms),
        retryDelayMs: 2500,
        maxAttempts: 3,
      }),
    );
    assert.equal(result.eligible, true);
    assert.equal(result.reason, "eligible");
    assert.equal(policy.lastInput().ciPassed, true);
    assert.deepEqual(waits, [2500]);
    assert.equal(prChecks, 2);
    assert.equal(ciChecks, 2);
  });

  it("survives 391s of pending CI within the 15-minute capped wait", async () => {
    const clock = virtualWaiter();
    const policy = contractPolicy();
    const apiGet = async (route) => {
      if (route === `/repos/${REPO}/pulls/62`) return pr();
      if (route.startsWith(`/repos/${REPO}/commits/${HEAD}/check-runs`)) {
        const runs =
          clock.elapsed() < 391_000
            ? [checkRun("Build"), pendingRun("Unit tests"), pendingRun("Lint and format")]
            : [checkRun("Build"), checkRun("Unit tests"), checkRun("Lint and format")];
        return { total_count: runs.length, check_runs: runs };
      }
      return defaultApi()(route);
    };

    const result = await decide(
      decisionOptions({ apiGet, loadPolicy: async () => policy, wait: clock.wait }),
    );
    assert.equal(result.eligible, true);
    assert.equal(result.reason, "eligible");
    assert.equal(policy.lastInput().ciPassed, true);
    assert.ok(clock.elapsed() >= 391_000);
    assert.ok(clock.elapsed() <= MAX_CI_WAIT_MS);
    assert.ok(clock.waits.every((ms) => ms > 0 && ms <= MAX_CI_RETRY_INTERVAL_MS));
  });

  it("caps total waiting at 15 minutes and fails closed while CI stays pending", async () => {
    const clock = virtualWaiter();
    let prChecks = 0;
    const policy = refusingWhenCiFailsPolicy();
    const apiGet = async (route) => {
      if (route === `/repos/${REPO}/pulls/62`) {
        prChecks += 1;
        return pr();
      }
      if (route.startsWith(`/repos/${REPO}/commits/${HEAD}/check-runs`)) {
        const runs = [checkRun("Build"), checkRun("Unit tests"), pendingRun("Lint and format")];
        return { total_count: runs.length, check_runs: runs };
      }
      return defaultApi()(route);
    };

    const result = await decide(
      decisionOptions({
        apiGet,
        loadPolicy: async () => policy,
        wait: clock.wait,
        maxAttempts: 999,
      }),
    );
    assert.equal(result.eligible, false);
    assert.equal(result.reason, "ci-not-passed");
    assert.equal(result.outputs.artifact_name, "");
    assert.equal(policy.lastInput().ciPassed, false);
    assert.equal(clock.elapsed(), MAX_CI_WAIT_MS);
    assert.ok(clock.waits.every((ms) => ms > 0 && ms <= MAX_CI_RETRY_INTERVAL_MS));
    assert.ok(prChecks <= 60);
  });

  it("fails fast on ineligible PRs before waiting for CI", async () => {
    const clock = virtualWaiter();
    let ciCalls = 0;
    const apiGet = async (route) => {
      if (route.includes("/check-runs")) {
        ciCalls += 1;
        return { total_count: 0, check_runs: [] };
      }
      return defaultApi()(route);
    };

    const result = await decide(
      decisionOptions({
        apiGet,
        wait: clock.wait,
        loadPolicy: async () => contractPolicy({ eligible: false, reason: "skip-preview" }),
      }),
    );
    assert.equal(result.eligible, false);
    assert.equal(result.reason, "skip-preview");
    assert.equal(result.outputs.artifact_name, "");
    assert.equal(clock.waits.length, 0);
    assert.equal(ciCalls, 0);
  });

  it("fails closed on a stale base SHA before waiting", async () => {
    const clock = virtualWaiter();
    const movedBase = pr({
      base: { ...pr().base, sha: "7777777777777777777777777777777777777777" },
    });
    const result = await decide(
      decisionOptions({ apiGet: defaultApi(movedBase), wait: clock.wait }),
    );
    assert.equal(result.eligible, false);
    assert.equal(result.reason, "stale-pr");
    assert.equal(result.outputs.artifact_name, "");
    assert.equal(clock.waits.length, 0);
  });

  it("fails closed on stale PR identity during a pending retry", async () => {
    const waits = [];
    let policyCalls = 0;
    let attempts = 0;
    const apiGet = async (route) => {
      if (route === `/repos/${REPO}/pulls/62`) {
        attempts += 1;
        return attempts === 1
          ? pr()
          : pr({ merge_commit_sha: "6666666666666666666666666666666666666666" });
      }
      if (route.startsWith(`/repos/${REPO}/commits/${HEAD}/check-runs`)) {
        const runs = [checkRun("Build"), checkRun("Unit tests"), pendingRun("Lint and format")];
        return { total_count: runs.length, check_runs: runs };
      }
      return defaultApi()(route);
    };

    const result = await decide(
      decisionOptions({
        apiGet,
        loadPolicy: async () => {
          policyCalls += 1;
          return contractPolicy();
        },
        wait: async (ms) => waits.push(ms),
        retryDelayMs: 1000,
      }),
    );
    assert.equal(result.eligible, false);
    assert.equal(result.reason, "stale-pr");
    assert.equal(result.outputs.artifact_name, "");
    assert.equal(policyCalls, 1, "only the first preflight ran before the stale retry");
    assert.deepEqual(waits, [1000]);
  });

  it("does not retry a failed CI conclusion", async () => {
    const waits = [];
    const policy = refusingWhenCiFailsPolicy();
    const result = await decide(
      decisionOptions({
        loadPolicy: async () => policy,
        apiGet: defaultApi(pr(), {
          checkRuns: [
            checkRun("Build", { conclusion: "failure" }),
            checkRun("Unit tests"),
            checkRun("Lint and format"),
          ],
        }),
        wait: async (ms) => waits.push(ms),
      }),
    );
    assert.equal(result.eligible, false);
    assert.equal(result.reason, "ci-not-passed");
    assert.deepEqual(waits, []);
  });
});

describe("paginated GitHub REST facts", () => {
  function paginatedApi(records = {}, { prRecord = pr(), routes = [] } = {}) {
    const { files = [], checkRuns = [], statuses = [] } = records;
    return async (route) => {
      routes.push(route);
      if (route === `/repos/${REPO}/pulls/${prRecord.number}`) return prRecord;
      const [pathname, query] = route.split("?");
      const params = new URLSearchParams(query ?? "");
      assert.equal(params.get("per_page"), "100");
      const page = Number(params.get("page"));
      assert.ok(page >= 1);
      const slice = (items) => items.slice((page - 1) * 100, page * 100);
      if (pathname === `/repos/${REPO}/pulls/${prRecord.number}/files`) {
        return slice(files).map((filename) => ({ filename }));
      }
      if (pathname === `/repos/${REPO}/commits/${prRecord.head.sha}/check-runs`) {
        return { total_count: checkRuns.length, check_runs: slice(checkRuns) };
      }
      if (pathname === `/repos/${REPO}/commits/${prRecord.head.sha}/statuses`) {
        return slice(statuses);
      }
      throw new Error(`unexpected API route: ${route}`);
    };
  }

  function docs(count, prefix = "docs/guide") {
    return Array.from({ length: count }, (_, i) => `${prefix}-${i + 1}.md`);
  }

  function successfulRuns(count) {
    return Array.from({ length: count }, (_, i) =>
      checkRun(i < REQUIRED_CHECK_NAMES.length ? REQUIRED_CHECK_NAMES[i] : `extra-${i + 1}`),
    );
  }

  function statuses(count, failureIndex = -1) {
    return Array.from({ length: count }, (_, i) => ({
      context: `external-${i + 1}`,
      state: i === failureIndex ? "failure" : "success",
    }));
  }

  function ciEnforcingPolicy() {
    return {
      eligibility: async (input) =>
        input.ciPassed
          ? { eligible: true, reason: "eligible" }
          : { eligible: false, reason: "ci-not-passed" },
    };
  }

  it("aggregates all 100 and 101 changed files, including mixed code and docs", async () => {
    for (const codeFirst of [false, true]) {
      const files = codeFirst
        ? ["src/preview.tsx", ...docs(100)]
        : [...docs(100), "src/preview.tsx"];
      const routes = [];
      const policy = contractPolicy();
      const result = await decide(
        decisionOptions({
          apiGet: paginatedApi({ files }, { routes }),
          loadPolicy: async () => policy,
        }),
      );
      assert.equal(result.eligible, true);
      assert.deepEqual(policy.lastInput().files, files);
      assert.ok(routes.some((route) => route.includes("/files") && route.includes("page=2")));
    }

    for (const count of [100, 101]) {
      const files = docs(count);
      const policy = contractPolicy();
      await decide(
        decisionOptions({
          apiGet: paginatedApi({ files }),
          loadPolicy: async () => policy,
        }),
      );
      assert.deepEqual(policy.lastInput().files, files);
      const realPolicy = await decide(
        decisionOptions({
          apiGet: paginatedApi({ files }),
          loadPolicy: async () => import("./policy.mjs"),
        }),
      );
      assert.equal(realPolicy.eligible, false);
      assert.equal(realPolicy.reason, "docs-tests-workflow-only");
    }
  });

  it("aggregates 100 and 101 successful check runs spanning multiple pages", async () => {
    for (const count of [100, 101]) {
      const runs = successfulRuns(count);
      const policy = contractPolicy();
      const result = await decide(
        decisionOptions({
          apiGet: paginatedApi({ checkRuns: runs }),
          loadPolicy: async () => policy,
        }),
      );
      assert.equal(result.eligible, true, `expected ${count} check runs to pass CI`);
      assert.equal(policy.lastInput().ciPassed, true);
    }
  });

  it("detects failed statuses from both early and late pages of 100 and 101 items", async () => {
    const runs = successfulRuns(3);
    for (const count of [100, 101]) {
      for (const failureIndex of [0, count - 1]) {
        const state = statuses(count, failureIndex);
        const result = await decide(
          decisionOptions({
            apiGet: paginatedApi({ checkRuns: runs, statuses: state }),
            loadPolicy: async () => ciEnforcingPolicy(),
          }),
        );
        assert.equal(result.eligible, false, `expected failure at ${failureIndex}/${count}`);
        assert.equal(result.reason, "ci-not-passed");
      }
    }
  });

  it("fails closed when paginated facts exceed the page cap", async () => {
    const result = await decide(
      decisionOptions({
        apiGet: paginatedApi({ files: docs(1001) }),
      }),
    );
    assert.equal(result.eligible, false);
    assert.equal(result.reason, "api-unavailable");
    assert.equal(result.outputs.artifact_name, "");
  });
});

describe("GitHub step outputs", () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "preview-gate-output-"));
  after(() => rmSync(scratch, { recursive: true, force: true }));

  it("writes sanitized key=value lines without allowing newline injection", () => {
    const file = path.join(scratch, "github_output");
    writeFileSync(file, "");
    writeOutputs({ eligible: "false", reason: "line one\nline two", merge_sha: MERGE }, file);
    const content = readOutput(file);
    assert.equal(content.eligible, "false");
    assert.equal(content.reason, "line one line two");
    assert.equal(content.merge_sha, MERGE);
  });
});

function readOutput(file) {
  return Object.fromEntries(
    readLines(file).map((line) => {
      const index = line.indexOf("=");
      return [line.slice(0, index), line.slice(index + 1)];
    }),
  );
}

function readLines(file) {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.includes("="));
}
