import assert from "node:assert/strict";
import { test } from "node:test";
import { reconcile } from "./control.mjs";
import { TTL_MS, WARN_MS } from "./policy.mjs";

function pilot() {
  const calls = [],
    comments = new Map(),
    closed = new Set();
  const io = {
    now: 1000,
    state: [],
    candidates: [1, 2, 3, 4, 5],
    async save(rows) {
      io.state = structuredClone(rows);
    },
    async disposition(n) {
      return closed.has(n) ? "closed" : "open";
    },
    async source(n) {
      return {
        artifactId: n,
        expected: { merge_sha: String(n).padStart(40, "0"), head_sha: "a".repeat(40) },
      };
    },
    async deploy(n) {
      assert.equal(row(n).status, "provisioning");
      calls.push(`deploy${n}`);
    },
    async cleanup(n) {
      assert.equal(row(n).status, "pending-cleanup");
      calls.push(`clean${n}`);
    },
    async comment(n, body) {
      comments.set(n, body);
    },
  };
  function row(n) {
    return io.state.find((x) => x.prNumber === n);
  }
  return { io, calls, comments, closed, row };
}

test("concurrent arrivals queue behind three slots; failed cleanup never frees one", async () => {
  const { io, calls, closed, row, comments } = pilot();
  await reconcile(io);
  assert.deepEqual(calls, ["deploy1", "deploy2", "deploy3"]);
  assert.match(comments.get(4), /queued/i);
  closed.add(2);
  const cleanup = io.cleanup;
  io.cleanup = async () => {
    throw Error("offline");
  };
  await assert.rejects(reconcile(io));
  assert.equal(row(2).status, "pending-cleanup");
  assert.equal(row(4).status, "queued");
  io.cleanup = cleanup;
  await reconcile(io);
  assert.deepEqual(calls.slice(3), ["clean2", "deploy4"]);
  assert.equal(row(5).status, "queued");
});

test("a pending build keeps its place without blocking ready queued PRs or new arrivals", async () => {
  const { io, closed, row, calls } = pilot();
  await reconcile(io);
  const queuedAt = row(4).queuedAt;
  const source = io.source;
  io.source = (n) => (n === 4 ? null : source(n));
  io.now += 100;
  io.candidates.push(6);
  closed.add(1);
  closed.add(2);
  await reconcile(io);
  assert.deepEqual(calls.slice(-2), ["deploy5", "deploy6"]);
  assert.equal(row(4).queuedAt, queuedAt);
  io.source = source;
  closed.add(3);
  await reconcile(io);
  assert.equal(row(4).status, "active");
});

test("a reserved probe occupies a slot without comments, deployment or cleanup", async () => {
  const { io, calls, comments, closed, row } = pilot();
  io.state = [{ prNumber: 1, status: "probe", createdAt: 1 }];
  closed.add(1);
  await reconcile(io);
  assert.deepEqual(calls, ["deploy2", "deploy3"]);
  assert.equal(comments.has(1), false);
  assert.equal(row(4).status, "queued");
  await assert.rejects(reconcile(io, { action: "destroy", prNumber: 1, confirm: "pr-1" }));
});

test("failed retries cannot renew a retained slot indefinitely", async () => {
  const { io, row, calls } = pilot();
  io.candidates = [1];
  io.deploy = async () => {
    throw Error("offline");
  };
  await assert.rejects(reconcile(io));
  io.now += TTL_MS - 1;
  await assert.rejects(reconcile(io, { action: "redeploy", prNumber: 1 }));
  io.now++;
  await reconcile(io);
  assert.equal(row(1).status, "destroyed");
  assert.deepEqual(calls, ["clean1"]);
});

test("warn then expire without resurrecting an expired build on schedule", async () => {
  const { io, calls, comments } = pilot();
  io.candidates = [1];
  await reconcile(io);
  io.now += TTL_MS - WARN_MS;
  await reconcile(io);
  assert.match(comments.get(1), /48 hours/);
  io.now += WARN_MS;
  await reconcile(io);
  await reconcile(io);
  assert.deepEqual(calls, ["deploy1", "clean1"]);
});

