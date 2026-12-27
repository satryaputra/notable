#!/usr/bin/env node
// Cloudflare account REST provisioning, inspection and teardown for one exact
// per-PR preview environment (issue #62). Node built-ins only: no fetch, no
// credentials, no Wrangler, no environment fallback and no production path.
//
// Contract:
//   createResources({ api, maxAttempts?, baseDelayMs?, sleep? })
//     -> { provision(prNumber), inspect(prNumber), cleanup(prNumber) }
//   api(method, path, body?, headers?) calls a Cloudflare account-relative path
//   (e.g. "/d1/database?name=notable-preview-pr-62", including query string),
//   returns the unwrapped `result` (optionally with `result_info`), and throws
//   an error carrying `.status` on HTTP failures.
//
//   provision(prNumber) -> { databaseId, bucketName, host }
//   inspect(prNumber)   -> { databaseId: string|null, bucketName: string|null,
//                            preview: boolean }
//   cleanup(prNumber)   -> undefined; throws on any uncertainty or leftover
//
// All names come from previewResourceNames(); nothing is ever deleted by prefix.
// Transient errors are retried; mutating retries verify exact state first so an
// uncertain mutation can never cause blind duplicate or destructive calls.

import { previewResourceNames } from "./seed.mjs";

export const PREVIEW_WORKER_NAME = "notable-preview";

const _METHODS = new Set(["GET", "POST", "PUT", "DELETE"]);
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_BASE_DELAY_MS = 200;
const MAX_DELAY_MS = 2000;
const OBJECTS_PER_PAGE = 1000;
const MAX_OBJECT_PAGES = 10000;
const MAX_CLEANUP_PASSES = 3;
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const CURSOR_QUERY = /^per_page=1000(&cursor=[A-Za-z0-9_.~+%*-]+)?$/;
const JSON_HEADERS = Object.freeze({ "Content-Type": "application/json" });

