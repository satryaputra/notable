import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createResources } from "./cloud-resources.mjs";
import { PREVIEW_BASE_DOMAIN } from "./seed.mjs";

const PR = 62;
const PREVIEW_NAMES = {
  prNumber: PR,
  host: `pr-${PR}.${PREVIEW_BASE_DOMAIN}`,
  databaseName: `notable-preview-pr-${PR}`,
  bucketName: `notable-preview-pr-${PR}`,
};
const PREVIEW_PATH = `/workers/workers/notable-preview/previews/pr-${PR}`;
const JSON_HEADERS = { "Content-Type": "application/json" };

function httpError(status, message = `HTTP ${status}`) {
  return Object.assign(new Error(message), { status });
}

/** In-memory Cloudflare account-relative API; returns unwrapped `result`. */
function createFakeCloudflare(options = {}) {
  const {
    envelope = false,
    ignoreNameFilter = false,
    perPage = 1000,
    seedDatabases = [],
    seedBuckets = {},
    seedPreviews = [],
    onCall = null,
  } = options;

  const databases = new Map();
  for (const row of seedDatabases) databases.set(row.uuid, { ...row });
  const buckets = new Map();
  for (const [name, objects] of Object.entries(seedBuckets)) {
    buckets.set(name, new Map(Object.entries(objects)));
  }
  const previews = new Set(seedPreviews);
  const calls = [];
  const faults = [];
  let nextDatabase = 1;

  function reply(result, resultInfo) {
    if (!envelope) {
      if (resultInfo !== undefined) {
        if (Array.isArray(result)) {
          Object.defineProperty(result, "result_info", { value: resultInfo, enumerable: false });
          return result;
        }
        return { ...result, result_info: resultInfo };
      }
      return result;
    }
    return { success: true, errors: [], messages: [], result, result_info: resultInfo };
  }

  function failNext({ method, path, status, times = 1, message }) {
    faults.push({ method, path, status, times, message });
  }

  async function api(method, path, body, headers) {
    calls.push({ method, path, body, headers });
    for (const fault of faults) {
      if (
        fault.times > 0 &&
        (!fault.method || fault.method === method) &&
        (!fault.path || fault.path === path)
      ) {
        fault.times -= 1;
        throw httpError(fault.status, fault.message ?? `injected ${fault.status}`);
      }
    }
    if (onCall) {
      const override = await onCall({ method, path, body, headers, databases, buckets, previews });
      if (override !== undefined) return override;
    }

    const url = new URL(path, "https://cloudflare-account.invalid");
    const segments = url.pathname.split("/").filter(Boolean);
    const [service, ...rest] = segments;

    if (service === "d1" && rest[0] === "database") {
      if (rest.length === 1 && method === "GET") {
        const name = url.searchParams.get("name");
        const rows = [...databases.values()].filter(
          (row) => ignoreNameFilter || name === null || row.name === name,
        );
        return reply(rows, { count: rows.length, page: 1, per_page: 1000 });
      }
      if (rest.length === 1 && method === "POST") {
        if (typeof body?.name !== "string" || body.name === "")
          throw httpError(400, "name required");
        if ([...databases.values()].some((row) => row.name === body.name)) {
          throw httpError(409, `database ${body.name} already exists`);
        }
        const row = { uuid: `db-uuid-${nextDatabase++}`, name: body.name };
        databases.set(row.uuid, row);
        return reply(row);
      }
      if (rest.length === 2 && method === "GET") {
        const row = databases.get(rest[1]);
        if (!row) throw httpError(404, "database not found");
        return reply(row);
      }
      if (rest.length === 2 && method === "DELETE") {
        if (!databases.delete(rest[1])) throw httpError(404, "database not found");
        return reply(null);
      }
      throw httpError(405, `unsupported D1 call ${method} ${path}`);
    }

    if (service === "r2" && rest[0] === "buckets") {
      const bucketName = rest[1];
      if (rest.length === 1) throw httpError(400, "bucket-specific calls only");
      if (rest.length === 2) {
        if (method === "GET") {
          if (!buckets.has(bucketName)) throw httpError(404, "bucket not found");
          return reply({ name: bucketName });
        }
        if (method === "PUT") {
          if (buckets.has(bucketName)) throw httpError(409, "bucket already exists");
          buckets.set(bucketName, new Map());
          return reply({ name: bucketName });
        }
        if (method === "DELETE") {
          if (!buckets.delete(bucketName)) throw httpError(404, "bucket not found");
          return reply(null);
        }
      }
      if (rest.length === 3 && rest[2] === "objects") {
        const objects = buckets.get(bucketName);
        if (!objects) throw httpError(404, "bucket not found");
        if (method === "GET") {
          const limit = Number(url.searchParams.get("per_page") ?? perPage);
          const cursor = url.searchParams.get("cursor");
          const allKeys = [...objects.keys()].sort();
          const start = cursor ? Number(cursor.replace(/^cursor-/, "")) : 0;
          if (!Number.isInteger(start) || start < 0 || start > allKeys.length) {
            throw httpError(400, `invalid cursor ${cursor}`);
          }
          const page = allKeys.slice(start, start + limit).map((key) => ({ key, size: 1 }));
          const next = start + page.length;
          const isTruncated = next < allKeys.length;
          return reply(page, {
            per_page: limit,
            is_truncated: isTruncated,
            cursor: isTruncated ? `cursor-${next}` : undefined,
          });
        }
        if (method === "DELETE") {
          if (!Array.isArray(body) || body.length === 0 || body.length > 1000) {
            throw httpError(400, "expected 1..1000 keys");
          }
          const deleted = [];
          for (const key of body) {
            if (typeof key === "string" && objects.delete(key)) deleted.push({ key });
          }
          return reply(deleted);
        }
      }
      throw httpError(405, `unsupported R2 call ${method} ${path}`);
    }

    if (
      service === "workers" &&
      rest[0] === "workers" &&
      rest[1] === "notable-preview" &&
      rest[2] === "previews" &&
      rest.length === 4
    ) {
      const previewName = rest[3];
      if (method === "GET") {
        if (!previews.has(previewName)) throw httpError(404, "preview not found");
        return reply({
          id: `preview-${previewName}`,
          name: previewName,
          slug: previewName,
          urls: [`https://${previewName}.notable-preview.satryaputra.com`],
        });
      }
      if (method === "DELETE") {
        if (!previews.delete(previewName)) throw httpError(404, "preview not found");
        return reply(null);
      }
    }

    throw httpError(404, `unexpected path ${path}`);
  }

  return {
    api,
    calls,
    databases,
    buckets,
    previews,
    failNext,
    destructiveCalls: () =>
      calls.filter((call) => call.method === "DELETE" || call.method === "PUT"),
  };
}