test("failed deployment is recorded and a manual retry is possible", async () => {
  const { io, row, comments } = pilot();
  io.candidates = [1];
  const deploy = io.deploy;
  io.deploy = async () => {
    throw Error("private failure");
  };
  await assert.rejects(reconcile(io));
  assert.equal(row(1).status, "failed");
  assert.doesNotMatch(comments.get(1), /private failure/);
  io.deploy = deploy;
  await reconcile(io, { action: "redeploy", prNumber: 1 });
  assert.equal(row(1).status, "active");
});

test("manual pause blocks pushes; extend does not deploy; destroy requires exact confirmation", async () => {
  const { io, row, calls } = pilot();
  io.candidates = [1];
  await reconcile(io);
  const manual = (action, confirm) => reconcile(io, { action, prNumber: 1, confirm });
  await manual("pause");
  io.now += 9000;
  await manual("extend");
  assert.equal(row(1).expiresAt, io.now + TTL_MS);
  const old = io.source;
  io.source = async (n) => {
    const x = await old(n);
    x.expected.merge_sha = "c".repeat(40);
    return x;
  };
  await reconcile(io);
  assert.equal(calls.length, 1);
  await manual("resume");
  assert.equal(calls.length, 2);
  await assert.rejects(manual("destroy", "pr-2"));
  assert.equal(calls.length, 2);
  await manual("destroy", "pr-1");
  assert.equal(row(1).status, "destroyed");
});

test("a failed deployment holds an occupied slot, warns operators, and frees FIFO capacity only after verified teardown", async () => {
  const { io, calls, comments, row } = pilot();
  io.candidates = [1, 2, 3, 4, 5];
  const deploy = io.deploy;
  io.deploy = async (n) => {
    if (n === 2) throw Error("private failure");
    await deploy(n);
  };
  await assert.rejects(reconcile(io));
  assert.deepEqual(calls, ["deploy1", "deploy3"]);
  assert.equal(row(2).status, "failed");
  assert.equal(row(2).hasResources, true);
  assert.equal(row(4).status, "queued");
  assert.equal(row(5).status, "queued");
  assert.match(comments.get(2), /failed/i);
  assert.match(comments.get(2), /occupy a slot/i);
  assert.match(comments.get(2), /Expires/);
  assert.doesNotMatch(comments.get(2), /private failure/);
  assert.doesNotMatch(comments.get(2), /Use Extend/);

  // Keep the other two occupied slots alive past the failed record's expiry.
  for (const n of [1, 3]) row(n).expiresAt += 5 * 24 * 60 * 60 * 1000;
  io.now = row(2).expiresAt - WARN_MS;
  await reconcile(io);
  assert.match(comments.get(2), /48 hours/);
  assert.match(comments.get(2), /Redeploy|Destroy/);
  const warned = comments.get(2);
  await reconcile(io);
  assert.equal(comments.get(2), warned);

  // Unverified cleanup keeps the slot occupied and both queued PRs waiting.
  io.now = row(2).expiresAt;
  const cleanup = io.cleanup;
  io.cleanup = async () => {
    throw Error("offline");
  };
  await assert.rejects(reconcile(io));
  assert.equal(row(2).status, "pending-cleanup");
  assert.equal(row(4).status, "queued");
  assert.equal(row(5).status, "queued");

  // Verified teardown frees exactly one slot; oldest queued PR advances first.
  io.cleanup = cleanup;
  await reconcile(io);
  assert.equal(row(2).status, "destroyed");
  assert.equal(row(4).status, "active");
  assert.equal(row(5).status, "queued");
  assert.deepEqual(calls.slice(2), ["clean2", "deploy4"]);
});

test("a resource-free failed record on a closed PR retires without cleanup or consuming capacity", async () => {
  const { io, calls, closed, row } = pilot();
  io.candidates = [1, 2, 3];
  await reconcile(io);
  assert.deepEqual(calls, ["deploy1", "deploy2", "deploy3"]);
  io.state.push({
    prNumber: 4,
    sha: String(4).padStart(40, "0"),
    head: "a".repeat(40),
    revision: "pilot",
    status: "failed",
    hasResources: false,
    createdAt: 1000,
    lastRedeployAt: 1000,
    expiresAt: null,
    warnedAt: null,
    comment: "",
  });
  closed.add(4);

  await reconcile(io);
  assert.equal(row(4).status, "destroyed");
  assert.deepEqual(calls, ["deploy1", "deploy2", "deploy3"]);
});

