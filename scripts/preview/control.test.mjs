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
