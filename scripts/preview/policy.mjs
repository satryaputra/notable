/**
 * Pure, side-effect-free policy for private hosted PR preview environments.
 *
 * Integration contract:
 * - `eligibility({ pr, files, ciPassed, trusted, enabled })` takes the GitHub
 *   REST PR object, an array of changed paths, the caller's CI conclusion,
 *   the caller's author-trust decision, and the automation kill switch. It
 *   returns `{ eligible, reason }`. Reason precedence: `skip-preview` label
 *   wins over everything; then `enabled`, real PR, same-repo/main trust, bot
 *   check, draft/open/closed, CI, and finally the docs/tests/workflow-only
 *   filter, which alone the `preview` label overrides.
 * - Lifecycle helpers take an array of plain JSON environment records and
 *   return `{ environments, ... }` without mutating the input or performing
 *   any I/O. Persist that array in the caller's store and perform the actual
 *   D1/R2 provisioning and teardown based on the returned `action`, `reason`,
 *   `due`, and status fields. All timestamps are epoch milliseconds supplied
 *   by the caller as `now`; there is no clock, network, filesystem or secret
 *   access here.
 *
 * Environment record shape:
 *   { prNumber, sha, revision, status, createdAt, queuedAt, lastRedeployAt,
 *     expiresAt, warnedAt, hasResources }
 *   status: "queued" | "provisioning" | "active" | "paused" | "failed" |
 *     "pending-cleanup" | "destroyed"
 *   revision: DB migration revision the environment was built with.
 *   hasResources: for "failed", whether D1/R2 resources still exist
 *     (defaults to true so a failed environment fails closed as occupying).
 *
 * Lifecycle flow (no evictions, ever):
 *   1. `allocate(state, { prNumber, sha, revision, now })` on eligibility.
 *      Creates only when below MAX_PREVIEWS and no PR is waiting; otherwise
 *      appends a "queued" record in FIFO order (repeated requests keep the
 *      original `queuedAt`, and a queued PR may refresh its sha/revision).
 *      `reprovision` follows the same queue rule after verified teardown.
 *   2. `warnDue(state, now)` and `expireDue(state, now)` on a scheduled tick.
 *      Warns once 48 hours before expiry; at 14 days flags "pending-cleanup"
 *      and returns `due` for teardown — never auto-destroys or frees a slot.
 *   3. After the caller verifies D1/R2 teardown, `confirmCleanup(state, {
 *      prNumber, sha, revision, now, cleanupVerified: true })` marks the
 *      record "destroyed" and releases the slot. `setStatus` to "destroyed"
 *      also requires `cleanupVerified: true` for resource-owning records;
 *      `setStatus` cannot queue a live record, clear `hasResources` without
 *      verified cleanup, or promote a non-occupying record above capacity or
 *      ahead of waiting PRs.
 *   4. `promoteQueued(state, { now, revision, eligible })` rechecks eligibility
 *      of the oldest queued PR (boolean or predicate; defaults to false) and
 *      promotes only when a slot is free and the revision matches.
 *   5. `setStatus` handles activate/pause/resume/fail; it never extends TTL.
 *      `redeploy` extends the 14-day TTL on a new-SHA "push" (never on a
 *      paused environment), a same-SHA manual "redeploy", a non-destructive
 *      "extend" (leaves status and lastRedeployAt unchanged, works when
 *      paused), or a destructive "reset" requiring `confirmed: true`.
 *      Missing or stale sha/revision fail closed on all updates. On a
 *      migration revision change, tear down the old environment via
 *      `confirmCleanup` and then `reprovision` or `allocate` at the current
 *      revision.
 */

export const OWNER_REPO = "satryaputra/notable";
export const BASE_BRANCH = "main";
export const SKIP_PREVIEW_LABEL = "skip-preview";
export const PREVIEW_LABEL = "preview";
export const MAX_PREVIEWS = 3;
export const TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const WARN_MS = 48 * 60 * 60 * 1000;
export const OCCUPYING_STATUSES = Object.freeze([
  "probe",
  "provisioning",
  "active",
  "paused",
  "pending-cleanup",
]);
const TERMINAL_STATUSES = new Set(["destroyed"]);

/**
 * A slot is occupied until its resources are verified cleaned up. Failed
 * environments count when they still own resources; callers must set
 * `hasResources: false` explicitly when teardown is verified.
 */