function createSubject(fake, overrides = {}) {
  return createResources({
    api: fake.api,
    maxAttempts: 3,
    baseDelayMs: 0,
    ...overrides,
  });
}

function filledBucket(count, prefix = "file/") {
  return Object.fromEntries(
    Array.from({ length: count }, (_, index) => [
      `${prefix}${String(index).padStart(5, "0")}.bin`,
      "x",
    ]),
  );
}

function fullEnvironment(overrides = {}) {
  return createFakeCloudflare({
    seedDatabases: [
      { uuid: "prod-db", name: "notable" },
      { uuid: "near-db", name: "notable-preview-pr-620" },
      { uuid: "exact-db", name: PREVIEW_NAMES.databaseName },
    ],
    seedBuckets: {
      notable: { "prod.txt": "keep" },
      "notable-preview-pr-620": { "other.txt": "keep" },
      [PREVIEW_NAMES.bucketName]: filledBucket(2501),
    },
    seedPreviews: ["pr-62", "pr-620"],
    ...overrides,
  });
}

describe("provision", () => {
  it("creates exact preview D1 database and R2 bucket and returns stable host", async () => {
    const fake = createFakeCloudflare();
    const result = await createSubject(fake).provision(PR);

    assert.deepEqual(result, {
      databaseId: "db-uuid-1",
      bucketName: PREVIEW_NAMES.bucketName,
      host: PREVIEW_NAMES.host,
    });
    assert.equal(fake.databases.get("db-uuid-1")?.name, PREVIEW_NAMES.databaseName);
    assert.ok(fake.buckets.has(PREVIEW_NAMES.bucketName));
    assert.deepEqual(
      fake.calls.map(({ method, path }) => `${method} ${path}`),
      [
        `GET /d1/database?name=${PREVIEW_NAMES.databaseName}`,
        `POST /d1/database`,
        `GET /r2/buckets/${PREVIEW_NAMES.bucketName}`,
        `PUT /r2/buckets/${PREVIEW_NAMES.bucketName}`,
      ],
    );
    assert.deepEqual(fake.calls[1].headers, JSON_HEADERS);
    assert.equal(fake.calls[1].body.name, PREVIEW_NAMES.databaseName);
  });

  it("reuses exact existing resources without creating duplicates", async () => {
    const fake = createFakeCloudflare({
      seedDatabases: [{ uuid: "existing-db", name: PREVIEW_NAMES.databaseName }],
      seedBuckets: { [PREVIEW_NAMES.bucketName]: { "existing.txt": "ok" } },
    });
    const subject = createSubject(fake);

    const first = await subject.provision(PR);
    const second = await subject.provision(PR);
    assert.equal(first.databaseId, "existing-db");
    assert.deepEqual(second, first);
    assert.equal(fake.databases.size, 1);
    assert.equal(fake.buckets.get(PREVIEW_NAMES.bucketName).get("existing.txt"), "ok");
    assert.equal(fake.destructiveCalls().length, 0);
  });

  it("never matches prefix-similar or production resources", async () => {
    const fake = createFakeCloudflare({
      ignoreNameFilter: true,
      seedDatabases: [
        { uuid: "prod-db", name: "notable" },
        { uuid: "hosted-db", name: "notable-hosted-local" },
        { uuid: "worker-db", name: "notable-preview" },
        { uuid: "shorter-db", name: "notable-preview-pr-6" },
        { uuid: "longer-db", name: "notable-preview-pr-620" },
        { uuid: "local-db", name: "notable-preview-pr-62-local" },
      ],
      seedBuckets: {
        notable: { "keep.txt": "prod" },
        "notable-preview-pr-620": { "keep.txt": "other" },
      },
    });
    const result = await createSubject(fake).provision(PR);

    assert.equal(result.databaseId, "db-uuid-1");
    assert.equal(result.bucketName, PREVIEW_NAMES.bucketName);
    assert.equal(fake.databases.get("prod-db")?.name, "notable");
    assert.equal(fake.databases.get("longer-db")?.name, "notable-preview-pr-620");
    assert.equal(fake.buckets.get("notable").get("keep.txt"), "prod");
    assert.equal(fake.buckets.get("notable-preview-pr-620").get("keep.txt"), "other");
  });

  it("rejects invalid PR numbers without calling the API", async () => {
    for (const pr of [0, -1, 1.5, "62", Number.MAX_SAFE_INTEGER + 1, undefined, null]) {
      const fake = createFakeCloudflare();
      await assert.rejects(
        () => createSubject(fake).provision(pr),
        (error) => error.code === "INVALID_PR",
      );
      assert.equal(fake.calls.length, 0);
    }
  });

  it("retries transient GET failures and succeeds", async () => {
    const fake = createFakeCloudflare();
    fake.failNext({ method: "GET", status: 503, times: 2 });

    const result = await createSubject(fake).provision(PR);
    assert.equal(result.databaseId, "db-uuid-1");
    assert.equal(
      fake.calls.filter((call) => call.path === `/d1/database?name=${PREVIEW_NAMES.databaseName}`)
        .length,
      3,
    );
  });

  it("retries transient create errors only after rechecking exact state", async () => {
    const fake = createFakeCloudflare();
    fake.failNext({ method: "POST", status: 503 });
    // Simulate the POST having applied before the 503 was returned.
    const originalApi = fake.api;
    let postAttempts = 0;
    const subject = createResources({
      api: async (method, path, body, headers) => {
        if (method === "POST" && path === "/d1/database") {
          postAttempts += 1;
          if (postAttempts === 1) {
            fake.databases.set("race-db", { uuid: "race-db", name: PREVIEW_NAMES.databaseName });
            throw httpError(503, "timeout after commit");
          }
        }
        return originalApi(method, path, body, headers);
      },
      maxAttempts: 3,
      baseDelayMs: 0,
    });

    const result = await subject.provision(PR);
    assert.equal(result.databaseId, "race-db");
    assert.equal(postAttempts, 1);
    assert.equal(fake.databases.size, 1);
  });

  it("reuses an existing database when create conflicts with a concurrent provision", async () => {
    const fake = createFakeCloudflare();
    let conflicts = 0;
    const originalApi = fake.api;
    const subject = createResources({
      api: async (method, path, body, headers) => {
        if (method === "POST" && path === "/d1/database" && conflicts === 0) {
          conflicts += 1;
          fake.databases.set("concurrent-db", { uuid: "concurrent-db", name: body.name });
          throw httpError(409, "already exists");
        }
        if (
          method === "PUT" &&
          path === `/r2/buckets/${PREVIEW_NAMES.bucketName}` &&
          conflicts === 1
        ) {
          conflicts += 1;
          fake.buckets.set(PREVIEW_NAMES.bucketName, new Map());
          throw httpError(409, "already exists");
        }
        return originalApi(method, path, body, headers);
      },
      maxAttempts: 3,
      baseDelayMs: 0,
    });

    const result = await subject.provision(PR);
    assert.equal(result.databaseId, "concurrent-db");
    assert.equal(result.bucketName, PREVIEW_NAMES.bucketName);
    assert.equal(conflicts, 2);
  });

  it("fails closed on persistent transient errors while preserving status", async () => {
    const fake = createFakeCloudflare();
    fake.failNext({ method: "GET", status: 503, times: 10 });
    await assert.rejects(
      () => createSubject(fake).provision(PR),
      (error) => error.status === 503 && error.code === "API_ERROR",
    );
    assert.equal(fake.calls.filter((call) => call.method === "GET").length, 3);
  });

  it("does not retry authorization failures", async () => {
    const fake = createFakeCloudflare();
    fake.failNext({ method: "GET", status: 403 });
    await assert.rejects(
      () => createSubject(fake).provision(PR),
      (error) => error.status === 403,
    );
    assert.equal(fake.calls.length, 1);
  });

  it("fails closed on ambiguous or mismatched resource responses", async () => {
    const ambiguous = createFakeCloudflare({
      onCall: ({ method, path }) => {
        if (method === "GET" && path.startsWith("/d1/database?")) {
          return [
            { uuid: "db-a", name: PREVIEW_NAMES.databaseName },
            { uuid: "db-b", name: PREVIEW_NAMES.databaseName },
          ];
        }
        return undefined;
      },
    });
    await assert.rejects(
      () => createSubject(ambiguous).provision(PR),
      (error) => error.code === "AMBIGUOUS_RESOURCE",
    );
    assert.equal(ambiguous.destructiveCalls().length, 0);

    const mismatched = createFakeCloudflare({
      onCall: ({ method, path }) => {
        if (method === "POST" && path === "/d1/database") {
          return { uuid: "prod-id", name: "notable" };
        }
        return undefined;
      },
    });
    await assert.rejects(
      () => createSubject(mismatched).provision(PR),
      (error) => error.code === "UNEXPECTED_RESOURCE",
    );
    assert.equal(mismatched.buckets.size, 0);
  });

  it("supports wrapped envelope responses", async () => {
    const fake = createFakeCloudflare({ envelope: true });
    const result = await createSubject(fake).provision(PR);
    assert.equal(result.databaseId, "db-uuid-1");
    assert.equal(result.bucketName, PREVIEW_NAMES.bucketName);
  });
});

