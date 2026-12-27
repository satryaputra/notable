import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ARTIFACT_ID,
  artifact,
  BASE,
  checkRun,
  expectedShape,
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
} from "./github-fixture.mjs";
import { sourceForPr } from "./github-source.mjs";
import { validateArtifact } from "./validate-artifact.mjs";

function assertAcceptedByValidator(expected) {
  // assertExpected runs before artifact files are read, so this proves the
  // contract matches validate-artifact.mjs without any filesystem fixture.
  assert.throws(
    () => validateArtifact({ artifactDir: "does-not-exist-preview-artifact", expected }),
    /artifact-unavailable/,
  );
}

describe("sourceForPr contract", () => {
  it("returns the exact validate-artifact expected identity and artifact id", async () => {
    const gh = fakeGithub();
    const result = await sourceForPr({ prNumber: PR, request: gh.request });

    assert.deepEqual(result, {
      expected: expectedShape(),
      artifactId: ARTIFACT_ID,
    });
    assertAcceptedByValidator(result.expected);
    assert.ok(gh.calls.some(({ path }) => path === `/pulls/${PR}`));
    const paths = gh.calls.map(({ path }) => path.split("?")[0]);
    assert.ok(paths.includes("/actions/workflows"));
    assert.ok(paths.includes(`/actions/workflows/${WORKFLOW_ID}/runs`));
    assert.ok(paths.includes(`/actions/runs/${RUN_ID}/artifacts`));
    assert.ok(paths.includes("/commits/main"));
    assert.ok(paths.includes(`/commits/${MERGE}`));
    assert.ok(
      gh.calls.every(({ path }) => !path.startsWith("/repos/")),
      "request paths must be repository-relative",
    );
  });

  it("fails closed on invalid inputs and API errors carrying a status", async () => {
    assert.equal(await sourceForPr({ prNumber: 0, request: async () => ({}) }), null);
    assert.equal(await sourceForPr({ prNumber: "62", request: async () => ({}) }), null);
    assert.equal(await sourceForPr({ prNumber: NaN, request: async () => ({}) }), null);
    assert.equal(await sourceForPr({ prNumber: PR, request: null }), null);

    const failing = async () => {
      const error = new Error("rate limited");
      error.status = 403;
      throw error;
    };
    assert.equal(await sourceForPr({ prNumber: PR, request: failing }), null);
  });

  it("rechecks the PR so a stale head, merge or base SHA is rejected", async () => {
    for (const [label, change] of [
      ["head", { head: { ...pr().head, sha: NEW_HEAD }, merge_commit_sha: NEW_MERGE }],
      ["merge", { merge_commit_sha: NEW_MERGE }],
      ["base", { base: { ...pr().base, sha: NEW_BASE } }],
    ]) {
      const gh = fakeGithub();
      let prReads = 0;
      gh.on(`/pulls/${PR}`, () => {
        prReads += 1;
        if (prReads === 2) Object.assign(gh.state.prRecord, change);
      });
      assert.equal(await sourceForPr({ prNumber: PR, request: gh.request }), null, label);
    }
  });

  it("rejects bots and untrusted author associations even with OWNER label", async () => {
    for (const overrides of [
      { user: { login: "dependabot[bot]", type: "Bot" } },
      { user: { login: "github-actions[bot]", type: "Bot" } },
      { author_association: "CONTRIBUTOR" },
      { author_association: "NONE" },
    ]) {
      const gh = fakeGithub({ prRecord: pr(overrides) });
      assert.equal(await sourceForPr({ prNumber: PR, request: gh.request }), null);
    }
  });

  it("rejects closed, merged and draft PRs", async () => {
    for (const overrides of [
      { state: "closed" },
      { merged: true },
      { closed_at: "2026-12-27T00:00:00Z" },
      { draft: true },
    ]) {
      const gh = fakeGithub({ prRecord: pr(overrides) });
      assert.equal(await sourceForPr({ prNumber: PR, request: gh.request }), null);
    }
  });

  it("enforces labels, files policy and required CI via the shared gate", async () => {
    const cases = [
      { prRecord: pr({ labels: [{ name: "skip-preview" }] }) },
      { files: ["README.md", "docs/guide.md"] },
      {
        checkRuns: [
          checkRun("Build"),
          checkRun("Unit tests", { conclusion: "failure" }),
          checkRun("Lint and format"),
        ],
      },
      { checkRuns: [checkRun("Build"), checkRun("Unit tests")] },
      { statuses: [{ context: "external", state: "pending" }] },
      { prRecord: pr({ base: { ...pr().base, ref: "release" } }) },
      { prRecord: pr({ head: { ...pr().head, repo: { full_name: "attacker/notable" } } }) },
    ];
    for (const overrides of cases) {
      const gh = fakeGithub(overrides);
      assert.equal(await sourceForPr({ prNumber: PR, request: gh.request }), null);
    }
  });

  it("never treats PR text or refs as executable or as API path fragments", async () => {
    const gh = fakeGithub({
      prRecord: pr({
        title: "'; eval('process.exit(1)'); import('node:child_process') //",
        body: "https://example.com/../../../actions/runs/1",
        head: {
          ref: "../workflows/../../evil",
          sha: HEAD,
          repo: { full_name: REPO },
        },
      }),
    });
    const result = await sourceForPr({ prNumber: PR, request: gh.request });
    assert.deepEqual(result, { expected: expectedShape(), artifactId: ARTIFACT_ID });
    assert.ok(gh.calls.every(({ path }) => !path.includes("eval") && !path.includes("..")));
  });
});