export class CloudResourceError extends Error {
  constructor(code, message, { status, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "CloudResourceError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

function fail(code, message, options) {
  throw new CloudResourceError(code, message, options);
}

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asApiError(method, path, error) {
  if (error instanceof CloudResourceError) return error;
  const status = Number.isInteger(error?.status) ? error.status : undefined;
  return new CloudResourceError(
    "API_ERROR",
    `${method} ${path} failed${status === undefined ? "" : ` (HTTP ${status})`}`,
    { status, cause: error },
  );
}

function isRetryable(error) {
  const status = error?.status;
  return status === undefined || RETRYABLE_STATUS.has(status);
}

function defaultSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function previewPath(names) {
  return `/workers/workers/${PREVIEW_WORKER_NAME}/previews/pr-${names.prNumber}`;
}

function databaseListPath(names) {
  return `/d1/database?name=${encodeURIComponent(names.databaseName)}`;
}

function bucketPath(names) {
  return `/r2/buckets/${names.bucketName}`;
}

function objectsPath(names, cursor) {
  const base = `${bucketPath(names)}/objects?per_page=${OBJECTS_PER_PAGE}`;
  return cursor === undefined ? base : `${base}&cursor=${encodeURIComponent(cursor)}`;
}

/** Allowlist of exact account-relative paths; rejects production or prefix paths. */
function assertSafePath(path, names) {
  if (typeof path !== "string" || !path.startsWith("/")) {
    fail("UNSAFE_PATH", "account-relative path must start with '/'");
  }
  if (path.includes("..") || path.includes("//") || path.includes("\\")) {
    fail("UNSAFE_PATH", `refusing path with traversal or empty segment: ${path}`);
  }
  const fixed = new Set([
    "/d1/database",
    databaseListPath(names),
    bucketPath(names),
    `${bucketPath(names)}/objects`,
    previewPath(names),
  ]);
  if (fixed.has(path)) return;

  if (path.startsWith("/d1/database/")) {
    const id = path.slice("/d1/database/".length);
    if (SAFE_ID.test(id) && !id.startsWith("notable")) return;
  }
  const prefix = `${bucketPath(names)}/objects?`;
  if (path.startsWith(prefix)) {
    if (CURSOR_QUERY.test(path.slice(prefix.length))) return;
  }
  fail("UNSAFE_PATH", `refusing non-preview path: ${path}`);
}

/** Accept both unwrapped results and `{ result, result_info }` envelopes. */
function responseOf(value) {
  if (Array.isArray(value)) {
    return { data: value, info: isObject(value.result_info) ? value.result_info : {} };
  }
  if (isObject(value)) {
    if (
      Object.hasOwn(value, "result") &&
      !Object.hasOwn(value, "name") &&
      !Object.hasOwn(value, "uuid")
    ) {
      return { data: value.result, info: isObject(value.result_info) ? value.result_info : {} };
    }
    return { data: value, info: isObject(value.result_info) ? value.result_info : {} };
  }
  return { data: value, info: {} };
}

function arrayOf(data, key) {
  if (Array.isArray(data)) return data;
  if (isObject(data) && Array.isArray(data[key])) return data[key];
  return null;
}

function pageCursor(response) {
  const { data, info } = response;
  const cursor = info.cursor ?? (isObject(data) ? data.cursor : undefined);
  const truncated =
    info.is_truncated ??
    info.truncated ??
    (isObject(data) ? (data.is_truncated ?? data.truncated) : undefined);
  if (truncated === true && (typeof cursor !== "string" || cursor === "")) {
    fail("PAGINATION_FAILED", "truncated response without a continuation cursor");
  }
  if (cursor === undefined || cursor === null || cursor === "") return null;
  if (typeof cursor !== "string") fail("PAGINATION_FAILED", "malformed pagination cursor");
  // Cursors are opaque tokens encoded into the query string; path-like or
  // control-character cursors are unsafe and must never steer our next request.
  if (/[\\\s\p{C}]|\.\./u.test(cursor) || /^\/|\/(d1|r2|workers)\//.test(cursor)) {
    fail("PAGINATION_FAILED", "unsafe pagination cursor");
  }
  return truncated === false ? null : cursor;
}

async function request(method, path, body, headers, config, names) {
  assertSafePath(path, names);
  let lastError;
  for (let attempt = 1; attempt <= config.maxAttempts; attempt += 1) {
    try {
      return responseOf(await config.api(method, path, body, headers));
    } catch (error) {
      lastError = error;
      if (!isRetryable(error) || attempt === config.maxAttempts) break;
      await config.sleep(Math.min(config.baseDelayMs * 2 ** (attempt - 1), MAX_DELAY_MS));
    }
  }
  throw asApiError(method, path, lastError);
}

/**
 * Mutate only when the exact target is known; on uncertainty, run `recheck()`
 * (which must itself fail closed) before retrying. `recheck()` resolves true
 * when the desired state is already satisfied.
 */
async function mutate(method, path, body, headers, recheck, config, names) {
  assertSafePath(path, names);
  let lastError;
  for (let attempt = 1; attempt <= config.maxAttempts; attempt += 1) {
    try {
      return responseOf(await config.api(method, path, body, headers));
    } catch (error) {
      lastError = error;
      if (method === "DELETE" && error?.status === 404) return { data: null, info: {} };
      if (!isRetryable(error) && error?.status !== 409) {
        throw asApiError(method, path, error);
      }
      if (await recheck()) return { data: null, info: {} };
      if (attempt === config.maxAttempts) break;
      await config.sleep(Math.min(config.baseDelayMs * 2 ** (attempt - 1), MAX_DELAY_MS));
    }
  }
  throw asApiError(method, path, lastError);
}

async function findDatabase(names, config) {
  const response = await request(
    "GET",
    databaseListPath(names),
    undefined,
    undefined,
    config,
    names,
  );
  const rows = arrayOf(response.data, "result");
  if (rows === null) fail("MALFORMED_RESPONSE", "malformed D1 database list");
  for (const row of rows) {
    if (!isObject(row)) fail("MALFORMED_RESPONSE", "malformed D1 database row");
    if (row.name !== names.databaseName) continue;
    if (typeof row.uuid !== "string" || !SAFE_ID.test(row.uuid) || row.uuid.startsWith("notable")) {
      fail("UNEXPECTED_RESOURCE", `malformed identifier for ${names.databaseName}`);
    }
  }
  const exact = rows.filter((row) => row.name === names.databaseName);
  if (exact.length > 1) {
    fail("AMBIGUOUS_RESOURCE", `multiple D1 databases named ${names.databaseName}`);
  }
  return exact.length === 1 ? exact[0].uuid : null;
}

async function verifyDatabase(id, names, config) {
  if (!SAFE_ID.test(id) || id.startsWith("notable")) {
    fail("UNSAFE_PATH", `refusing to inspect D1 database ${id}`);
  }
  try {
    const response = await request(
      "GET",
      `/d1/database/${id}`,
      undefined,
      undefined,
      config,
      names,
    );
    if (
      !isObject(response.data) ||
      response.data.uuid !== id ||
      response.data.name !== names.databaseName
    ) {
      fail("UNEXPECTED_RESOURCE", `D1 database ${id} does not match ${names.databaseName}`);
    }
    return response.data;
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

async function findBucket(names, config) {
  try {
    const response = await request("GET", bucketPath(names), undefined, undefined, config, names);
    const name = isObject(response.data)
      ? (response.data.name ?? response.data.bucket?.name)
      : undefined;
    if (name !== names.bucketName) {
      fail("UNEXPECTED_RESOURCE", `R2 bucket response does not match ${names.bucketName}`);
    }
    return names.bucketName;
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

async function findPreview(names, config) {
  const id = `pr-${names.prNumber}`;
  try {
    const response = await request("GET", previewPath(names), undefined, undefined, config, names);
    if (response.data === null || response.data === undefined) return false;
    if (!isObject(response.data)) fail("MALFORMED_RESPONSE", "malformed preview response");
    const { name, slug } = response.data;
    if ((name !== undefined && name !== id) || (slug !== undefined && slug !== id)) {
      fail("UNEXPECTED_RESOURCE", `Worker preview response does not match ${id}`);
    }
    return true;
  } catch (error) {
    if (error.status === 404) return false;
    throw error;
  }
}

async function ensureDatabase(names, config) {
  const existing = await findDatabase(names, config);
  if (existing !== null) {
    await verifyDatabase(existing, names, config);
    return existing;
  }
  const { data } = await mutate(
    "POST",
    "/d1/database",
    { name: names.databaseName },
    JSON_HEADERS,
    async () => (await findDatabase(names, config)) !== null,
    config,
    names,
  );
  if (isObject(data)) {
    if (data.name !== undefined && data.name !== names.databaseName) {
      fail("UNEXPECTED_RESOURCE", "created D1 database name mismatch");
    }
    if (typeof data.uuid === "string") {
      if (!SAFE_ID.test(data.uuid) || data.uuid.startsWith("notable")) {
        fail("UNEXPECTED_RESOURCE", "created D1 database has an unsafe identifier");
      }
      return data.uuid;
    }
  }
  const raced = await findDatabase(names, config);
  if (raced !== null) return raced;
  fail("UNEXPECTED_RESOURCE", "D1 database creation returned no identifier");
}

async function ensureBucket(names, config) {
  const existing = await findBucket(names, config);
  if (existing !== null) return existing;
  const { data } = await mutate(
    "PUT",
    bucketPath(names),
    undefined,
    undefined,
    async () => (await findBucket(names, config)) !== null,
    config,
    names,
  );
  if (isObject(data) && data.name !== undefined && data.name !== names.bucketName) {
    fail("UNEXPECTED_RESOURCE", "created R2 bucket name mismatch");
  }
  return names.bucketName;
}

async function listAllObjectKeys(names, config) {
  const keys = [];
  const seenCursors = new Set();
  let cursor;
  let pages = 0;
  do {
    if (cursor !== undefined && seenCursors.has(cursor)) {
      fail("PAGINATION_FAILED", "repeated pagination cursor");
    }
    if (cursor !== undefined) seenCursors.add(cursor);
    const response = await request(
      "GET",
      objectsPath(names, cursor),
      undefined,
      undefined,
      config,
      names,
    );
    if (response.data === null && cursor === undefined) return [];
    const rows = arrayOf(response.data, "objects");
    if (rows === null) fail("MALFORMED_RESPONSE", "malformed R2 object list");
    for (const row of rows) {
      if (!isObject(row) || typeof row.key !== "string" || row.key === "") {
        fail("MALFORMED_RESPONSE", "malformed R2 object key");
      }
      keys.push(row.key);
    }
    cursor = pageCursor(response) ?? undefined;
    pages += 1;
    if (pages > MAX_OBJECT_PAGES) fail("PAGINATION_FAILED", "too many object pages");
  } while (cursor !== undefined);
  return keys;
}

async function deleteObjectChunk(names, chunk, config) {
  const path = `${bucketPath(names)}/objects`;
  const { data } = await mutate(
    "DELETE",
    path,
    chunk,
    JSON_HEADERS,
    async () => {
      const remaining = new Set(await listAllObjectKeys(names, config));
      return chunk.every((key) => !remaining.has(key));
    },
    config,
    names,
  );
  if (Array.isArray(data)) {
    const deleted = new Set(
      data.filter((row) => isObject(row) && typeof row.key === "string").map((row) => row.key),
    );
    return chunk.every((key) => deleted.has(key));
  }
  return true;
}

async function emptyBucket(names, config) {
  for (let pass = 0; pass < MAX_CLEANUP_PASSES; pass += 1) {
    const keys = await listAllObjectKeys(names, config);
    if (keys.length === 0) return;
    for (let index = 0; index < keys.length; index += OBJECTS_PER_PAGE) {
      await deleteObjectChunk(names, keys.slice(index, index + OBJECTS_PER_PAGE), config);
    }
  }
  fail("CLEANUP_INCOMPLETE", `objects remain in ${names.bucketName}`);
}

export function createResources({
  api,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  baseDelayMs = DEFAULT_BASE_DELAY_MS,
  sleep = defaultSleep,
} = {}) {
  if (typeof api !== "function") fail("INVALID_API", "createResources requires an api function");
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) {
    fail("INVALID_ARGS", "maxAttempts must be an integer between 1 and 10");
  }
  if (!Number.isFinite(baseDelayMs) || baseDelayMs < 0) {
    fail("INVALID_ARGS", "baseDelayMs must be a non-negative finite number");
  }
  if (typeof sleep !== "function") fail("INVALID_ARGS", "sleep must be a function");
  const config = Object.freeze({ api, maxAttempts, baseDelayMs, sleep });

  async function provision(prNumber) {
    const names = previewResourceNames(prNumber);
    const databaseId = await ensureDatabase(names, config);
    const bucketName = await ensureBucket(names, config);
    return Object.freeze({ databaseId, bucketName, host: names.host });
  }

  async function inspect(prNumber) {
    const names = previewResourceNames(prNumber);
    const [databaseId, bucketName, preview] = await Promise.all([
      findDatabase(names, config),
      findBucket(names, config),
      findPreview(names, config),
    ]);
    return Object.freeze({ databaseId, bucketName, preview });
  }

  async function cleanup(prNumber) {
    const names = previewResourceNames(prNumber);
    // 1. Dedicated Worker preview pr-N (never by prefix).
    if (await findPreview(names, config)) {
      await mutate(
        "DELETE",
        previewPath(names),
        undefined,
        undefined,
        async () => !(await findPreview(names, config)),
        config,
        names,
      );
    }

    // 2. Exact R2 bucket objects (paginated) and then the exact bucket.
    const bucket = await findBucket(names, config);
    if (bucket !== null) {
      await emptyBucket(names, config);
      await mutate(
        "DELETE",
        bucketPath(names),
        undefined,
        undefined,
        async () => (await findBucket(names, config)) === null,
        config,
        names,
      );
    }

    // 3. Exact D1 database: verify name + id before deletion.
    const databaseId = await findDatabase(names, config);
    if (databaseId !== null) {
      const verified = await verifyDatabase(databaseId, names, config);
      if (verified !== null) {
        await mutate(
          "DELETE",
          `/d1/database/${databaseId}`,
          undefined,
          undefined,
          async () => (await findDatabase(names, config)) === null,
          config,
          names,
        );
      }
    }

    // 4. Verify absence of all three exact resources; throw otherwise.
    const state = await inspect(prNumber);
    if (state.databaseId !== null || state.bucketName !== null || state.preview) {
      fail("CLEANUP_INCOMPLETE", `preview resources for pr-${names.prNumber} still exist`);
    }
  }

  return Object.freeze({ provision, cleanup, inspect });
}
