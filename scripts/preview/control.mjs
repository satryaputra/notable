import {
  allocate,
  byQueuedAt,
  confirmCleanup,
  MAX_PREVIEWS,
  occupiesCapacity,
  promoteQueued,
  redeploy,
  setStatus,
  TTL_MS,
  WARN_MS,
  warnDue,
} from "./policy.mjs";
import { previewResourceNames } from "./seed.mjs";

function message(row, now) {
  const { status, prNumber, sha, expiresAt } = row;
  const lines = [
    "<!-- notable-preview:v1 -->",
    `**Private preview · ${status}**`,
    `Merge commit \`${sha.slice(0, 7)}\``,
  ];
  if (status === "active" || status === "paused")
    lines.push(`https://${previewResourceNames(prNumber).host}`);
  if (status === "paused")
    lines.push("Automatic updates are paused. The last deployment remains accessible.");
  if (status === "queued") lines.push("Waiting for a free slot in FIFO order.");
  if (status === "failed") {
    lines.push(
      occupiesCapacity(row)
        ? "Deployment failed. Preview resources still occupy a slot. Check the workflow, then use Redeploy to retry or Destroy to clean up."
        : "Deployment failed. Check the trusted preview workflow before retrying.",
    );
  }
  if (occupiesCapacity(row) && status !== "pending-cleanup" && Number.isSafeInteger(expiresAt)) {
    lines.push(`Expires ${new Date(expiresAt).toISOString()}`);
    if (expiresAt - now <= WARN_MS)
      lines.push(
        status === "failed"
          ? "Expires within 48 hours. Extend is unavailable after a failed deployment."
          : "Expires within 48 hours. Use Extend to keep the preview.",
      );
  }
  return lines.join("\n\n");
}