describe("workflow run and artifact authenticity", () => {
  it("resolves the exact preview-build.yml workflow id across pages", async () => {
    const decoys = Array.from({ length: 100 }, (_, i) => ({
      id: 5000 + i,
      path: `.github/workflows/other-${i}.yml`,
    }));
    const gh = fakeGithub({ workflows: [...decoys, ...fakeGithub().state.workflows] });
    const result = await sourceForPr({ prNumber: PR, request: gh.request });
    assert.equal(result.artifactId, ARTIFACT_ID);
    assert.ok(
      gh.calls.some(({ path }) => path.includes("/actions/workflows?") && path.includes("page=2")),
    );

    const missing = fakeGithub({
      workflows: [{ id: 9999, path: ".github/workflows/preview-build-copy.yml" }],
    });
    assert.equal(await sourceForPr({ prNumber: PR, request: missing.request }), null);

    const fallback = fakeGithub({ useRunsFallback: true });
    const fallbackResult = await sourceForPr({ prNumber: PR, request: fallback.request });
    assert.deepEqual(fallbackResult, {
      expected: expectedShape(),
      artifactId: ARTIFACT_ID,
    });
    assert.ok(fallback.calls.some(({ path }) => path.startsWith("/actions/runs?")));
  });

  it("requires a completed successful pull_request run for the current merge sha", async () => {
    for (const overrides of [
      { event: "workflow_dispatch" },
      { status: "in_progress", conclusion: null },
      { conclusion: "failure" },
      { head_sha: NEW_MERGE },
      { workflow_id: 9999 },
      { head_repository: { full_name: "attacker/notable" } },
      { pull_requests: [{ number: 99, head: { sha: HEAD }, base: { sha: BASE } }] },
      { pull_requests: [{ number: PR, head: { sha: NEW_HEAD }, base: { sha: BASE } }] },
      { actor: { login: "dependabot[bot]", type: "Bot" } },
      { triggering_actor: { login: "renovate[bot]", type: "Bot" } },
    ]) {
      const gh = fakeGithub({ runs: [workflowRun(overrides)] });
      assert.equal(await sourceForPr({ prNumber: PR, request: gh.request }), null);
    }
  });

  it("uses only the latest run attempt and rejects a failed newer attempt", async () => {
    const failedLatest = fakeGithub({
      runs: [
        workflowRun({ run_attempt: 1 }),
        workflowRun({ run_attempt: 3, conclusion: "failure" }),
      ],
    });
    assert.equal(await sourceForPr({ prNumber: PR, request: failedLatest.request }), null);

    const pendingLatest = fakeGithub({
      runs: [
        workflowRun({ run_attempt: 1 }),
        workflowRun({ run_attempt: 3, status: "in_progress", conclusion: null }),
      ],
    });
    assert.equal(await sourceForPr({ prNumber: PR, request: pendingLatest.request }), null);

    const successfulLaterAttempt = fakeGithub({
      runs: [
        workflowRun({ run_attempt: 1, conclusion: "failure" }),
        workflowRun({ run_attempt: 3 }),
      ],
      artifacts: [artifact({ id: 9002, name: `notable-preview-${PR}-${RUN_ID}-3` })],
    });
    // The artifact name must match the latest attempt, not attempt 2.
    assert.equal(
      await sourceForPr({ prNumber: PR, request: successfulLaterAttempt.request }),
      null,
    );

    const consistent = fakeGithub({
      runs: [
        workflowRun({ run_attempt: 1, conclusion: "failure" }),
        workflowRun({ run_attempt: 3 }),
      ],
      artifacts: [
        artifact({
          name: `notable-preview-${PR}-${RUN_ID}-1`,
          workflow_run: { id: RUN_ID, run_attempt: 1 },
        }),
        artifact({
          id: 9002,
          name: `notable-preview-${PR}-${RUN_ID}-3`,
          workflow_run: { id: RUN_ID, run_attempt: 3 },
        }),
      ],
    });
    const result = await sourceForPr({ prNumber: PR, request: consistent.request });
    assert.equal(result.artifactId, 9002);
    assert.equal(result.expected.run_attempt, "3");
    assert.equal(result.expected.artifact_name, `notable-preview-${PR}-${RUN_ID}-3`);
    assertAcceptedByValidator(result.expected);
  });

  it("paginates workflow runs and artifacts", async () => {
    const decoyRuns = Array.from({ length: 100 }, (_, i) =>
      workflowRun({ id: 6000 + i, head_sha: NEW_MERGE }),
    );
    const decoyArtifacts = Array.from({ length: 100 }, (_, i) =>
      artifact({ id: 8000 + i, name: `other-${i}` }),
    );
    const gh = fakeGithub({
      runs: [...decoyRuns, workflowRun()],
      artifacts: [...decoyArtifacts, artifact()],
    });
    const result = await sourceForPr({ prNumber: PR, request: gh.request });
    assert.equal(result.artifactId, ARTIFACT_ID);
    assert.ok(gh.calls.some(({ path }) => path.includes("/runs?") && path.includes("page=2")));
    assert.ok(gh.calls.some(({ path }) => path.includes("/artifacts?") && path.includes("page=2")));
  });

  it("requires exactly one unexpired artifact from the exact run", async () => {
    for (const overrides of [
      { expired: true },
      { expires_at: "2020-01-01T00:00:00Z" },
      { name: "notable-preview-62-777-1" },
      { workflow_run: { id: 999, run_attempt: RUN_ATTEMPT } },
      { workflow_run: { id: RUN_ID, run_attempt: RUN_ATTEMPT, head_sha: NEW_MERGE } },
      { id: 0 },
    ]) {
      const gh = fakeGithub({ artifacts: [artifact(overrides)] });
      assert.equal(await sourceForPr({ prNumber: PR, request: gh.request }), null);
    }

    const duplicate = fakeGithub({ artifacts: [artifact(), artifact({ id: 9002 })] });
    assert.equal(await sourceForPr({ prNumber: PR, request: duplicate.request }), null);

    const missing = fakeGithub({ artifacts: [] });
    assert.equal(await sourceForPr({ prNumber: PR, request: missing.request }), null);
  });
});