export function occupiesCapacity(env) {
  if (env?.status === "queued" || TERMINAL_STATUSES.has(env?.status)) return false;
  if (env?.status === "failed") return env.hasResources !== false;
  return OCCUPYING_STATUSES.includes(env.status);
}

function byCreatedAt(a, b) {
  return a.createdAt - b.createdAt || a.prNumber - b.prNumber;
}

export function byQueuedAt(a, b) {
  return a.queuedAt - b.queuedAt || a.prNumber - b.prNumber;
}

function sorted(environments) {
  return [...environments].sort(byCreatedAt);
}

function hasRevision(revision) {
  return typeof revision === "string" && revision.trim() !== "";
}

function hasSha(sha) {
  return typeof sha === "string" && sha.trim() !== "";
}

export function isStaleRevision(env, currentRevision) {
  return !hasRevision(currentRevision) || env?.revision !== currentRevision;
}

export function isStaleCommit(env, sha) {
  return !hasSha(sha) || env?.sha !== sha;
}

function findLive(environments, prNumber) {
  return environments.find(
    (env) => env.prNumber === prNumber && !TERMINAL_STATUSES.has(env.status),
  );
}

function freshEnvironment({ prNumber, sha, revision, now }) {
  return {
    prNumber,
    sha,
    revision,
    status: "provisioning",
    createdAt: now,
    lastRedeployAt: now,
    expiresAt: now + TTL_MS,
    warnedAt: null,
  };
}

function queuedEnvironment({ prNumber, sha, revision, now }) {
  return {
    prNumber,
    sha,
    revision,
    status: "queued",
    createdAt: now,
    queuedAt: now,
    lastRedeployAt: null,
    expiresAt: null,
    warnedAt: null,
    hasResources: false,
  };
}

function atCapacity(environments) {
  return environments.filter(occupiesCapacity).length >= MAX_PREVIEWS;
}

function hasQueued(environments) {
  return environments.some((env) => env.status === "queued");
}

/**
 * Request a slot for a PR. Creates immediately only when capacity is available
 * and no PR is waiting; otherwise joins the FIFO queue without ever evicting
 * another PR. Idempotent for an existing live or queued PR; a queued PR may
 * refresh its sha/revision without losing its queue position.
 */
export function allocate(environments = [], { prNumber, sha, revision, now } = {}) {
  const state = [...environments];
  if (!hasRevision(revision)) {
    return {
      environments: state,
      environment: null,
      action: "blocked",
      reason: "missing-revision",
    };
  }
  if (!hasSha(sha)) {
    return { environments: state, environment: null, action: "blocked", reason: "missing-sha" };
  }
  const existing = findLive(state, prNumber);
  if (existing) {
    if (existing.status === "queued") {
      const environment = { ...existing, sha, revision };
      return {
        environments: state.map((env) => (env === existing ? environment : env)),
        environment,
        action: "queued",
        reason: "already-queued",
      };
    }
    if (isStaleRevision(existing, revision)) {
      return {
        environments: state,
        environment: existing,
        action: "blocked",
        reason: "stale-revision",
      };
    }
    if (isStaleCommit(existing, sha)) {
      return {
        environments: state,
        environment: existing,
        action: "blocked",
        reason: "stale-commit",
      };
    }
    return {
      environments: state,
      environment: existing,
      action: "reuse",
      reason: "already-allocated",
    };
  }
  const environment =
    atCapacity(state) || hasQueued(state)
      ? queuedEnvironment({ prNumber, sha, revision, now })
      : freshEnvironment({ prNumber, sha, revision, now });
  return {
    environments: sorted([...state, environment]),
    environment,
    action: environment.status === "queued" ? "queued" : "create",
  };
}

/**
 * Replace a stale or failed environment at the current migration revision.
 * Requires verified teardown of the old environment first, and never jumps
 * ahead of an existing FIFO queue.
 */
export function reprovision(environments = [], { prNumber, sha, revision, now } = {}) {
  const state = [...environments];
  if (!hasRevision(revision)) {
    return {
      environments: state,
      environment: null,
      replaced: null,
      action: "blocked",
      reason: "missing-revision",
    };
  }
  if (!hasSha(sha)) {
    return {
      environments: state,
      environment: null,
      replaced: null,
      action: "blocked",
      reason: "missing-sha",
    };
  }
  const existing = findLive(state, prNumber);
  if (existing) {
    return {
      environments: state,
      environment: existing,
      replaced: existing,
      action: "blocked",
      reason: "cleanup-required",
    };
  }
  const allocated = allocate(state, { prNumber, sha, revision, now });
  return {
    ...allocated,
    replaced: null,
    action: allocated.action === "create" ? "reprovision" : allocated.action,
  };
}

