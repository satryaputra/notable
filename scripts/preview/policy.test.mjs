import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  allocate,
  confirmCleanup,
  eligibility,
  expireDue,
  isStaleCommit,
  isStaleRevision,
  MAX_PREVIEWS,
  occupiesCapacity,
  promoteQueued,
  redeploy,
  reprovision,
  setStatus,
  TTL_MS,
  WARN_MS,
  warnDue,
} from "./policy.mjs";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 27, 12, 0, 0);
const REVISION = "0009_preview_schema";

it("warns and expires only failed environments that still hold resources", () => {
  const rows = [true, false].map((hasResources, i) =>
    env({ prNumber: i + 1, status: "failed", hasResources, expiresAt: NOW + WARN_MS }),
  );
  assert.deepEqual(
    warnDue(rows, NOW).due.map((x) => x.prNumber),
    [1],
  );
  assert.deepEqual(
    expireDue(rows, NOW + WARN_MS).due.map((x) => x.prNumber),
    [1],
  );
});

function env(overrides = {}) {
  return {
    prNumber: 1,
    sha: "s1",
    revision: REVISION,
    status: "active",
    createdAt: NOW,
    lastRedeployAt: NOW,
    expiresAt: NOW + TTL_MS,
    warnedAt: null,
    ...overrides,
  };
}

function fullState(now = NOW) {
  return [1, 2, 3].map((prNumber) =>
    env({
      prNumber,
      sha: `s${prNumber}`,
      createdAt: now + prNumber,
      lastRedeployAt: now + prNumber,
      expiresAt: now + prNumber + TTL_MS,
    }),
  );
}

function queuedState() {
  const third = fullState();
  const fourth = allocate(third, {
    prNumber: 4,
    sha: "s4",
    revision: REVISION,
    now: NOW + 3000,
  }).environments;
  return allocate(fourth, {
    prNumber: 5,
    sha: "s5",
    revision: REVISION,
    now: NOW + 4000,
  }).environments;
}

function pr(overrides = {}) {
  return {
    number: 42,
    state: "open",
    draft: false,
    merged: false,
    title: "Add feature",
    user: { login: "satryaputra", type: "User" },
    author_association: "OWNER",
    labels: [],
    head: {
      ref: "feature/previews",
      sha: "abc123",
      repo: { full_name: "satryaputra/notable" },
    },
    base: {
      ref: "main",
      sha: "main123",
      repo: { full_name: "satryaputra/notable" },
    },
    ...overrides,
  };
}

function opts(overrides = {}) {
  return {
    pr: pr(),
    files: ["src/app.tsx"],
    ciPassed: true,
    trusted: true,
    enabled: true,
    ...overrides,
  };
}

describe("eligibility gates", () => {
  it("allows an enabled, trusted, CI-passing code PR targeting main in the same repo", () => {
    assert.deepEqual(eligibility(opts()), { eligible: true, reason: "eligible" });
  });

  it("rejects when automation is disabled", () => {
    assert.deepEqual(eligibility(opts({ enabled: false })), {
      eligible: false,
      reason: "disabled",
    });
  });

  it("lets skip-preview win over the preview label and every allow signal", () => {
    const withSkip = pr({ labels: [{ name: "preview" }, { name: "skip-preview" }] });
    assert.deepEqual(eligibility(opts({ pr: withSkip })), {
      eligible: false,
      reason: "skip-preview",
    });
  });

  it("rejects fork head repos even when the caller marks the PR trusted", () => {
    const fork = pr({
      head: { ref: "feature", sha: "abc", repo: { full_name: "someone/notable" } },
    });
    assert.deepEqual(eligibility(opts({ pr: fork })), {
      eligible: false,
      reason: "untrusted-repo",
    });
  });

  it("rejects PRs not based on main", () => {
    const offMain = pr({
      base: { ref: "release", repo: { full_name: "satryaputra/notable" } },
    });
    assert.deepEqual(eligibility(opts({ pr: offMain })), {
      eligible: false,
      reason: "wrong-base-branch",
    });
  });

  it("requires the trusted flag", () => {
    assert.deepEqual(eligibility(opts({ trusted: false })), {
      eligible: false,
      reason: "untrusted-author",
    });
  });

  it("rejects bot and dependabot authors", () => {
    for (const user of [
      { login: "dependabot[bot]", type: "Bot" },
      { login: "github-actions[bot]", type: "Bot" },
      { login: "renovate[bot]", type: "Bot" },
    ]) {
      assert.deepEqual(eligibility(opts({ pr: pr({ user }) })), {
        eligible: false,
        reason: "bot-author",
      });
    }
  });

  it("rejects draft and closed or merged PRs", () => {
    assert.deepEqual(eligibility(opts({ pr: pr({ draft: true }) })), {
      eligible: false,
      reason: "draft-pr",
    });
    assert.deepEqual(eligibility(opts({ pr: pr({ state: "closed" }) })), {
      eligible: false,
      reason: "closed-pr",
    });
    assert.deepEqual(eligibility(opts({ pr: pr({ merged: true }) })), {
      eligible: false,
      reason: "closed-pr",
    });
  });

  it("requires an open, real PR and lets skip-preview win over that gate", () => {
    assert.deepEqual(eligibility(opts({ pr: undefined })), {
      eligible: false,
      reason: "invalid-pr",
    });
    assert.deepEqual(eligibility(opts({ pr: pr({ number: undefined }) })), {
      eligible: false,
      reason: "invalid-pr",
    });
    assert.deepEqual(eligibility(opts({ pr: pr({ state: "unknown" }) })), {
      eligible: false,
      reason: "closed-pr",
    });
    assert.deepEqual(eligibility(opts({ pr: pr({ state: "closed", labels: ["skip-preview"] }) })), {
      eligible: false,
      reason: "skip-preview",
    });
  });
});