test("missing or stale source cannot deploy, valid newer build updates in place", async () => {
  const { io, calls, row } = pilot();
  io.candidates = [1];
  const source = io.source;
  io.source = async () => null;
  await reconcile(io);
  assert.equal(calls.length, 0);
  io.source = source;
  await reconcile(io);
  io.now += 100;
  io.source = async () => ({
    artifactId: 9,
    expected: { merge_sha: "b".repeat(40), head_sha: "c".repeat(40) },
  });
  await reconcile(io);
  assert.equal(row(1).expiresAt, io.now + TTL_MS);
  assert.deepEqual(calls, ["deploy1", "deploy1"]);
});

test("paused preview with a new head is not resurrected after destroy, but explicit redeploy and newer heads work", async () => {
  const { io, row, calls } = pilot();
  let head = "a".repeat(40);
  let merge = "1".repeat(40);
  io.candidates = [1];
  io.source = async () => ({ artifactId: 11, expected: { merge_sha: merge, head_sha: head } });
  await reconcile(io);
  await reconcile(io, { action: "pause", prNumber: 1 });
  head = "b".repeat(40);
  merge = "2".repeat(40);
  await reconcile(io);
  await reconcile(io, { action: "destroy", prNumber: 1, confirm: "pr-1" });
  assert.equal(row(1).status, "destroyed");
  assert.equal(row(1).head, "b".repeat(40));
  await reconcile(io);
  assert.equal(row(1).status, "destroyed");
  assert.deepEqual(calls, ["deploy1", "clean1"]);

  await reconcile(io, { action: "redeploy", prNumber: 1 });
  assert.equal(row(1).status, "active");
  assert.equal(row(1).head, "b".repeat(40));
  assert.deepEqual(calls, ["deploy1", "clean1", "deploy1"]);

  await reconcile(io, { action: "pause", prNumber: 1 });
  head = "c".repeat(40);
  merge = "3".repeat(40);
  io.now = row(1).expiresAt;
  await reconcile(io);
  assert.equal(row(1).status, "destroyed");
  assert.equal(row(1).head, "c".repeat(40));
  await reconcile(io);
  assert.equal(row(1).status, "destroyed");
  assert.deepEqual(calls, ["deploy1", "clean1", "deploy1", "clean1"]);

  head = "d".repeat(40);
  merge = "4".repeat(40);
  await reconcile(io);
  assert.equal(row(1).status, "active");
  assert.equal(row(1).head, "d".repeat(40));
  assert.deepEqual(calls, ["deploy1", "clean1", "deploy1", "clean1", "deploy1"]);
});

test("expiry records a paused PR's current head even before its new build exists", async () => {
  const { io, row, calls } = pilot();
  let source = {
    artifactId: 1,
    expected: { merge_sha: "1".repeat(40), head_sha: "a".repeat(40) },
  };
  io.candidates = [1];
  io.source = async () => source;
  await reconcile(io);
  await reconcile(io, { action: "pause", prNumber: 1 });
  source = null;
  io.disposition = async () => ({ reason: "open", head: "b".repeat(40) });
  io.now = row(1).expiresAt;
  await reconcile(io);
  assert.equal(row(1).status, "destroyed");
  assert.equal(row(1).head, "b".repeat(40));
  source = {
    artifactId: 2,
    expected: { merge_sha: "2".repeat(40), head_sha: "b".repeat(40) },
  };
  await reconcile(io);
  assert.equal(row(1).status, "destroyed");
  assert.deepEqual(calls, ["deploy1", "clean1"]);
  source = {
    artifactId: 3,
    expected: { merge_sha: "3".repeat(40), head_sha: "c".repeat(40) },
  };
  await reconcile(io);
  assert.equal(row(1).status, "active");
  assert.equal(row(1).head, "c".repeat(40));
});