const REDEPLOY_TRIGGERS = new Set(["push", "redeploy", "extend", "reset"]);
const LIVE_STATUSES = new Set(["provisioning", "active", "paused"]);

/**
 * Refresh the 14-day TTL on an active push (new SHA) or a manual `redeploy`,
 * `extend`, or `reset`. `extend` is non-destructive: it leaves status and
 * lastRedeployAt untouched, including for a paused environment. Only `reset`
 * requires `confirmed: true`. A push or redeploy on a paused environment never
 * resumes it and is rejected as paused.
 */
export function redeploy(
  environments = [],
  { prNumber, sha, revision, now, trigger, confirmed } = {},
) {
  const state = [...environments];
  const existing = findLive(state, prNumber);
  if (!existing) {
    return { environments: state, environment: null, extended: false, reason: "not-found" };
  }
  if (!hasRevision(revision)) {
    return {
      environments: state,
      environment: existing,
      extended: false,
      reason: "missing-revision",
    };
  }
  if (isStaleRevision(existing, revision)) {
    return {
      environments: state,
      environment: existing,
      extended: false,
      reason: "stale-revision",
    };
  }
  if (!hasSha(sha)) {
    return { environments: state, environment: existing, extended: false, reason: "missing-sha" };
  }
  if (!REDEPLOY_TRIGGERS.has(trigger)) {
    return {
      environments: state,
      environment: existing,
      extended: false,
      reason: "no-redeploy-trigger",
    };
  }
  if (!LIVE_STATUSES.has(existing.status)) {
    return {
      environments: state,
      environment: existing,
      extended: false,
      reason: "invalid-status",
    };
  }
  if ((trigger === "push" || trigger === "redeploy") && existing.status === "paused") {
    return { environments: state, environment: existing, extended: false, reason: "paused" };
  }
  if (trigger === "push" && sha === existing.sha) {
    return {
      environments: state,
      environment: existing,
      extended: false,
      reason: "no-redeploy-trigger",
    };
  }
  if (trigger !== "push" && isStaleCommit(existing, sha)) {
    return { environments: state, environment: existing, extended: false, reason: "stale-commit" };
  }
  if (trigger === "reset" && confirmed !== true) {
    return {
      environments: state,
      environment: existing,
      extended: false,
      reason: "confirmation-required",
    };
  }
  const environment = {
    ...existing,
    sha,
    revision,
    status:
      trigger === "extend" || (existing.status === "paused" && trigger !== "reset")
        ? existing.status
        : "provisioning",
    lastRedeployAt: trigger === "extend" ? existing.lastRedeployAt : now,
    expiresAt: now + TTL_MS,
    warnedAt: null,
  };
  return {
    environments: state.map((env) => (env === existing ? environment : env)),
    environment,
    extended: true,
    reason: trigger,
  };
}

const STATUSES = new Set([
  "queued",
  "provisioning",
  "active",
  "paused",
  "failed",
  "pending-cleanup",
  "destroyed",
]);

/**
 * Transition status without touching the TTL clock. Updates fail closed on a
 * missing or mismatched sha/revision. Queue admission is only via `allocate`;
 * destroying a resource-owning environment requires `cleanupVerified: true`,
 * `hasResources: false` cannot bypass that check, and no non-occupying record
 * can become occupying above capacity or ahead of the queue.
 */