// One serialized writer. Persist reservations and cleanup intents before remote effects.
export async function reconcile(io, command = {}) {
  const { now } = io;
  const { action = "sync", prNumber: target, confirm } = command;
  const manual = action !== "sync";
  if (manual) {
    previewResourceNames(target);
    if (!["extend", "pause", "resume", "redeploy", "reset", "destroy"].includes(action))
      throw Error("Unknown action");
    if (["reset", "destroy"].includes(action) && confirm !== `pr-${target}`)
      throw Error("Confirmation mismatch");
  }
  let rows = structuredClone(io.state);
  const find = (n) => rows.find((x) => x.prNumber === n);
  if (manual && find(target)?.status === "probe") throw Error("Unmanaged probe");
  const persist = async () => io.save(structuredClone(rows));
  const status = (row, value) => {
    const change = setStatus(rows, { ...row, status: value, now });
    if (change.reason !== "updated") throw Error("Invalid status transition");
    rows = change.environments;
  };
  const failures = new Set();
  const skip = new Set();
  const notify = async (n) => {
    const row = find(n),
      body = message(row, now);
    if (row.comment === body) return;
    await io.comment(n, body);
    row.comment = body;
    await persist();
  };
  async function destroy(row) {
    const n = row.prNumber;
    if (occupiesCapacity(row)) {
      if (row.status !== "pending-cleanup") status(row, "pending-cleanup");
      await persist();
      await io.cleanup(n);
    }
    const done = confirmCleanup(rows, { ...find(n), now, cleanupVerified: true });
    if (!done.released) throw Error("Cleanup unverified");
    rows = done.environments;
    await persist();
  }

  if (action === "reset" && !(await io.source(target)))
    throw Error("Reset requires a current build");
  if (
    ["reset", "destroy"].includes(action) &&
    (!find(target) || find(target).status === "destroyed")
  )
    throw Error("No managed preview");
  const disposition = new Map();
  for (const entry of [...rows]) {
    const n = entry.prNumber;
    if (entry.status === "destroyed" || entry.status === "probe") continue;
    const reason = await io.disposition(n);
    disposition.set(n, reason);
    const requested = n === target && ["destroy", "reset"].includes(action);
    if (
      requested ||
      entry.status === "pending-cleanup" ||
      reason === "closed" ||
      (occupiesCapacity(entry) && Number.isSafeInteger(entry.expiresAt) && entry.expiresAt <= now)
    ) {
      try {
        await destroy(entry);
      } catch {
        failures.add(n);
      }
      if (!(requested && action === "reset")) skip.add(n);
    } else if (reason !== "open") {
      if (entry.status === "queued") {
        await destroy(entry);
        find(n).reenter = true;
      } else if (entry.status === "active") {
        status(entry, "paused");
        find(n).autoPaused = true;
      }
      skip.add(n);
    } else if (entry.autoPaused && entry.status === "paused") {
      status(entry, "active");
      delete find(n).autoPaused;
    }
  }
  if (manual && action !== "reset" && action !== "destroy" && action !== "redeploy") {
    const row = find(target);
    if (
      !row ||
      row.status === "destroyed" ||
      row.status === "queued" ||
      row.status === "pending-cleanup"
    )
      throw Error("No manageable preview");
    if (action === "extend") {
      const result = redeploy(rows, { ...row, now, trigger: "extend" });
      if (!result.extended) throw Error("Cannot extend");
      rows = result.environments;
    } else {
      if (disposition.get(target) !== "open" || !["active", "paused"].includes(row.status))
        throw Error("Cannot change update mode");
      status(row, action === "pause" ? "paused" : "active");
      delete find(target).autoPaused;
    }
  }
  rows = warnDue(rows, now).environments;
  await persist();

  const queue = rows.filter((r) => r.status === "queued").sort(byQueuedAt);
  const deferred = new Set();
  const candidates = new Set([
    ...queue.map((r) => r.prNumber),
    ...rows.filter((r) => r.status === "provisioning").map((r) => r.prNumber),
    ...(manual
      ? ["reset", "resume", "redeploy"].includes(action)
        ? [target]
        : []
      : io.candidates),
  ]);
  for (const n of candidates) {
    if (skip.has(n) || failures.has(n)) continue;
    const row = find(n);
    if (row?.status === "probe" || row?.status === "paused" || row?.status === "pending-cleanup")
      continue;
    const force = n === target && ["reset", "redeploy"].includes(action);
    try {
      const source = await io.source(n);
      if (!source) {
        if (force) failures.add(n);
        // Never discard FIFO position on a transient GitHub failure or pending build.
        if (row?.status === "queued") deferred.add(n);
        continue;
      }
      const { merge_sha: sha, head_sha: head } = source.expected;
      if (row?.status === "destroyed" && row.head === head && !force && !row.reenter) continue;
      if (row?.sha === sha && ["active", "failed"].includes(row.status) && !force) continue;
      const input = { prNumber: n, sha, now, revision: io.revision ?? "pilot" };
      if (!row || ["queued", "destroyed"].includes(row.status)) {
        const result = allocate(
          rows.filter((x) => x.prNumber !== n || x.status !== "destroyed"),
          input,
        );
        if (!result.environment) throw Error("Cannot allocate");
        rows = result.environments;
        if (result.environment.status === "queued")
          rows = promoteQueued(rows, {
            ...input,
            deferred,
            eligible: (r) => r.prNumber === n,
          }).environments;
      } else {
        if (row.revision !== input.revision)
          throw Error("Migration revision changed; confirmed reset required");
        if (row.status === "failed") status(row, "provisioning");
        const result = redeploy(rows, { ...input, trigger: row.sha === sha ? "redeploy" : "push" });
        if (!result.extended) throw Error("Cannot redeploy");
        rows = result.environments;
        // Keep the previous deadline even if the runner dies during the retry.
        find(n).expiresAt = row.expiresAt;
        find(n).warnedAt = row.warnedAt;
      }
      find(n).head = head;
      await persist();
      if (find(n).status === "queued") continue;
      if (rows.filter(occupiesCapacity).length > MAX_PREVIEWS) throw Error("Capacity exceeded");
      try {
        await io.deploy(n, source);
        status(find(n), "active");
        find(n).expiresAt = now + TTL_MS;
        find(n).warnedAt = null;
      } catch {
        status(find(n), "failed");
        failures.add(n);
      }
      await persist();
    } catch {
      failures.add(n);
    }
  }
  for (const row of rows) {
    if (row.status === "probe") continue;
    try {
      await notify(row.prNumber);
    } catch {
      failures.add(row.prNumber);
    }
  }
  if (failures.size)
    throw Error(`Preview reconciliation failed for PRs ${[...failures].join(", ")}`);
}