describe("eligibility CI and file filters", () => {
  it("requires CI to pass even with the preview label", () => {
    const labeled = pr({ labels: [{ name: "preview" }] });
    assert.deepEqual(eligibility(opts({ ciPassed: false, pr: labeled })), {
      eligible: false,
      reason: "ci-not-passed",
    });
  });

  it("excludes docs-only, test-only and workflow-only changes without the preview label", () => {
    const docsOnly = ["README.md", "docs/hosted/PRD.md", "src/lib/README.md", "LICENSE"];
    const testsOnly = [
      "scripts/preview/policy.test.mjs",
      "worker/hosted-profile.http.test.ts",
      "src/lib/api/client.test.ts",
      "vitest.setup.ts",
    ];
    const workflowOnly = [
      ".github/workflows/build.yml",
      ".github/dependabot.yml",
      ".github/ISSUE_TEMPLATE/bug.md",
    ];
    for (const files of [docsOnly, testsOnly, workflowOnly, []]) {
      assert.deepEqual(eligibility(opts({ files })), {
        eligible: false,
        reason: "docs-tests-workflow-only",
      });
    }
  });

  it("lets the preview label override the docs/tests/workflow-only exclusion", () => {
    const labeled = pr({ labels: ["preview"] });
    assert.deepEqual(
      eligibility(opts({ pr: labeled, files: [".github/workflows/build.yml", "docs/README.md"] })),
      { eligible: true, reason: "eligible" },
    );
  });

  it("does not let the preview label override trust, CI, draft or skip-preview", () => {
    const labeled = pr({ labels: ["preview"] });
    assert.deepEqual(eligibility(opts({ pr: labeled, ciPassed: false })), {
      eligible: false,
      reason: "ci-not-passed",
    });
    assert.deepEqual(eligibility(opts({ pr: labeled, trusted: false })), {
      eligible: false,
      reason: "untrusted-author",
    });
    assert.deepEqual(eligibility(opts({ pr: pr({ draft: true, labels: ["preview"] }) })), {
      eligible: false,
      reason: "draft-pr",
    });
  });

  it("allows preview when any file is code even alongside docs, tests and workflows", () => {
    assert.deepEqual(
      eligibility(
        opts({
          files: [
            "README.md",
            ".github/workflows/test.yml",
            "worker/preview.ts",
            "src/app.test.ts",
          ],
        }),
      ),
      { eligible: true, reason: "eligible" },
    );
  });
});