describe("inspect", () => {
  it("reports exact resources or nulls when absent", async () => {
    const empty = createFakeCloudflare();
    const subject = createSubject(empty);
    assert.deepEqual(await subject.inspect(PR), {
      databaseId: null,
      bucketName: null,
      preview: false,
    });

    const fake = createFakeCloudflare({
      seedDatabases: [
        { uuid: "prod-db", name: "notable" },
        { uuid: "other-db", name: "notable-preview-pr-620" },
        { uuid: "exact-db", name: PREVIEW_NAMES.databaseName },
      ],
      seedBuckets: {
        [PREVIEW_NAMES.bucketName]: { "a.txt": "a" },
        "notable-preview-pr-620": { "b.txt": "b" },
      },
      seedPreviews: ["pr-62", "pr-620"],
      ignoreNameFilter: true,
    });
    assert.deepEqual(await createSubject(fake).inspect(PR), {
      databaseId: "exact-db",
      bucketName: PREVIEW_NAMES.bucketName,
      preview: true,
    });
  });

  it("fails closed on permission errors, malformed preview identity and ambiguous D1 rows", async () => {
    const forbidden = createFakeCloudflare();
    forbidden.failNext({ method: "GET", status: 403 });
    await assert.rejects(
      () => createSubject(forbidden).inspect(PR),
      (error) => error.status === 403,
    );

    const wrongPreview = createFakeCloudflare({
      onCall: ({ method, path }) => {
        if (method === "GET" && path === PREVIEW_PATH) return { name: "pr-63", slug: "pr-63" };
        return undefined;
      },
    });
    await assert.rejects(
      () => createSubject(wrongPreview).inspect(PR),
      (error) => error.code === "UNEXPECTED_RESOURCE",
    );

    const wrongBucket = createFakeCloudflare({
      onCall: ({ method, path }) => {
        if (method === "GET" && path === `/r2/buckets/${PREVIEW_NAMES.bucketName}`) {
          return { name: "notable" };
        }
        return undefined;
      },
    });
    await assert.rejects(
      () => createSubject(wrongBucket).inspect(PR),
      (error) => error.code === "UNEXPECTED_RESOURCE",
    );
  });
});