test("a queued PR torn down for temporary ineligibility keeps supported queue reentry", async () => {
  const { io, row, calls } = pilot();
  io.candidates = [1, 2, 3, 4];
  await reconcile(io);
  assert.equal(row(4).status, "queued");
  io.disposition = async (n) => (n === 4 ? "paused" : "open");
  await reconcile(io);
  assert.equal(row(4).status, "destroyed");
  assert.equal(row(4).reenter, true);
  io.disposition = async (n) => (n === 1 ? "closed" : "open");
  await reconcile(io);
  assert.equal(row(4).status, "active");
  assert.deepEqual(calls, ["deploy1", "deploy2", "deploy3", "clean1", "deploy4"]);
});

test("one PR disposition failure does not block other expiries, warnings or queue promotion", async () => {
  const { io, row, calls, comments } = pilot();
  io.candidates = [1, 2, 3, 4];
  await reconcile(io);
  io.now = row(1).expiresAt;
  row(2).expiresAt = io.now + WARN_MS - 1000;
  row(3).expiresAt = io.now + TTL_MS;
  io.disposition = async (n) => {
    if (n === 3) throw Object.assign(new Error("HTTP 503"), { status: 503 });
    return "open";
  };
  await assert.rejects(reconcile(io), /PRs 3\b/);
  assert.equal(row(1).status, "destroyed");
  assert.equal(row(4).status, "active");
  assert.match(comments.get(2), /48 hours/);
  assert.equal(row(3).status, "active");
  assert.deepEqual(calls, ["deploy1", "deploy2", "deploy3", "clean1", "deploy4"]);
});

test("a queued PR whose disposition fails keeps its FIFO place for the next sync", async () => {
  const { io, row, calls } = pilot();
  io.candidates = [1, 2, 3, 4];
  await reconcile(io);
  const queuedAt = row(4).queuedAt;
  io.disposition = async (n) => {
    if (n === 4) throw new Error("HTTP 503");
    return "open";
  };
  await assert.rejects(reconcile(io), /PRs 4\b/);
  assert.equal(row(4).status, "queued");
  assert.equal(row(4).queuedAt, queuedAt);
  io.disposition = async (n) => (n === 1 ? "closed" : "open");
  await reconcile(io);
  assert.equal(row(4).status, "active");
  assert.deepEqual(calls, ["deploy1", "deploy2", "deploy3", "clean1", "deploy4"]);
});

test("reset validates and stages the replacement before any destructive teardown", async () => {
  const { io, row, calls } = pilot();
  io.candidates = [1];
  await reconcile(io);
  const events = [];
  io.stage = async (n, source) => {
    events.push(["stage", n, source.artifactId]);
    throw Error("invalid artifact");
  };
  io.discard = async () => events.push(["discard"]);
  io.cleanup = async (n) => {
    events.push(["clean", n]);
    calls.push(`clean${n}`);
  };
  await assert.rejects(reconcile(io, { action: "reset", prNumber: 1, confirm: "pr-1" }));
  assert.deepEqual(events, [["stage", 1, 1]]);
  assert.equal(row(1).status, "active");
  assert.deepEqual(calls, ["deploy1"]);
});

test("reset discards the staged replacement and never tears down when the build changes during preflight", async () => {
  const { io, row, calls } = pilot();
  io.candidates = [1];
  const original = {
    artifactId: 11,
    expected: { merge_sha: "1".repeat(40), head_sha: "a".repeat(40) },
  };
  const changed = {
    artifactId: 12,
    expected: { merge_sha: "2".repeat(40), head_sha: "b".repeat(40) },
  };
  let current = original;
  io.source = async () => current;
  await reconcile(io);
  const events = [];
  const handle = { staged: true };
  io.stage = async (n, source) => {
    events.push(["stage", n, source.artifactId]);
    current = changed;
    return handle;
  };
  io.discard = async (value) => events.push(["discard", value === handle]);
  io.cleanup = async (n) => {
    events.push(["clean", n]);
    calls.push(`clean${n}`);
  };
  await assert.rejects(reconcile(io, { action: "reset", prNumber: 1, confirm: "pr-1" }));
  assert.deepEqual(events, [
    ["stage", 1, 11],
    ["discard", true],
  ]);
  assert.equal(row(1).status, "active");
  assert.deepEqual(calls, ["deploy1"]);
});