describe("FIFO capacity", () => {
  it("caps live environments at three", () => {
    assert.equal(MAX_PREVIEWS, 3);
    assert.equal(TTL_MS, 14 * DAY);
    assert.equal(WARN_MS, 48 * 60 * 60 * 1000);
  });

  it("queues a fourth PR in FIFO order instead of evicting an occupant", () => {
    const state = fullState();
    const result = allocate(state, {
      prNumber: 4,
      sha: "s4",
      revision: REVISION,
      now: NOW + 3000,
    });

    assert.equal(result.action, "queued");
    assert.equal(result.evicted, undefined, "evictions are not part of the policy");
    assert.equal(result.environment.status, "queued");
    assert.equal(result.environment.createdAt, NOW + 3000);
    assert.deepEqual(
      result.environments.map((item) => [item.prNumber, item.status]),
      [
        [1, "active"],
        [2, "active"],
        [3, "active"],
        [4, "queued"],
      ],
    );
    assert.equal(occupiesCapacity(result.environment), false);
    assert.equal(state.length, 3, "input state must not be mutated");
  });

  it("keeps the original FIFO position when a queued PR requests again", () => {
    const state = fullState();
    const fourth = allocate(state, {
      prNumber: 4,
      sha: "s4",
      revision: REVISION,
      now: NOW + 3000,
    }).environments;
    const fifth = allocate(fourth, {
      prNumber: 5,
      sha: "s5",
      revision: REVISION,
      now: NOW + 4000,
    }).environments;
    const repeated = allocate(fifth, {
      prNumber: 4,
      sha: "s4b",
      revision: REVISION,
      now: NOW + 5000,
    });

    assert.equal(repeated.action, "queued");
    assert.equal(repeated.environment.queuedAt, NOW + 3000);
    assert.equal(repeated.environment.sha, "s4b");
    assert.deepEqual(
      repeated.environments.filter((item) => item.status === "queued").map((item) => item.prNumber),
      [4, 5],
    );
  });

  it("counts paused, provisioning, failed with resources and pending cleanup toward capacity", () => {
    for (const status of ["paused", "provisioning", "active", "pending-cleanup"]) {
      assert.equal(occupiesCapacity(env({ status })), true, status);
    }
    assert.equal(occupiesCapacity(env({ status: "failed", hasResources: true })), true);
    assert.equal(
      occupiesCapacity(env({ status: "failed" })),
      true,
      "fail closed when resources unknown",
    );
    assert.equal(occupiesCapacity(env({ status: "failed", hasResources: false })), false);
    assert.equal(occupiesCapacity(env({ status: "queued" })), false);
    assert.equal(occupiesCapacity(env({ status: "destroyed" })), false);

    const full = [1, 2, 3].map((prNumber) =>
      env({
        prNumber,
        sha: `s${prNumber}`,
        status: ["paused", "provisioning", "failed"][prNumber - 1],
        hasResources: true,
        createdAt: NOW + prNumber,
        expiresAt: NOW + prNumber + TTL_MS,
      }),
    );
    const result = allocate(full, { prNumber: 4, sha: "s4", revision: REVISION, now: NOW + 3 });
    assert.equal(result.action, "queued");
    assert.equal(result.environment.status, "queued");
    assert.equal(result.environments.length, 4);
  });

  it("blocks allocation without a migration revision or sha", () => {
    const missingRevision = allocate([], { prNumber: 1, sha: "a", revision: "", now: NOW });
    assert.equal(missingRevision.action, "blocked");
    assert.equal(missingRevision.reason, "missing-revision");
    assert.deepEqual(missingRevision.environments, []);

    const missingSha = allocate([], { prNumber: 1, sha: "", revision: REVISION, now: NOW });
    assert.equal(missingSha.action, "blocked");
    assert.equal(missingSha.reason, "missing-sha");
    assert.deepEqual(missingSha.environments, []);
  });

  it("reuses an existing live environment without extending its TTL", () => {
    const state = fullState();
    const result = allocate(state, {
      prNumber: 2,
      sha: "s2",
      revision: REVISION,
      now: NOW + 5 * DAY,
    });
    assert.equal(result.action, "reuse");
    assert.equal(result.environment.expiresAt, NOW + 2 + TTL_MS);
    assert.equal(result.environments.length, 3);
  });
});