describe("cleanup", () => {
  it("deletes only exact preview, paginated R2 objects, exact bucket and exact verified D1", async () => {
    const fake = fullEnvironment();
    await createSubject(fake).cleanup(PR);

    assert.equal(fake.previews.has("pr-62"), false);
    assert.equal(fake.previews.has("pr-620"), true);
    assert.equal(fake.buckets.has(PREVIEW_NAMES.bucketName), false);
    assert.equal(fake.buckets.get("notable").get("prod.txt"), "keep");
    assert.equal(fake.buckets.get("notable-preview-pr-620").get("other.txt"), "keep");
    assert.equal(fake.databases.has("exact-db"), false);
    assert.equal(fake.databases.get("prod-db")?.name, "notable");
    assert.equal(fake.databases.get("near-db")?.name, "notable-preview-pr-620");

    const calls = fake.calls.map(({ method, path }) => `${method} ${path}`);
    const previewDeleteAt = calls.indexOf(`DELETE ${PREVIEW_PATH}`);
    const objectListsAt = calls
      .map((call, index) =>
        call.startsWith(`GET /r2/buckets/${PREVIEW_NAMES.bucketName}/objects`) ? index : -1,
      )
      .filter((index) => index >= 0);
    const objectDeletesAt = calls
      .map((call, index) =>
        call === `DELETE /r2/buckets/${PREVIEW_NAMES.bucketName}/objects` ? index : -1,
      )
      .filter((index) => index >= 0);
    const bucketDeleteAt = calls.indexOf(`DELETE /r2/buckets/${PREVIEW_NAMES.bucketName}`);
    const dbDeleteAt = calls.indexOf("DELETE /d1/database/exact-db");

    assert.ok(previewDeleteAt >= 0);
    assert.ok(objectListsAt.length >= 4, "initial pages plus final verification");
    assert.equal(objectDeletesAt.length, 3);
    assert.ok(objectListsAt[0] > previewDeleteAt);
    assert.ok(objectDeletesAt[0] > objectListsAt[0]);
    assert.ok(bucketDeleteAt > objectDeletesAt.at(-1));
    assert.ok(dbDeleteAt > bucketDeleteAt);
    assert.ok(calls.indexOf(`GET /d1/database/exact-db`) < dbDeleteAt);
    assert.ok(calls.indexOf(`GET /d1/database?name=${PREVIEW_NAMES.databaseName}`) < dbDeleteAt);
    assert.ok(calls.lastIndexOf(`GET ${PREVIEW_PATH}`) > dbDeleteAt, "verifies absence last");

    const deletes = fake.destructiveCalls();
    for (const call of deletes) {
      assert.ok(!call.path.includes("notable-preview-pr-620"));
      assert.ok(!call.path.endsWith("/notable"));
      assert.ok(!call.path.endsWith("/prod-db"));
      assert.ok(!call.path.endsWith("/near-db"));
      if (call.method === "DELETE" && call.path.endsWith("/objects")) {
        assert.ok(Array.isArray(call.body));
        assert.ok(call.body.length <= 1000);
      }
    }
  });

  it("is idempotent when nothing exists", async () => {
    const fake = createFakeCloudflare();
    await createSubject(fake).cleanup(PR);
    assert.deepEqual(fake.destructiveCalls(), []);
  });

  it("fails closed on truncated object listing without a cursor before deleting objects", async () => {
    const fake = fullEnvironment({
      onCall: ({ method, path }) => {
        if (
          method === "GET" &&
          path.startsWith(`/r2/buckets/${PREVIEW_NAMES.bucketName}/objects`)
        ) {
          const list = Object.keys(fake.buckets.get(PREVIEW_NAMES.bucketName) ?? {}).slice(0, 2);
          return Object.assign(
            list.map((key) => ({ key })),
            { result_info: { is_truncated: true, cursor: null } },
          );
        }
        return undefined;
      },
    });
    await assert.rejects(
      () => createSubject(fake).cleanup(PR),
      (error) => error.code === "PAGINATION_FAILED",
    );
    assert.equal(
      fake.calls.filter((call) => call.method === "DELETE" && call.path.endsWith("/objects"))
        .length,
      0,
    );
    assert.equal(fake.buckets.has(PREVIEW_NAMES.bucketName), true);
    assert.equal(fake.databases.has("exact-db"), true);
  });

  it("fails closed on repeated cursors or injected path cursors", async () => {
    for (const cursor of ["same-cursor", "../d1/database"]) {
      const fake = fullEnvironment({
        seedBuckets: { [PREVIEW_NAMES.bucketName]: filledBucket(3) },
        onCall: ({ method, path }) => {
          if (
            method === "GET" &&
            path.startsWith(`/r2/buckets/${PREVIEW_NAMES.bucketName}/objects`)
          ) {
            const url = new URL(path, "https://cloudflare-account.invalid");
            if (url.searchParams.has("cursor")) {
              return Object.assign([{ key: "file/00000.bin" }], {
                result_info: { is_truncated: true, cursor },
              });
            }
            return Object.assign([{ key: "file/00000.bin" }], {
              result_info: { is_truncated: true, cursor },
            });
          }
          return undefined;
        },
      });
      await assert.rejects(
        () => createSubject(fake).cleanup(PR),
        (error) => error.code === "PAGINATION_FAILED",
      );
      for (const call of fake.calls) {
        assert.ok(!call.path.includes("../"), "cursor must not escape the R2 objects path");
      }
    }
  });

  it("retries partial bulk deletes and fails closed if objects remain", async () => {
    let partial = true;
    const fake = fullEnvironment({
      seedBuckets: { [PREVIEW_NAMES.bucketName]: filledBucket(2) },
      onCall: ({ method, path, body, buckets }) => {
        if (
          partial &&
          method === "DELETE" &&
          path === `/r2/buckets/${PREVIEW_NAMES.bucketName}/objects`
        ) {
          partial = false;
          const first = body[0];
          buckets.get(PREVIEW_NAMES.bucketName).delete(first);
          return null; // Cloudflare 200 with success:false / result:null
        }
        return undefined;
      },
    });
    await createSubject(fake).cleanup(PR);
    assert.equal(fake.buckets.has(PREVIEW_NAMES.bucketName), false);

    const stuck = fullEnvironment({
      seedBuckets: { [PREVIEW_NAMES.bucketName]: { "locked.bin": "x" } },
      onCall: ({ method, path }) => {
        if (method === "DELETE" && path === `/r2/buckets/${PREVIEW_NAMES.bucketName}/objects`) {
          return null;
        }
        return undefined;
      },
    });
    await assert.rejects(
      () => createSubject(stuck).cleanup(PR),
      (error) => error.code === "CLEANUP_INCOMPLETE",
    );
    assert.equal(stuck.buckets.has(PREVIEW_NAMES.bucketName), true);
    assert.equal(stuck.databases.has("exact-db"), true);
  });

  it("verifies D1 exact name and id before deleting", async () => {
    const fake = fullEnvironment({
      seedBuckets: { [PREVIEW_NAMES.bucketName]: {} },
      onCall: ({ method, path }) => {
        if (method === "GET" && path === "/d1/database/exact-db") {
          return { uuid: "exact-db", name: "notable" };
        }
        return undefined;
      },
    });
    await assert.rejects(
      () => createSubject(fake).cleanup(PR),
      (error) => error.code === "UNEXPECTED_RESOURCE",
    );
    assert.equal(
      fake.calls.some((call) => call.method === "DELETE" && call.path === "/d1/database/exact-db"),
      false,
    );
  });

  it("retries transient deletes with state rechecks and fails closed on uncertainty", async () => {
    const deletedBeforeResponse = fullEnvironment({
      seedBuckets: { [PREVIEW_NAMES.bucketName]: {} },
      onCall: ({ method, path, previews }) => {
        if (method === "DELETE" && path === PREVIEW_PATH) {
          previews.delete("pr-62");
          throw httpError(503, "timeout after commit");
        }
        return undefined;
      },
    });
    await createSubject(deletedBeforeResponse).cleanup(PR);
    assert.equal(
      deletedBeforeResponse.calls.filter(
        (call) => call.method === "DELETE" && call.path === PREVIEW_PATH,
      ).length,
      1,
    );

    let previewFailedOnce = false;
    const stillPresent = fullEnvironment({
      seedBuckets: { [PREVIEW_NAMES.bucketName]: {} },
      onCall: ({ method, path }) => {
        if (method === "DELETE" && path === PREVIEW_PATH && !previewFailedOnce) {
          previewFailedOnce = true;
          throw httpError(503, "try again");
        }
        return undefined;
      },
    });
    await createSubject(stillPresent).cleanup(PR);
    assert.equal(
      stillPresent.calls.filter((call) => call.method === "DELETE" && call.path === PREVIEW_PATH)
        .length,
      2,
    );

    const uncertain = fullEnvironment({
      seedBuckets: { [PREVIEW_NAMES.bucketName]: {} },
      onCall: ({ method, path }) => {
        if (method === "DELETE" && path === PREVIEW_PATH) throw httpError(503, "lost connection");
        if (method === "GET" && path === PREVIEW_PATH) throw httpError(403, "cannot verify");
        return undefined;
      },
    });
    await assert.rejects(
      () => createSubject(uncertain).cleanup(PR),
      (error) => error.status === 403,
    );
    assert.equal(
      uncertain.destructiveCalls().filter((call) => call.path !== PREVIEW_PATH).length,
      0,
      "must not delete other resources while preview deletion is uncertain",
    );
  });

  it("throws CLEANUP_INCOMPLETE when a resource survives verification", async () => {
    const fake = fullEnvironment({
      seedBuckets: { [PREVIEW_NAMES.bucketName]: {} },
      onCall: ({ method, path, previews }) => {
        if (method === "DELETE" && path === PREVIEW_PATH) {
          previews.delete("pr-62");
          previews.add("pr-62"); // simulated late re-creation
          throw httpError(503, "ambiguous");
        }
        return undefined;
      },
    });
    await assert.rejects(
      () => createSubject(fake).cleanup(PR),
      (error) => error.code === "CLEANUP_INCOMPLETE" || error.code === "API_ERROR",
    );
  });

  it("rejects invalid PR numbers without any deletion", async () => {
    const fake = fullEnvironment();
    for (const pr of [0, -2, "62", null]) {
      await assert.rejects(
        () => createSubject(fake).cleanup(pr),
        (error) => error.code === "INVALID_PR",
      );
    }
    assert.deepEqual(fake.destructiveCalls(), []);
  });
});