test("a successful reset reuses validated staging and always cleans it up", async () => {
  const { io, row, calls } = pilot();
  io.candidates = [1];
  const source = {
    artifactId: 11,
    expected: { merge_sha: "1".repeat(40), head_sha: "a".repeat(40) },
  };
  io.source = async () => source;
  const events = [];
  const handle = { staged: true };
  io.stage = async (n, stagedSource) => {
    events.push(["stage", n, stagedSource.artifactId]);
    return handle;
  };
  io.discard = async (value) => events.push(["discard", value === handle]);
  const originalDeploy = io.deploy;
  io.deploy = async (n, build, staged) => {
    events.push(["deploy", staged === handle]);
    await originalDeploy(n, build, staged);
  };
  io.cleanup = async (n) => {
    events.push(["clean", n]);
    calls.push(`clean${n}`);
  };
  await reconcile(io);
  events.length = 0;
  calls.length = 0;
  await reconcile(io, { action: "reset", prNumber: 1, confirm: "pr-1" });
  assert.deepEqual(events, [
    ["stage", 1, 11],
    ["clean", 1],
    ["deploy", true],
    ["discard", true],
  ]);
  assert.equal(row(1).status, "active");
  assert.deepEqual(calls, ["clean1", "deploy1"]);
});

test("reset cleans staged staging when destructive cleanup fails", async () => {
  const { io, row, calls } = pilot();
  io.candidates = [1];
  io.source = async () => ({
    artifactId: 11,
    expected: { merge_sha: "1".repeat(40), head_sha: "a".repeat(40) },
  });
  await reconcile(io);
  const events = [];
  const handle = { staged: true };
  io.stage = async () => {
    events.push("stage");
    return handle;
  };
  io.discard = async (value) => events.push(["discard", value === handle]);
  io.cleanup = async () => {
    events.push("clean");
    throw Error("offline");
  };
  await assert.rejects(reconcile(io, { action: "reset", prNumber: 1, confirm: "pr-1" }));
  assert.deepEqual(events, ["stage", "clean", ["discard", true]]);
  assert.equal(row(1).status, "pending-cleanup");
  assert.deepEqual(calls, ["deploy1"]);
});

test("redeploy of a paused preview is rejected explicitly with actionable guidance", async () => {
  const { io, row, calls } = pilot();
  io.candidates = [1];
  await reconcile(io);
  await reconcile(io, { action: "pause", prNumber: 1 });
  const before = structuredClone(row(1));
  await assert.rejects(
    reconcile(io, { action: "redeploy", prNumber: 1 }),
    /paused.*resume|resume.*redeploy/i,
  );
  assert.deepEqual(row(1), before);
  assert.equal(row(1).status, "paused");
  assert.deepEqual(calls, ["deploy1"]);
});

test("reset aborts preserving existing data and discards staging when disposition observes a changed head", async () => {
  const { io, row, calls } = pilot();
  io.candidates = [1];
  const source = {
    artifactId: 11,
    expected: { merge_sha: "1".repeat(40), head_sha: "a".repeat(40) },
  };
  io.source = async () => source;
  await reconcile(io);
  const events = [];
  const handle = { staged: true };
  io.stage = async (n, stagedSource) => {
    events.push(["stage", n, stagedSource.artifactId]);
    return handle;
  };
  io.discard = async (value) => events.push(["discard", value === handle]);
  io.cleanup = async (n) => {
    events.push(["clean", n]);
    calls.push(`clean${n}`);
  };
  io.disposition = async () => ({ reason: "open", head: "b".repeat(40) });
  const before = structuredClone(row(1));
  await assert.rejects(
    reconcile(io, { action: "reset", prNumber: 1, confirm: "pr-1" }),
    /changed/i,
  );
  assert.deepEqual(events, [
    ["stage", 1, 11],
    ["discard", true],
  ]);
  assert.deepEqual(row(1), before);
  assert.equal(row(1).status, "active");
  assert.equal(row(1).head, "a".repeat(40));
  assert.deepEqual(calls, ["deploy1"]);
});