describe("TTL, redeploy and warnings", () => {
  function seeded(now = NOW) {
    return allocate([], { prNumber: 7, sha: "s1", revision: REVISION, now }).environments;
  }

  it("extends TTL on an active push with a new SHA and clears the warning", () => {
    const warned = seeded();
    warned[0].warnedAt = NOW + TTL_MS - WARN_MS;
    const pushAt = NOW + 10 * DAY;
    const result = redeploy(warned, {
      prNumber: 7,
      sha: "s2",
      revision: REVISION,
      now: pushAt,
      trigger: "push",
    });
    assert.equal(result.extended, true);
    assert.equal(result.reason, "push");
    assert.equal(result.environment.sha, "s2");
    assert.equal(result.environment.lastRedeployAt, pushAt);
    assert.equal(result.environment.expiresAt, pushAt + TTL_MS);
    assert.equal(result.environment.warnedAt, null);
    assert.equal(result.environment.status, "provisioning");
  });

  it("extends TTL on a manual reset with confirmation, redeploy, and non-destructive extend", () => {
    const resetAt = NOW + 12 * DAY;
    const state = seeded();
    const reset = redeploy(state, {
      prNumber: 7,
      sha: "s1",
      revision: REVISION,
      now: resetAt,
      trigger: "reset",
      confirmed: true,
    });
    assert.equal(reset.extended, true);
    assert.equal(reset.reason, "reset");
    assert.equal(reset.environment.expiresAt, resetAt + TTL_MS);
    assert.equal(reset.environment.status, "provisioning");

    const manualRedeploy = redeploy(state, {
      prNumber: 7,
      sha: "s1",
      revision: REVISION,
      now: resetAt + DAY,
      trigger: "redeploy",
    });
    assert.equal(manualRedeploy.extended, true);
    assert.equal(manualRedeploy.reason, "redeploy");
    assert.equal(manualRedeploy.environment.expiresAt, resetAt + DAY + TTL_MS);
    assert.equal(manualRedeploy.environment.lastRedeployAt, resetAt + DAY);
    assert.equal(manualRedeploy.environment.status, "provisioning");

    const extended = redeploy(state, {
      prNumber: 7,
      sha: "s1",
      revision: REVISION,
      now: resetAt + 2 * DAY,
      trigger: "extend",
    });
    assert.equal(extended.extended, true);
    assert.equal(extended.reason, "extend");
    assert.equal(extended.environment.expiresAt, resetAt + 2 * DAY + TTL_MS);
    assert.equal(extended.environment.lastRedeployAt, state[0].lastRedeployAt);
    assert.equal(extended.environment.status, state[0].status);
    assert.equal(extended.environment.warnedAt, null);
  });

  it("allows extending a paused environment without resuming it, and blocks paused push and redeploy", () => {
    const state = seeded();
    const paused = setStatus(state, {
      prNumber: 7,
      status: "paused",
      sha: "s1",
      revision: REVISION,
      now: NOW + 2 * DAY,
    }).environments;
    const at = NOW + 10 * DAY;

    const extended = redeploy(paused, {
      prNumber: 7,
      sha: "s1",
      revision: REVISION,
      now: at,
      trigger: "extend",
    });
    assert.equal(extended.extended, true);
    assert.equal(extended.environment.status, "paused");
    assert.equal(extended.environment.lastRedeployAt, paused[0].lastRedeployAt);
    assert.equal(extended.environment.expiresAt, at + TTL_MS);

    const push = redeploy(paused, {
      prNumber: 7,
      sha: "s2",
      revision: REVISION,
      now: at,
      trigger: "push",
    });
    assert.equal(push.extended, false);
    assert.equal(push.reason, "paused");
    assert.deepEqual(push.environments, paused);

    const manual = redeploy(paused, {
      prNumber: 7,
      sha: "s1",
      revision: REVISION,
      now: at,
      trigger: "redeploy",
    });
    assert.equal(manual.extended, false);
    assert.equal(manual.reason, "paused");
    assert.deepEqual(manual.environments, paused);
  });

  it("requires explicit confirmation only for reset and fails closed on stale sha or revision", () => {
    const state = seeded();
    const at = NOW + 10 * DAY;
    const base = { prNumber: 7, sha: "s1", revision: REVISION, now: at };
    const unconfirmed = redeploy(state, { ...base, trigger: "reset" });
    assert.equal(unconfirmed.extended, false);
    assert.equal(unconfirmed.reason, "confirmation-required");
    assert.equal(unconfirmed.environment.expiresAt, NOW + TTL_MS);

    for (const trigger of ["reset", "redeploy", "extend"]) {
      for (const [overrides, reason] of [
        [{ confirmed: true, revision: "" }, "missing-revision"],
        [{ confirmed: true, revision: "0010_newer_schema" }, "stale-revision"],
        [{ confirmed: true, sha: "" }, "missing-sha"],
        [{ confirmed: true, sha: "wrong-sha" }, "stale-commit"],
      ]) {
        const result = redeploy(state, { ...base, trigger, ...overrides });
        assert.equal(result.extended, false, `${trigger} ${reason}`);
        assert.equal(result.reason, reason);
        assert.equal(result.environment.expiresAt, NOW + TTL_MS);
      }
    }
    const pushMissingSha = redeploy(state, {
      prNumber: 7,
      sha: "",
      revision: REVISION,
      now: at,
      trigger: "push",
    });
    assert.equal(pushMissingSha.extended, false);
    assert.equal(pushMissingSha.reason, "missing-sha");
  });

  it("does not extend TTL on passive events or a push with an unchanged SHA", () => {
    const state = seeded();
    for (const trigger of ["warning", "heartbeat", "status"]) {
      const result = redeploy(state, {
        prNumber: 7,
        sha: "s2",
        revision: REVISION,
        now: NOW + 9 * DAY,
        trigger,
      });
      assert.equal(result.extended, false);
      assert.equal(result.reason, "no-redeploy-trigger");
      assert.equal(result.environment.expiresAt, NOW + TTL_MS);
    }
    const sameSha = redeploy(state, {
      prNumber: 7,
      sha: "s1",
      revision: REVISION,
      now: NOW + 9 * DAY,
      trigger: "push",
    });
    assert.equal(sameSha.extended, false);
    assert.equal(sameSha.environment.expiresAt, NOW + TTL_MS);
  });

  it("does not extend TTL on status transitions", () => {
    const state = seeded();
    const paused = setStatus(state, {
      prNumber: 7,
      status: "paused",
      sha: "s1",
      revision: REVISION,
      now: NOW + 5 * DAY,
    });
    const resumed = setStatus(paused.environments, {
      prNumber: 7,
      status: "active",
      sha: "s1",
      revision: REVISION,
      now: NOW + 8 * DAY,
    });
    assert.equal(resumed.environment.expiresAt, NOW + TTL_MS);
    assert.equal(resumed.environment.status, "active");
  });

  it("warns once during the 48-hour window before expiry", () => {
    const state = seeded();
    assert.deepEqual(warnDue(state, NOW + TTL_MS - WARN_MS - 1).due, []);
    const first = warnDue(state, NOW + TTL_MS - WARN_MS);
    assert.equal(first.due.length, 1);
    assert.equal(first.due[0].prNumber, 7);
    assert.equal(first.environments[0].warnedAt, NOW + TTL_MS - WARN_MS);
    const second = warnDue(first.environments, NOW + TTL_MS - 60 * 60 * 1000);
    assert.deepEqual(second.due, []);
  });

  it("flags environments for cleanup at 14 days without auto-destroying them", () => {
    const state = seeded();
    assert.deepEqual(expireDue(state, NOW + TTL_MS - 1).due, []);
    const expired = expireDue(state, NOW + TTL_MS);
    assert.equal(expired.due.length, 1);
    assert.equal(expired.due[0].prNumber, 7);
    assert.equal(expired.environments[0].status, "pending-cleanup");
    assert.equal(occupiesCapacity(expired.environments[0]), true);
    assert.deepEqual(warnDue(expired.environments, NOW + TTL_MS).due, []);
    assert.deepEqual(expireDue(expired.environments, NOW + TTL_MS + DAY).due, []);
  });
});