describe("resource Error contract", () => {
  it("rejects an absent or malformed api", () => {
    for (const api of [undefined, null, {}, "fetch"]) {
      assert.throws(
        () => createResources({ api }),
        (error) => error.code === "INVALID_API",
      );
    }
  });

  it("refuses unsafe or production paths from api responses", async () => {
    const fake = fullEnvironment({
      seedBuckets: { [PREVIEW_NAMES.bucketName]: filledBucket(2) },
      onCall: ({ method, path }) => {
        if (
          method === "GET" &&
          path.startsWith(`/r2/buckets/${PREVIEW_NAMES.bucketName}/objects`)
        ) {
          return Object.assign([{ key: "file/00000.bin" }], {
            result_info: { is_truncated: true, cursor: "/d1/database/notable" },
          });
        }
        return undefined;
      },
    });
    await assert.rejects(
      () => createSubject(fake).cleanup(PR),
      (error) => error.code === "PAGINATION_FAILED",
    );
    for (const call of fake.calls) {
      assert.ok(
        !call.path.startsWith("/d1/database/notable"),
        "cursor must never be used as a path",
      );
    }
  });

  it("accepts opaque base64 cursors with '/' as encoded query values", async () => {
    const calls = [];
    const remaining = ["a/1", "b/2"];
    let bucketExists = true;
    const cursor = "eyJrZXkiOiJhL2IifQ==";
    const api = async (method, path, body) => {
      calls.push({ method, path, body });
      const url = new URL(path, "https://cloudflare-account.invalid");
      if (method === "GET" && url.pathname === `/r2/buckets/${PREVIEW_NAMES.bucketName}/objects`) {
        if (url.searchParams.get("cursor") === null) {
          return Object.assign(
            remaining.slice(0, 1).map((key) => ({ key })),
            {
              result_info: { is_truncated: remaining.length > 1, cursor },
            },
          );
        }
        assert.equal(url.searchParams.get("cursor"), cursor);
        return Object.assign(
          remaining.slice(1).map((key) => ({ key })),
          {
            result_info: { is_truncated: false },
          },
        );
      }
      if (method === "DELETE" && path === `/r2/buckets/${PREVIEW_NAMES.bucketName}/objects`) {
        return body
          .filter((key) => remaining.includes(key))
          .map((key) => {
            remaining.splice(remaining.indexOf(key), 1);
            return { key };
          });
      }
      if (method === "GET" && path === `/r2/buckets/${PREVIEW_NAMES.bucketName}`) {
        if (!bucketExists) throw httpError(404);
        return { name: PREVIEW_NAMES.bucketName };
      }
      if (method === "DELETE" && path === `/r2/buckets/${PREVIEW_NAMES.bucketName}`) {
        bucketExists = false;
        return null;
      }
      if (method === "GET" && path.startsWith("/d1/database?name=")) return [];
      throw httpError(404);
    };
    await createResources({ api, maxAttempts: 1, baseDelayMs: 0 }).cleanup(PR);
    assert.ok(calls.some((call) => call.path.includes("cursor=eyJrZXkiOiJhL2IifQ%3D%3D")));
  });

  it("never calls production resource names during provision, inspect or cleanup", async () => {
    const fake = fullEnvironment();
    const subject = createSubject(fake);
    await subject.provision(PR);
    await subject.inspect(PR);
    await subject.cleanup(PR);
    for (const { method, path } of fake.calls) {
      assert.ok(path.startsWith("/"));
      assert.ok(!path.includes(".."));
      assert.ok(!path.includes("//"));
      assert.ok(
        path === "/d1/database" ||
          path.startsWith("/d1/database?name=") ||
          path.startsWith("/d1/database/") ||
          path === `/r2/buckets/${PREVIEW_NAMES.bucketName}` ||
          path.startsWith(`/r2/buckets/${PREVIEW_NAMES.bucketName}/objects`) ||
          path === PREVIEW_PATH,
        `unexpected path ${method} ${path}`,
      );
      assert.ok(!path.includes("name=notable&") && !path.endsWith("name=notable"));
      assert.ok(path !== "/d1/database/notable" && !path.startsWith("/d1/database/notable/"));
      assert.ok(path !== "/r2/buckets/notable" && !path.startsWith("/r2/buckets/notable/"));
    }
  });
});