test("reset revalidates the replacement immediately before teardown when the build changes after preflight", async () => {
  const { io, row, calls } = pilot();
  io.candidates = [1];
  let source = {
    artifactId: 11,
    expected: { merge_sha: "1".repeat(40), head_sha: "a".repeat(40) },
  };
  io.source = async () => source;
  await reconcile(io);
  const events = [];
  const handle = { staged: true };
  io.stage = async (n, stagedSource) => {
    events.push(["stage", n, stagedSource.artifactId]);
    return handle;
  };
  io.discard = async (value) => events.push(["discard", value === handle]);
  io.cleanup = async (n) => {
    events.push(["clean", n]);
    calls.push(`clean${n}`);
  };
  io.disposition = async () => {
    source = {
      artifactId: 12,
      expected: { merge_sha: "2".repeat(40), head_sha: "b".repeat(40) },
    };
    return "open";
  };
  const before = structuredClone(row(1));
  await assert.rejects(
    reconcile(io, { action: "reset", prNumber: 1, confirm: "pr-1" }),
    /changed/i,
  );
  assert.deepEqual(events, [
    ["stage", 1, 11],
    ["discard", true],
  ]);
  assert.deepEqual(row(1), before);
  assert.equal(row(1).status, "active");
  assert.deepEqual(calls, ["deploy1"]);
});

test("pending-cleanup retries preserve the original teardown head so a later push deploys", async () => {
  const { io, row, calls } = pilot();
  io.candidates = [1];
  let source = {
    artifactId: 1,
    expected: { merge_sha: "1".repeat(40), head_sha: "a".repeat(40) },
  };
  io.source = async () => source;
  await reconcile(io);
  const cleanup = io.cleanup;
  io.cleanup = async () => {
    calls.push("clean-fail");
    throw Error("offline");
  };
  io.now = row(1).expiresAt;
  await assert.rejects(reconcile(io));
  assert.equal(row(1).status, "pending-cleanup");
  assert.equal(row(1).head, "a".repeat(40));
  source = {
    artifactId: 2,
    expected: { merge_sha: "2".repeat(40), head_sha: "b".repeat(40) },
  };
  io.cleanup = cleanup;
  await reconcile(io);
  assert.equal(row(1).status, "destroyed");
  assert.equal(row(1).head, "a".repeat(40));
  assert.deepEqual(calls, ["deploy1", "clean-fail", "clean1"]);
  await reconcile(io);
  assert.equal(row(1).status, "active");
  assert.equal(row(1).head, "b".repeat(40));
  assert.deepEqual(calls, ["deploy1", "clean-fail", "clean1", "deploy1"]);
});

test("a queued PR whose disposition fails is deferred for the cycle so the next queued PR promotes", async () => {
  const { io, row, calls } = pilot();
  io.candidates = [1, 2, 3, 4, 5];
  await reconcile(io);
  assert.equal(row(4).status, "queued");
  assert.equal(row(5).status, "queued");
  const queuedAt = row(4).queuedAt;
  io.now += 10;
  io.disposition = async (n) => {
    if (n === 4) throw new Error("HTTP 503");
    return n === 1 ? "closed" : "open";
  };
  await assert.rejects(reconcile(io), /PRs 4\b/);
  assert.equal(row(1).status, "destroyed");
  assert.equal(row(4).status, "queued");
  assert.equal(row(4).queuedAt, queuedAt);
  assert.equal(row(5).status, "active");
  assert.deepEqual(calls, ["deploy1", "deploy2", "deploy3", "clean1", "deploy5"]);
});

test("explicit redeploy at exact expiry is rejected instead of succeeding without a deployment", async () => {
  const { io, row, calls } = pilot();
  io.candidates = [1];
  await reconcile(io);
  const before = structuredClone(row(1));
  io.now = row(1).expiresAt;
  await assert.rejects(reconcile(io, { action: "redeploy", prNumber: 1 }), /expired/i);
  assert.deepEqual(row(1), before);
  assert.deepEqual(calls, ["deploy1"]);
});