describe("stale revision and migration safety", () => {
  function oldRevisionState() {
    return allocate([], {
      prNumber: 7,
      sha: "s1",
      revision: "0008_previous_schema",
      now: NOW,
    }).environments;
  }

  it("detects stale commits and stale migration revisions", () => {
    const state = oldRevisionState();
    assert.equal(isStaleCommit(state[0], "s1"), false);
    assert.equal(isStaleCommit(state[0], "s2"), true);
    assert.equal(isStaleCommit(state[0], ""), true, "missing sha fails closed");
    assert.equal(isStaleRevision(state[0], "0008_previous_schema"), false);
    assert.equal(isStaleRevision(state[0], REVISION), true);
    assert.equal(isStaleRevision(state[0], ""), true, "missing revision fails closed");
  });

  it("blocks redeploy and activation on a stale migration revision", () => {
    const state = oldRevisionState();
    const pushAt = NOW + DAY;
    const failed = redeploy(state, {
      prNumber: 7,
      sha: "s2",
      revision: REVISION,
      now: pushAt,
      trigger: "push",
    });
    assert.equal(failed.extended, false);
    assert.equal(failed.reason, "stale-revision");
    assert.deepEqual(failed.environments, state);
    assert.equal(failed.environment.expiresAt, NOW + TTL_MS);

    const activation = setStatus(state, {
      prNumber: 7,
      status: "active",
      sha: "s1",
      now: pushAt,
      revision: REVISION,
    });
    assert.equal(activation.reason, "stale-revision");
    assert.deepEqual(activation.environments, state);
  });

  it("blocks allocate reuse on a stale revision instead of silently extending TTL", () => {
    const result = allocate(oldRevisionState(), {
      prNumber: 7,
      sha: "s2",
      revision: REVISION,
      now: NOW + DAY,
    });
    assert.equal(result.action, "blocked");
    assert.equal(result.reason, "stale-revision");
    assert.deepEqual(result.environments, oldRevisionState());
  });

  it("reprovisions a stale environment only after verified cleanup", () => {
    const stale = oldRevisionState();
    const at = NOW + DAY;
    const blocked = reprovision(stale, { prNumber: 7, sha: "s2", revision: REVISION, now: at });
    assert.equal(blocked.action, "blocked");
    assert.equal(blocked.reason, "cleanup-required");
    assert.equal(blocked.replaced.prNumber, 7);

    const cleaned = confirmCleanup(stale, {
      prNumber: 7,
      sha: "s1",
      revision: "0008_previous_schema",
      now: at,
      cleanupVerified: true,
    });
    assert.equal(cleaned.released, true);

    const result = reprovision(cleaned.environments, {
      prNumber: 7,
      sha: "s2",
      revision: REVISION,
      now: at + 1,
    });
    assert.equal(result.action, "reprovision");
    assert.equal(result.environments.filter((item) => item.status !== "destroyed").length, 1);
    assert.equal(result.environment.revision, REVISION);
    assert.equal(result.environment.sha, "s2");
    assert.equal(result.environment.createdAt, at + 1);
    assert.equal(result.environment.expiresAt, at + 1 + TTL_MS);
    assert.equal(result.environment.status, "provisioning");
    assert.equal(isStaleRevision(result.environment, REVISION), false);
  });

  it("rejects reprovision without a migration revision or sha", () => {
    const missingRevision = reprovision(oldRevisionState(), {
      prNumber: 7,
      sha: "s2",
      revision: "",
      now: NOW,
    });
    assert.equal(missingRevision.action, "blocked");
    assert.equal(missingRevision.reason, "missing-revision");

    const missingSha = reprovision(oldRevisionState(), {
      prNumber: 7,
      sha: "",
      revision: REVISION,
      now: NOW,
    });
    assert.equal(missingSha.action, "blocked");
    assert.equal(missingSha.reason, "missing-sha");
  });
});