export function setStatus(
  environments = [],
  { prNumber, status, sha, revision, now, hasResources, cleanupVerified } = {},
) {
  const state = [...environments];
  if (!STATUSES.has(status)) {
    return { environments: state, environment: null, reason: "invalid-status" };
  }
  const existing = findLive(state, prNumber);
  if (!existing) {
    return { environments: state, environment: null, reason: "not-found" };
  }
  if (!hasRevision(revision)) {
    return { environments: state, environment: existing, reason: "missing-revision" };
  }
  if (!hasSha(sha)) {
    return { environments: state, environment: existing, reason: "missing-sha" };
  }
  if (isStaleRevision(existing, revision)) {
    return { environments: state, environment: existing, reason: "stale-revision" };
  }
  if (isStaleCommit(existing, sha)) {
    return { environments: state, environment: existing, reason: "stale-commit" };
  }
  if (status === "queued") {
    return { environments: state, environment: existing, reason: "invalid-transition" };
  }
  if (hasResources === false && cleanupVerified !== true) {
    return { environments: state, environment: existing, reason: "cleanup-not-verified" };
  }
  if (hasResources === false && status !== "destroyed") {
    return { environments: state, environment: existing, reason: "invalid-transition" };
  }
  if (existing.status === "queued" && status !== "destroyed") {
    return { environments: state, environment: existing, reason: "not-admitted" };
  }
  if (existing.status === "pending-cleanup" && status !== "destroyed") {
    return { environments: state, environment: existing, reason: "cleanup-pending" };
  }
  if (status === "destroyed" && existing.status !== "queued" && cleanupVerified !== true) {
    return { environments: state, environment: existing, reason: "cleanup-not-verified" };
  }
  const nextHasResources =
    status === "destroyed"
      ? false
      : status === "failed"
        ? hasResources === undefined
          ? existing.hasResources !== false
          : hasResources !== false
        : true;
  const candidate = { ...existing, status, hasResources: nextHasResources };
  if (!occupiesCapacity(existing) && occupiesCapacity(candidate)) {
    if (atCapacity(state)) {
      return { environments: state, environment: existing, reason: "at-capacity" };
    }
    if (hasQueued(state)) {
      return { environments: state, environment: existing, reason: "queue-ahead" };
    }
  }
  const environment = {
    ...candidate,
    ...(status === "destroyed" ? { cleanupVerifiedAt: now } : {}),
  };
  return {
    environments: state.map((env) => (env === existing ? environment : env)),
    environment,
    reason: "updated",
  };
}

/**
 * Confirm that D1/R2 teardown was verified for a resource-owning environment.
 * This is the only operation that frees a capacity slot.
 */
export function confirmCleanup(environments = [], input = {}) {
  if (input.cleanupVerified !== true) {
    const existing = findLive([...environments], input.prNumber);
    return {
      environments: [...environments],
      environment: existing ?? null,
      released: false,
      reason: "cleanup-not-verified",
    };
  }
  const result = setStatus(environments, { ...input, status: "destroyed", cleanupVerified: true });
  return {
    ...result,
    released: result.reason === "updated",
  };
}

/**
 * Promote the oldest ready PR after a slot is released. The controller defers
 * unavailable builds for the current pass only, rechecking eligibility
 * first. `eligible` may be a boolean or a predicate on the candidate record;
 * without an explicit pass nothing is promoted.
 */
export function promoteQueued(
  environments = [],
  { now, revision, eligible = false, deferred = new Set() } = {},
) {
  const state = [...environments];
  if (!hasRevision(revision)) {
    return {
      environments: state,
      environment: null,
      action: "blocked",
      reason: "missing-revision",
    };
  }
  if (atCapacity(state)) {
    return { environments: state, environment: null, action: "blocked", reason: "at-capacity" };
  }
  const oldest = state
    .filter((env) => env.status === "queued" && !deferred.has(env.prNumber))
    .sort(byQueuedAt)[0];
  if (!oldest) {
    return { environments: state, environment: null, action: "idle", reason: "queue-empty" };
  }
  const isEligible = typeof eligible === "function" ? eligible(oldest) === true : eligible === true;
  if (!isEligible) {
    return { environments: state, environment: null, action: "blocked", reason: "ineligible" };
  }
  if (isStaleRevision(oldest, revision)) {
    return {
      environments: state,
      environment: oldest,
      action: "blocked",
      reason: "stale-revision",
    };
  }
  const environment = {
    ...oldest,
    status: "provisioning",
    createdAt: now,
    lastRedeployAt: now,
    expiresAt: now + TTL_MS,
    warnedAt: null,
    hasResources: true,
  };
  return {
    environments: state.map((env) => (env === oldest ? environment : env)),
    environment,
    action: "promote",
  };
}

function byExpiry(a, b) {
  return a.expiresAt - b.expiresAt || a.prNumber - b.prNumber;
}

function hasDeadline(env) {
  return LIVE_STATUSES.has(env.status) || (env.status === "failed" && occupiesCapacity(env));
}