describe("current main head and merge parents", () => {
  it("requires main to still match the PR base and merge commit parents", async () => {
    for (const overrides of [
      { mainSha: NEW_BASE },
      { mergeCommit: { sha: MERGE, parents: [{ sha: NEW_BASE }, { sha: HEAD }] } },
      { mergeCommit: { sha: MERGE, parents: [{ sha: HEAD }, { sha: BASE }] } },
      { mergeCommit: { sha: MERGE, parents: [{ sha: BASE }] } },
      { mergeCommit: { sha: MERGE, parents: [{ sha: BASE }, { sha: HEAD }, { sha: NEW_BASE }] } },
      { mergeCommit: { sha: NEW_MERGE, parents: [{ sha: BASE }, { sha: HEAD }] } },
    ]) {
      const gh = fakeGithub(overrides);
      assert.equal(await sourceForPr({ prNumber: PR, request: gh.request }), null);
    }
  });

  it("accounts for pagination of files, check runs and statuses", async () => {
    const files = [
      ...Array.from({ length: 100 }, (_, i) => `docs/page-${i}.md`),
      "src/preview.tsx",
    ];
    const checkRuns = [
      ...[checkRun("Build"), checkRun("Unit tests"), checkRun("Lint and format")],
      ...Array.from({ length: 100 }, (_, i) => checkRun(`extra-${i}`)),
    ];
    const statuses = Array.from({ length: 101 }, (_, i) => ({
      context: `external-${i}`,
      state: "success",
    }));
    const gh = fakeGithub({ files, checkRuns, statuses });
    const result = await sourceForPr({ prNumber: PR, request: gh.request });
    assert.equal(result.artifactId, ARTIFACT_ID);
    assert.ok(gh.calls.some(({ path }) => path.includes("/files?") && path.includes("page=2")));
    assert.ok(
      gh.calls.some(({ path }) => path.includes("/check-runs?") && path.includes("page=2")),
    );
    assert.ok(gh.calls.some(({ path }) => path.includes("/statuses?") && path.includes("page=2")));
  });
});