describe("verified cleanup and FIFO promotion", () => {
  it("does not release a slot without verified cleanup", () => {
    const state = queuedState();
    const pending = setStatus(state, {
      prNumber: 1,
      status: "pending-cleanup",
      sha: "s1",
      revision: REVISION,
      now: NOW + TTL_MS,
    }).environments;
    const unverified = confirmCleanup(pending, {
      prNumber: 1,
      sha: "s1",
      revision: REVISION,
      now: NOW + TTL_MS + 1,
    });
    assert.equal(unverified.released, false);
    assert.equal(unverified.reason, "cleanup-not-verified");
    assert.equal(occupiesCapacity(unverified.environments[0]), true);

    const blocked = promoteQueued(unverified.environments, {
      now: NOW + TTL_MS + 1,
      revision: REVISION,
      eligible: true,
    });
    assert.equal(blocked.action, "blocked");
    assert.equal(blocked.reason, "at-capacity");
    assert.equal(blocked.environment, null);
  });

  it("promotes the oldest queued PR only after verified cleanup and eligibility recheck", () => {
    const state = queuedState();
    const expired = expireDue(state, NOW + TTL_MS + DAY);
    assert.equal(expired.environments[0].status, "pending-cleanup");

    const cleaned = confirmCleanup(expired.environments, {
      prNumber: 1,
      sha: "s1",
      revision: REVISION,
      now: NOW + TTL_MS + 1,
      cleanupVerified: true,
    });
    assert.equal(cleaned.released, true);
    assert.equal(cleaned.environments[0].status, "destroyed");
    assert.equal(occupiesCapacity(cleaned.environments[0]), false);

    const promoted = promoteQueued(cleaned.environments, {
      now: NOW + TTL_MS + 2,
      revision: REVISION,
      eligible: (candidate) => candidate.prNumber === 4,
    });
    assert.equal(promoted.action, "promote");
    assert.equal(promoted.environment.prNumber, 4);
    assert.equal(promoted.environment.status, "provisioning");
    assert.equal(promoted.environment.expiresAt, NOW + TTL_MS + 2 + TTL_MS);
    assert.deepEqual(
      promoted.environments.filter((item) => item.status === "queued").map((item) => item.prNumber),
      [5],
    );
  });

  it("rechecks eligibility before promoting the oldest and does not skip the queue", () => {
    const state = queuedState();
    const cleaned = confirmCleanup(state, {
      prNumber: 1,
      sha: "s1",
      revision: REVISION,
      now: NOW + 10000,
      cleanupVerified: true,
    }).environments;

    const ineligible = promoteQueued(cleaned, {
      now: NOW + 10001,
      revision: REVISION,
      eligible: false,
    });
    assert.equal(ineligible.action, "blocked");
    assert.equal(ineligible.reason, "ineligible");
    assert.equal(ineligible.environment, null);
    assert.deepEqual(
      ineligible.environments
        .filter((item) => item.status === "queued")
        .map((item) => item.prNumber),
      [4, 5],
    );

    const withdrawn = setStatus(ineligible.environments, {
      prNumber: 4,
      status: "destroyed",
      sha: "s4",
      revision: REVISION,
      now: NOW + 10002,
    });
    assert.equal(withdrawn.reason, "updated");

    const promoted = promoteQueued(withdrawn.environments, {
      now: NOW + 10003,
      revision: REVISION,
      eligible: true,
    });
    assert.equal(promoted.action, "promote");
    assert.equal(promoted.environment.prNumber, 5);
  });

  it("blocks promotion on a missing or stale revision and breaks queue ties by PR number", () => {
    const state = queuedState();
    const cleaned = confirmCleanup(state, {
      prNumber: 1,
      sha: "s1",
      revision: REVISION,
      now: NOW + 10000,
      cleanupVerified: true,
    }).environments;

    const missing = promoteQueued(cleaned, { now: NOW + 10001, revision: "", eligible: true });
    assert.equal(missing.action, "blocked");
    assert.equal(missing.reason, "missing-revision");

    const stale = promoteQueued(cleaned, {
      now: NOW + 10001,
      revision: "0010_newer_schema",
      eligible: true,
    });
    assert.equal(stale.action, "blocked");
    assert.equal(stale.reason, "stale-revision");

    const tied = [
      ...cleaned.filter((item) => item.prNumber !== 4 && item.prNumber !== 5),
      env({
        prNumber: 9,
        status: "queued",
        sha: "s9",
        createdAt: NOW,
        queuedAt: NOW + 3000,
        expiresAt: null,
      }),
      env({
        prNumber: 4,
        status: "queued",
        sha: "s4",
        createdAt: NOW,
        queuedAt: NOW + 3000,
        expiresAt: null,
      }),
    ];
    const promoted = promoteQueued(tied, { now: NOW + 10002, revision: REVISION, eligible: true });
    assert.equal(promoted.environment.prNumber, 4);
  });

  it("fails closed on missing or stale sha and revision when confirming cleanup", () => {
    const state = queuedState();
    const base = {
      prNumber: 1,
      now: NOW + 10000,
      cleanupVerified: true,
      revision: REVISION,
      sha: "s1",
    };
    for (const [overrides, reason] of [
      [{ cleanupVerified: false }, "cleanup-not-verified"],
      [{ revision: "" }, "missing-revision"],
      [{ revision: "0010_newer_schema" }, "stale-revision"],
      [{ sha: "" }, "missing-sha"],
      [{ sha: "wrong-sha" }, "stale-commit"],
    ]) {
      const result = confirmCleanup(state, { ...base, ...overrides });
      assert.equal(result.released, false, reason);
      assert.equal(result.reason, reason);
      assert.equal(result.environments.length, 5);
    }
  });

  it("tracks failed environments with resources until verified cleanup", () => {
    const state = fullState();
    const failed = setStatus(state, {
      prNumber: 1,
      status: "failed",
      sha: "s1",
      revision: REVISION,
      now: NOW + 1000,
    });
    assert.equal(failed.environment.status, "failed");
    assert.equal(occupiesCapacity(failed.environment), true);
    assert.equal(occupiesCapacity({ ...failed.environment, hasResources: false }), false);

    const unverified = confirmCleanup(failed.environments, {
      prNumber: 1,
      sha: "s1",
      revision: REVISION,
      now: NOW + 1001,
    });
    assert.equal(unverified.released, false);
    assert.equal(unverified.reason, "cleanup-not-verified");

    const released = confirmCleanup(failed.environments, {
      prNumber: 1,
      sha: "s1",
      revision: REVISION,
      now: NOW + 1002,
      cleanupVerified: true,
    });
    assert.equal(released.released, true);
    assert.equal(occupiesCapacity(released.environment), false);
  });

  it("fails closed on missing or stale sha and revision during status updates", () => {
    const state = fullState();
    const base = { prNumber: 1, status: "paused", now: NOW + 1000, revision: REVISION, sha: "s1" };
    for (const [overrides, reason] of [
      [{ revision: "" }, "missing-revision"],
      [{ revision: "0010_newer_schema" }, "stale-revision"],
      [{ sha: "" }, "missing-sha"],
      [{ sha: "wrong-sha" }, "stale-commit"],
    ]) {
      const result = setStatus(state, { ...base, ...overrides });
      assert.equal(result.reason, reason);
      assert.deepEqual(result.environments, state);
    }
  });
});