/** Issue the 48-hour expiry warning once per retained environment. */
export function warnDue(environments = [], now) {
  const due = [];
  const next = environments.map((env) => {
    if (
      !hasDeadline(env) ||
      env.warnedAt != null ||
      env.expiresAt <= now ||
      env.expiresAt - now > WARN_MS
    ) {
      return env;
    }
    due.push({
      prNumber: env.prNumber,
      sha: env.sha,
      expiresAt: env.expiresAt,
      warnedAt: now,
    });
    return { ...env, warnedAt: now };
  });
  return { environments: next, due: due.sort(byExpiry) };
}

/** Flag environments whose 14-day TTL elapsed for cleanup; never auto-destroy. */
export function expireDue(environments = [], now) {
  const due = [];
  const next = environments.map((env) => {
    if (!hasDeadline(env) || env.expiresAt > now) return env;
    due.push({ prNumber: env.prNumber, sha: env.sha, expiresAt: env.expiresAt });
    return { ...env, status: "pending-cleanup" };
  });
  return { environments: next, due: due.sort(byExpiry) };
}

function labelsOf(pr) {
  const labels = Array.isArray(pr?.labels) ? pr.labels : [];
  return labels.map((label) =>
    (typeof label === "string" ? label : (label?.name ?? "")).trim().toLowerCase(),
  );
}

function hasLabel(pr, name) {
  return labelsOf(pr).includes(name);
}

function isBot(pr) {
  const user = pr?.user ?? {};
  const login = typeof user.login === "string" ? user.login.toLowerCase() : "";
  return (
    user.type === "Bot" ||
    login.endsWith("[bot]") ||
    login.startsWith("dependabot") ||
    /^dependabot\//i.test(pr?.head?.ref ?? "")
  );
}

/**
 * Decide whether a PR gets a private preview environment.
 *
 * @param {{pr: object, files: string[], ciPassed: boolean,
 *   trusted: boolean, enabled: boolean}} input
 * @returns {{eligible: boolean, reason: string}}
 */
export function eligibility({
  pr,
  files = [],
  ciPassed = false,
  trusted = false,
  enabled = false,
} = {}) {
  if (hasLabel(pr, SKIP_PREVIEW_LABEL)) return { eligible: false, reason: "skip-preview" };
  if (enabled !== true) return { eligible: false, reason: "disabled" };
  if (!pr || typeof pr.number !== "number") return { eligible: false, reason: "invalid-pr" };
  if (pr?.base?.repo?.full_name !== OWNER_REPO || pr?.head?.repo?.full_name !== OWNER_REPO) {
    return { eligible: false, reason: "untrusted-repo" };
  }
  if (pr.base?.ref !== BASE_BRANCH) {
    return { eligible: false, reason: "wrong-base-branch" };
  }
  if (trusted !== true) return { eligible: false, reason: "untrusted-author" };
  if (isBot(pr)) return { eligible: false, reason: "bot-author" };
  if (pr.draft === true) return { eligible: false, reason: "draft-pr" };
  if (pr.state !== "open" || pr.merged === true || pr.closed_at != null) {
    return { eligible: false, reason: "closed-pr" };
  }
  if (ciPassed !== true) return { eligible: false, reason: "ci-not-passed" };
  if (!hasLabel(pr, PREVIEW_LABEL) && isNonCodeOnly(files)) {
    return { eligible: false, reason: "docs-tests-workflow-only" };
  }
  return { eligible: true, reason: "eligible" };
}

export function isNonCodePath(path) {
  const normalized = String(path ?? "")
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/|\/)+/, "")
    .toLowerCase();
  return (
    normalized === "" ||
    normalized.startsWith(".github/") ||
    normalized.startsWith("docs/") ||
    normalized === "docs" ||
    /^readme(\..*)?$/.test(normalized) ||
    /^license(\..*)?$/.test(normalized) ||
    normalized.endsWith(".md") ||
    normalized.endsWith(".mdx") ||
    /(^|\/)(tests?|__tests__)\//.test(normalized) ||
    /(^|\/)[^/]+\.(test|spec)\.[^/]+$/.test(normalized) ||
    /^vitest\.(config|setup)\./.test(normalized) ||
    /^playwright\.config\./.test(normalized)
  );
}

function isNonCodeOnly(files) {
  return !Array.isArray(files) || files.every(isNonCodePath);
}