describe("queue fairness and status bypass prevention", () => {
  const OLD_REVISION = "0008_previous_schema";

  function queuedNumbers(state) {
    return state.filter((item) => item.status === "queued").map((item) => item.prNumber);
  }

  it("never lets a new allocation or reprovision jump ahead of an existing queue", () => {
    const state = queuedState();
    const cleaned = confirmCleanup(state, {
      prNumber: 1,
      sha: "s1",
      revision: REVISION,
      now: NOW + 5000,
      cleanupVerified: true,
    }).environments;
    assert.equal(occupiesCapacity(cleaned.find((item) => item.prNumber === 1)), false);

    const sixth = allocate(cleaned, {
      prNumber: 6,
      sha: "s6",
      revision: REVISION,
      now: NOW + 6000,
    });
    assert.equal(sixth.action, "queued");
    assert.equal(sixth.environment.status, "queued");
    assert.deepEqual(queuedNumbers(sixth.environments), [4, 5, 6]);

    const repro = reprovision(sixth.environments, {
      prNumber: 7,
      sha: "s7",
      revision: REVISION,
      now: NOW + 7000,
    });
    assert.equal(repro.action, "queued");
    assert.equal(repro.environment.status, "queued");
    assert.deepEqual(queuedNumbers(repro.environments), [4, 5, 6, 7]);
  });

  it("blocks setStatus to queued and hasResources:false bypasses for resource owners", () => {
    const state = fullState();
    const toQueued = setStatus(state, {
      prNumber: 1,
      status: "queued",
      sha: "s1",
      revision: REVISION,
      now: NOW + 1000,
    });
    assert.equal(toQueued.reason, "invalid-transition");
    assert.equal(occupiesCapacity(toQueued.environments[0]), true);

    const bypass = setStatus(state, {
      prNumber: 1,
      status: "failed",
      hasResources: false,
      sha: "s1",
      revision: REVISION,
      now: NOW + 1000,
    });
    assert.equal(bypass.reason, "cleanup-not-verified");
    assert.equal(occupiesCapacity(bypass.environments[0]), true);

    const badVerified = setStatus(state, {
      prNumber: 1,
      status: "failed",
      hasResources: false,
      cleanupVerified: true,
      sha: "s1",
      revision: REVISION,
      now: NOW + 1000,
    });
    assert.equal(badVerified.reason, "invalid-transition");
    assert.equal(occupiesCapacity(badVerified.environments[0]), true);
  });

  it("blocks promoting a non-occupying record to an occupying status above capacity or ahead of the queue", () => {
    const failedResourceFree = env({
      prNumber: 4,
      status: "failed",
      hasResources: false,
      sha: "s4",
      createdAt: NOW + 4,
      expiresAt: null,
    });
    const aboveCapacity = setStatus([...fullState(), failedResourceFree], {
      prNumber: 4,
      status: "active",
      sha: "s4",
      revision: REVISION,
      now: NOW + 1000,
    });
    assert.equal(aboveCapacity.reason, "at-capacity");
    assert.equal(occupiesCapacity(aboveCapacity.environments[3]), false);

    const freed = confirmCleanup(fullState(), {
      prNumber: 1,
      sha: "s1",
      revision: REVISION,
      now: NOW + 1000,
      cleanupVerified: true,
    }).environments;
    const aheadOfQueue = [
      ...freed,
      failedResourceFree,
      env({
        prNumber: 5,
        status: "queued",
        sha: "s5",
        createdAt: NOW + 5,
        queuedAt: NOW + 5,
        expiresAt: null,
      }),
    ];
    const jump = setStatus(aheadOfQueue, {
      prNumber: 4,
      status: "active",
      sha: "s4",
      revision: REVISION,
      now: NOW + 1001,
    });
    assert.equal(jump.reason, "queue-ahead");
    assert.equal(occupiesCapacity(jump.environments.find((item) => item.prNumber === 4)), false);
  });

  it("preserves FIFO across verified cleanup, promotion and stale revision refresh", () => {
    let state = fullState();
    state = allocate(state, {
      prNumber: 4,
      sha: "s4",
      revision: OLD_REVISION,
      now: NOW + 3000,
    }).environments;
    state = allocate(state, {
      prNumber: 5,
      sha: "s5",
      revision: REVISION,
      now: NOW + 4000,
    }).environments;
    state = confirmCleanup(state, {
      prNumber: 1,
      sha: "s1",
      revision: REVISION,
      now: NOW + 5000,
      cleanupVerified: true,
    }).environments;
    state = allocate(state, {
      prNumber: 6,
      sha: "s6",
      revision: REVISION,
      now: NOW + 6000,
    }).environments;
    assert.deepEqual(queuedNumbers(state), [4, 5, 6]);

    const stale = promoteQueued(state, { now: NOW + 7000, revision: REVISION, eligible: true });
    assert.equal(stale.action, "blocked");
    assert.equal(stale.reason, "stale-revision");
    assert.equal(stale.environment.prNumber, 4);

    const refreshed = allocate(state, {
      prNumber: 4,
      sha: "s4b",
      revision: REVISION,
      now: NOW + 8000,
    });
    assert.equal(refreshed.action, "queued");
    assert.equal(refreshed.environment.queuedAt, NOW + 3000);
    assert.equal(refreshed.environment.revision, REVISION);
    assert.deepEqual(queuedNumbers(refreshed.environments), [4, 5, 6]);

    const first = promoteQueued(refreshed.environments, {
      now: NOW + 9000,
      revision: REVISION,
      eligible: true,
    });
    assert.equal(first.action, "promote");
    assert.equal(first.environment.prNumber, 4);

    state = confirmCleanup(first.environments, {
      prNumber: 2,
      sha: "s2",
      revision: REVISION,
      now: NOW + 10000,
      cleanupVerified: true,
    }).environments;
    const second = promoteQueued(state, { now: NOW + 10001, revision: REVISION, eligible: true });
    assert.equal(second.environment.prNumber, 5);

    state = confirmCleanup(second.environments, {
      prNumber: 3,
      sha: "s3",
      revision: REVISION,
      now: NOW + 11000,
      cleanupVerified: true,
    }).environments;
    const third = promoteQueued(state, { now: NOW + 11001, revision: REVISION, eligible: true });
    assert.equal(third.environment.prNumber, 6);
  });
});
