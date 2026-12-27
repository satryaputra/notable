import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  recoverHostedAccount,
  requestHostedAccountDeletion,
  runHostedAccountDeletionCleanup,
} from "./hosted-account";
import { r2StaticSiteAssetKey } from "./services/static-site";
import type { Env } from "./types";

// Lifecycle service contract proposed for #25:
// deletion/recovery take an explicit epoch-millisecond clock; cleanup is
// retryable and removes the account's D1, R2 and Clerk data after its deadline.

const DAY = 24 * 60 * 60 * 1000;
const REQUESTED_AT = Date.UTC(2026, 0, 1);

let sqlite: DatabaseSync;
let env: Env;
let objects: Map<string, number>;
let clerkUsers: Set<string>;
let failNextR2Delete: boolean;
let failNextClerkDelete: boolean;
let failNextFinalBatch: boolean;
let failClerkFor: Set<string>;
let onCandidatesLoaded: ((query: string) => Promise<void>) | null;
let onBeforeRecoveryDelete: (() => Promise<void>) | null;
let onBeforeFinalBatch: (() => Promise<void>) | null;

function d1(): D1Database {
  const prepare = (query: string) => {
    let values: SQLInputValue[] = [];
    const statement = {
      query,
      bind(...args: SQLInputValue[]) {
        values = args;
        return statement;
      },
      async first<T>() {
        return (sqlite.prepare(query).get(...values) as T | undefined) ?? null;
      },
      async all<T>() {
        const results = sqlite.prepare(query).all(...values) as T[];
        if (
          onCandidatesLoaded &&
          query.includes("FROM hosted_account_deletions") &&
          query.includes("ORDER BY")
        ) {
          const hook = onCandidatesLoaded;
          onCandidatesLoaded = null;
          await hook(query);
        }
        return { results };
      },
      async raw() {
        return sqlite
          .prepare(query)
          .all(...values)
          .map((row) => Object.values(row));
      },
      async run() {
        if (
          onBeforeRecoveryDelete &&
          query.includes("DELETE FROM hosted_account_deletions") &&
          query.includes("cleanup_started_at IS NULL")
        ) {
          const hook = onBeforeRecoveryDelete;
          onBeforeRecoveryDelete = null;
          await hook();
        }
        const result = sqlite.prepare(query).run(...values);
        return { meta: { changes: Number(result.changes) } };
      },
    };
    return statement;
  };
  return {
    prepare,
    async batch(statements: Array<{ query?: string; run: () => Promise<unknown> }>) {
      const isFinalBatch = statements.some((s) => s.query?.includes("DELETE FROM users"));
      if (isFinalBatch && onBeforeFinalBatch) {
        const hook = onBeforeFinalBatch;
        onBeforeFinalBatch = null;
        await hook();
      }
      const failIndex =
        isFinalBatch && failNextFinalBatch
          ? statements.findIndex((s) => s.query?.includes("DELETE FROM users"))
          : -1;
      if (failIndex >= 0) failNextFinalBatch = false;
      sqlite.exec("BEGIN");
      try {
        const results = [];
        for (let index = 0; index < statements.length; index++) {
          if (index === failIndex) throw new Error("Injected local D1 final batch failure");
          results.push(await statements[index].run());
        }
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1Database;
}

function seedAccount(id: string, clerkId: string): void {
  sqlite
    .prepare(
      "INSERT INTO users (id, email, password_hash, first_name, last_name, created_at, updated_at) VALUES (?, ?, 'x', 'Test', 'User', 1, 1)",
    )
    .run(id, `${id}@example.test`);
  sqlite
    .prepare(
      "INSERT INTO hosted_identities (user_id, clerk_user_id, github_id, github_login, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)",
    )
    .run(id, clerkId, `github-${id}`, id);
  sqlite
    .prepare(
      "INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES (?, ?, NULL, 1)",
    )
    .run(id, id);
  sqlite
    .prepare(
      "INSERT INTO files (id, owner, name, kind, size_bytes, created_at, updated_at) VALUES (?, ?, 'Lifecycle note', 'notes', 12, 1, 1)",
    )
    .run(`file-${id}`, id);
  sqlite
    .prepare(
      "INSERT INTO folders (id, owner, parent_id, name, created_at, updated_at) VALUES (?, ?, NULL, 'Lifecycle folder', 1, 1)",
    )
    .run(`folder-${id}`, id);
  sqlite
    .prepare(
      "INSERT INTO folders (id, owner, parent_id, name, created_at, updated_at) VALUES (?, ?, ?, 'Nested folder', 1, 1)",
    )
    .run(`folder-${id}-child`, id, `folder-${id}`);
  sqlite
    .prepare("UPDATE files SET folder_id = ? WHERE id = ?")
    .run(`folder-${id}-child`, `file-${id}`);
  sqlite
    .prepare(
      "INSERT INTO files (id, owner, folder_id, name, kind, size_bytes, created_at, updated_at) VALUES (?, ?, ?, 'Lifecycle site', 'static-site', 24, 1, 1)",
    )
    .run(`file-${id}-site`, id, `folder-${id}`);
  sqlite
    .prepare(
      "INSERT INTO shares (token, owner, target_type, target_id, permission, allow_download, created_at) VALUES (?, ?, 'file', ?, 'read', 1, 1)",
    )
    .run(`share-${id}`, id, `file-${id}`);
  sqlite
    .prepare(
      "INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, source, created_at, updated_at) VALUES (?, ?, 'file', ?, ?, 'direct', 1, 1)",
    )
    .run(`publication-${id}`, id, `file-${id}`, `${id}-note`);
}

function rows<T>(query: string): T[] {
  return sqlite.prepare(query).all() as T[];
}

beforeEach(() => {
  sqlite = new DatabaseSync(":memory:");
  const migrations = path.join(process.cwd(), "drizzle");
  for (const file of readdirSync(migrations)
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    sqlite.exec(readFileSync(path.join(migrations, file), "utf8"));
  }
  seedAccount("alice", "clerk-alice");
  seedAccount("bob", "clerk-bob");

  objects = new Map([
    ["scenes/file-alice.json", 12],
    ["thumbs/file-alice.svg", 4],
    ["note-attachments/file-alice/image.png", 8],
    ["write-recover/file-alice/write-1/blob", 1],
    ["write-recover/thumbs/file-alice/write-1/svg", 4],
    ["committed/file-alice/v1.json", 12],
    ["committed/file-alice/claim-2.json", 12],
    ["scenes/file-alice-site.json", 24],
    ["thumbs/file-alice-site.svg", 2],
    [r2StaticSiteAssetKey("file-alice-site", "index.html"), 24],
    ["write-recover/file-alice-site/write-2/manifest.json", 1],
    ["scenes/file-bob.json", 13],
    ["thumbs/file-bob.svg", 5],
    ["note-attachments/file-bob/image.png", 9],
    ["write-recover/file-bob/write-1/blob", 1],
    ["write-recover/thumbs/file-bob/write-1/svg", 5],
    ["committed/file-bob/v1.json", 13],
    ["scenes/file-bob-site.json", 25],
    ["thumbs/file-bob-site.svg", 3],
    [r2StaticSiteAssetKey("file-bob-site", "index.html"), 25],
    ["write-recover/file-bob-site/write-2/manifest.json", 1],
  ]);
  clerkUsers = new Set(["clerk-alice", "clerk-bob"]);
  failNextR2Delete = false;
  failNextClerkDelete = false;
  failNextFinalBatch = false;
  failClerkFor = new Set();
  onCandidatesLoaded = null;
  onBeforeRecoveryDelete = null;
  onBeforeFinalBatch = null;

  const r2 = {
    async head(key: string) {
      const size = objects.get(key);
      return size === undefined ? null : { key, size };
    },
    async list({ prefix }: { prefix: string }) {
      return {
        objects: [...objects]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, size]) => ({ key, size })),
        truncated: false,
      };
    },
    async delete(keys: string | string[]) {
      if (failNextR2Delete) {
        failNextR2Delete = false;
        throw new Error("Injected local R2 delete failure");
      }
      for (const key of typeof keys === "string" ? [keys] : keys) objects.delete(key);
    },
  };
  env = {
    DB: d1(),
    R2: r2,
    DEPLOYMENT_MODE: "hosted",
    HOSTED_DOMAIN: "http://localhost:5113",
    OWNER_GITHUB_ID: "9001",
    CLERK_SECRET_KEY: "sk_test_local_fixture",
  } as unknown as Env;

  vi.stubGlobal(
    "fetch",
    async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const clerkId = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      if (method !== "DELETE") return new Response(null, { status: 405 });
      if (failNextClerkDelete) {
        failNextClerkDelete = false;
        return new Response(null, { status: 503 });
      }
      if (failClerkFor.has(clerkId)) return new Response(null, { status: 503 });
      if (!clerkUsers.delete(clerkId)) return new Response(null, { status: 404 });
      return new Response(null, { status: 200 });
    },
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  sqlite.close();
});

describe("hosted account deletion recovery window", () => {
  it("allows recovery at the exact 30-day deadline but not after it", async () => {
    await requestHostedAccountDeletion(env, "alice", REQUESTED_AT);
    await recoverHostedAccount(env, "alice", REQUESTED_AT + 30 * DAY);

    await requestHostedAccountDeletion(env, "alice", REQUESTED_AT + 31 * DAY);
    await expect(recoverHostedAccount(env, "alice", REQUESTED_AT + 61 * DAY + 1)).rejects.toThrow();
  });

  it("does not start cleanup at the deadline, then permanently removes only the expired account", async () => {
    await requestHostedAccountDeletion(env, "alice", REQUESTED_AT);

    await runHostedAccountDeletionCleanup(env, REQUESTED_AT + 30 * DAY);
    expect(clerkUsers.has("clerk-alice")).toBe(true);

    await runHostedAccountDeletionCleanup(env, REQUESTED_AT + 30 * DAY + 1);
    await runHostedAccountDeletionCleanup(env, REQUESTED_AT + 30 * DAY + 1);

    expect(rows<{ id: string }>("SELECT id FROM users ORDER BY id")).toEqual([{ id: "bob" }]);
    expect(rows<{ id: string }>("SELECT id FROM files ORDER BY id")).toEqual([
      { id: "file-bob" },
      { id: "file-bob-site" },
    ]);
    expect(rows<{ id: string }>("SELECT id FROM folders ORDER BY id")).toEqual([
      { id: "folder-bob" },
      { id: "folder-bob-child" },
    ]);
    expect(rows<{ token: string }>("SELECT token FROM shares ORDER BY token")).toEqual([
      { token: "share-bob" },
    ]);
    expect(rows<{ id: string }>("SELECT id FROM hosted_publications ORDER BY id")).toEqual([
      { id: "publication-bob" },
    ]);
    expect(rows<{ user_id: string }>("SELECT user_id FROM hosted_identities")).toEqual([
      { user_id: "bob" },
    ]);
    expect(
      rows<{ name: string }>(
        "SELECT name FROM hosted_usernames WHERE name = 'alice' UNION SELECT name FROM hosted_reserved_names WHERE name = 'alice'",
      ),
    ).toEqual([{ name: "alice" }]);
    expect(clerkUsers.has("clerk-alice")).toBe(false);
    expect(clerkUsers.has("clerk-bob")).toBe(true);
    expect([...objects.keys()].sort()).toEqual(
      [
        "scenes/file-bob.json",
        "scenes/file-bob-site.json",
        "static-sites/file-bob-site/index.html",
        "note-attachments/file-bob/image.png",
        "thumbs/file-bob.svg",
        "thumbs/file-bob-site.svg",
        "write-recover/file-bob/write-1/blob",
        "write-recover/file-bob-site/write-2/manifest.json",
        "write-recover/thumbs/file-bob/write-1/svg",
        "committed/file-bob/v1.json",
      ].sort(),
    );
  });

  it("retries a failed object purge without reviving access or deleting another account", async () => {
    await requestHostedAccountDeletion(env, "alice", REQUESTED_AT);
    failNextR2Delete = true;

    await expect(runHostedAccountDeletionCleanup(env, REQUESTED_AT + 30 * DAY + 1)).rejects.toThrow(
      "Injected local R2 delete failure",
    );
    await expect(recoverHostedAccount(env, "alice", REQUESTED_AT + 30 * DAY + 1)).rejects.toThrow(
      "cleanup_started",
    );
    await runHostedAccountDeletionCleanup(env, REQUESTED_AT + 30 * DAY + 1);
    await runHostedAccountDeletionCleanup(env, REQUESTED_AT + 30 * DAY + 1);

    expect(rows<{ id: string }>("SELECT id FROM users ORDER BY id")).toEqual([{ id: "bob" }]);
    expect(rows<{ id: string }>("SELECT id FROM files ORDER BY id")).toEqual([
      { id: "file-bob" },
      { id: "file-bob-site" },
    ]);
    expect(
      rows<{ name: string }>(
        "SELECT name FROM hosted_usernames WHERE name = 'alice' UNION SELECT name FROM hosted_reserved_names WHERE name = 'alice'",
      ),
    ).toEqual([{ name: "alice" }]);
    expect(clerkUsers.has("clerk-alice")).toBe(false);
    expect(clerkUsers.has("clerk-bob")).toBe(true);
    expect([...objects.keys()].sort()).toEqual(
      [
        "scenes/file-bob.json",
        "scenes/file-bob-site.json",
        "static-sites/file-bob-site/index.html",
        "note-attachments/file-bob/image.png",
        "thumbs/file-bob.svg",
        "thumbs/file-bob-site.svg",
        "write-recover/file-bob/write-1/blob",
        "write-recover/file-bob-site/write-2/manifest.json",
        "write-recover/thumbs/file-bob/write-1/svg",
        "committed/file-bob/v1.json",
      ].sort(),
    );
  });

  it("retries Clerk cleanup after object cleanup without releasing the username or deleting another account", async () => {
    await requestHostedAccountDeletion(env, "alice", REQUESTED_AT);
    failNextClerkDelete = true;

    await expect(runHostedAccountDeletionCleanup(env, REQUESTED_AT + 30 * DAY + 1)).rejects.toThrow(
      "Clerk identity cleanup failed with status 503",
    );
    expect(clerkUsers.has("clerk-alice")).toBe(true);
    expect(rows<{ id: string }>("SELECT id FROM users ORDER BY id")).toEqual([
      { id: "alice" },
      { id: "bob" },
    ]);
    expect(
      rows<{ name: string }>(
        "SELECT name FROM hosted_usernames WHERE name = 'alice' AND user_id = 'alice'",
      ),
    ).toEqual([{ name: "alice" }]);
    expect([...objects.keys()].some((key) => key.includes("file-alice"))).toBe(false);

    await runHostedAccountDeletionCleanup(env, REQUESTED_AT + 30 * DAY + 1);
    await runHostedAccountDeletionCleanup(env, REQUESTED_AT + 30 * DAY + 1);

    expect(rows<{ id: string }>("SELECT id FROM users ORDER BY id")).toEqual([{ id: "bob" }]);
    expect(rows<{ id: string }>("SELECT id FROM folders ORDER BY id")).toEqual([
      { id: "folder-bob" },
      { id: "folder-bob-child" },
    ]);
    expect(rows<{ token: string }>("SELECT token FROM shares ORDER BY token")).toEqual([
      { token: "share-bob" },
    ]);
    expect(rows<{ id: string }>("SELECT id FROM hosted_publications ORDER BY id")).toEqual([
      { id: "publication-bob" },
    ]);
    expect(clerkUsers.has("clerk-alice")).toBe(false);
    expect(clerkUsers.has("clerk-bob")).toBe(true);
    expect(
      rows<{ name: string }>(
        "SELECT name FROM hosted_usernames WHERE name = 'alice' AND user_id IS NULL AND retired_at IS NOT NULL",
      ),
    ).toEqual([{ name: "alice" }]);
  });

  it("continues object cleanup in bounded scheduled batches and remains idempotent", async () => {
    for (let index = 0; index < 17; index++) {
      const id = `file-alice-extra-${String(index).padStart(2, "0")}`;
      sqlite
        .prepare(
          "INSERT INTO files (id, owner, name, kind, size_bytes, created_at, updated_at) VALUES (?, 'alice', 'Extra', 'notes', 1, 1, 1)",
        )
        .run(id);
      objects.set(`scenes/${id}.json`, 1);
    }
    await requestHostedAccountDeletion(env, "alice", REQUESTED_AT);

    await runHostedAccountDeletionCleanup(env, REQUESTED_AT + 30 * DAY + 1);
    // 19 alice files: one bounded batch of 16 leaves these 3 (including the site).
    expect([...objects.keys()].filter((key) => key.startsWith("scenes/file-alice")).sort()).toEqual(
      [
        "scenes/file-alice-extra-15.json",
        "scenes/file-alice-extra-16.json",
        "scenes/file-alice-site.json",
      ],
    );
    expect(clerkUsers.has("clerk-alice")).toBe(true);
    expect(
      rows<{ objects_cursor: string | null }>(
        "SELECT objects_cursor FROM hosted_account_deletions WHERE user_id = 'alice'",
      ),
    ).toEqual([{ objects_cursor: "file-alice-extra-14" }]);

    await runHostedAccountDeletionCleanup(env, REQUESTED_AT + 30 * DAY + 1);
    await runHostedAccountDeletionCleanup(env, REQUESTED_AT + 30 * DAY + 1);

    expect(clerkUsers.has("clerk-alice")).toBe(false);
    expect(rows<{ id: string }>("SELECT id FROM users ORDER BY id")).toEqual([{ id: "bob" }]);
    expect([...objects.keys()].filter((key) => key.includes("file-alice"))).toHaveLength(0);
  });

  it("ignores a stale candidate after recovery and a new deletion request, then cleans the new request", async () => {
    await requestHostedAccountDeletion(env, "alice", REQUESTED_AT);
    onCandidatesLoaded = async () => {
      await recoverHostedAccount(env, "alice", REQUESTED_AT + 30 * DAY);
      await requestHostedAccountDeletion(env, "alice", REQUESTED_AT + 30 * DAY);
    };

    await runHostedAccountDeletionCleanup(env, REQUESTED_AT + 30 * DAY + 1);

    expect(rows<{ id: string }>("SELECT id FROM users ORDER BY id")).toEqual([
      { id: "alice" },
      { id: "bob" },
    ]);
    expect(clerkUsers.has("clerk-alice")).toBe(true);
    expect([...objects.keys()].some((key) => key.includes("file-alice"))).toBe(true);
    expect(
      rows<{
        requested_at: number;
        recovery_deadline: number;
        cleanup_started_at: number | null;
      }>(
        "SELECT requested_at, recovery_deadline, cleanup_started_at FROM hosted_account_deletions WHERE user_id = 'alice'",
      ),
    ).toEqual([
      {
        requested_at: REQUESTED_AT + 30 * DAY,
        recovery_deadline: REQUESTED_AT + 60 * DAY,
        cleanup_started_at: null,
      },
    ]);

    await runHostedAccountDeletionCleanup(env, REQUESTED_AT + 60 * DAY);
    expect(rows<{ id: string }>("SELECT id FROM users ORDER BY id")).toEqual([
      { id: "alice" },
      { id: "bob" },
    ]);

    await runHostedAccountDeletionCleanup(env, REQUESTED_AT + 60 * DAY + 1);
    await runHostedAccountDeletionCleanup(env, REQUESTED_AT + 60 * DAY + 1);
    expect(rows<{ id: string }>("SELECT id FROM users ORDER BY id")).toEqual([{ id: "bob" }]);
    expect(clerkUsers.has("clerk-alice")).toBe(false);
    expect(clerkUsers.has("clerk-bob")).toBe(true);
    expect([...objects.keys()].some((key) => key.includes("file-alice"))).toBe(false);
    expect(
      rows<{ name: string }>(
        "SELECT name FROM hosted_usernames WHERE name = 'alice' AND user_id IS NULL AND retired_at IS NOT NULL",
      ),
    ).toEqual([{ name: "alice" }]);
  });

  it("does not starve an independent account when another account's R2 cleanup fails", async () => {
    await requestHostedAccountDeletion(env, "alice", REQUESTED_AT - 1000);
    await requestHostedAccountDeletion(env, "bob", REQUESTED_AT);
    failNextR2Delete = true;

    await expect(runHostedAccountDeletionCleanup(env, REQUESTED_AT + 30 * DAY + 1)).rejects.toThrow(
      "Injected local R2 delete failure",
    );

    // Alice had an earlier deadline and failed, but bob's cleanup still ran.
    expect(rows<{ id: string }>("SELECT id FROM users ORDER BY id")).toEqual([{ id: "alice" }]);
    expect(clerkUsers.has("clerk-bob")).toBe(false);
    expect([...objects.keys()].some((key) => key.includes("file-bob"))).toBe(false);
    expect([...objects.keys()].some((key) => key.includes("file-alice"))).toBe(true);
    await expect(recoverHostedAccount(env, "alice", REQUESTED_AT + 30 * DAY + 1)).rejects.toThrow(
      "cleanup_started",
    );

    await runHostedAccountDeletionCleanup(env, REQUESTED_AT + 30 * DAY + 1);
    await runHostedAccountDeletionCleanup(env, REQUESTED_AT + 30 * DAY + 1);
    expect(rows<{ id: string }>("SELECT id FROM users")).toEqual([]);
    expect(clerkUsers.size).toBe(0);
    expect([...objects.keys()]).toEqual([]);
  });

  it("does not starve an independent account when another account's Clerk cleanup fails", async () => {
    await requestHostedAccountDeletion(env, "alice", REQUESTED_AT - 1000);
    await requestHostedAccountDeletion(env, "bob", REQUESTED_AT);
    failNextClerkDelete = true;

    await expect(runHostedAccountDeletionCleanup(env, REQUESTED_AT + 30 * DAY + 1)).rejects.toThrow(
      "Clerk identity cleanup failed with status 503",
    );

    // Alice failed Clerk, but bob's full cleanup still ran in the same invocation.
    expect(rows<{ id: string }>("SELECT id FROM users ORDER BY id")).toEqual([{ id: "alice" }]);
    expect(clerkUsers.has("clerk-alice")).toBe(true);
    expect(clerkUsers.has("clerk-bob")).toBe(false);
    expect([...objects.keys()].some((key) => key.includes("file-alice"))).toBe(false);
    expect([...objects.keys()].some((key) => key.includes("file-bob"))).toBe(false);

    await runHostedAccountDeletionCleanup(env, REQUESTED_AT + 30 * DAY + 1);
    await runHostedAccountDeletionCleanup(env, REQUESTED_AT + 30 * DAY + 1);
    expect(rows<{ id: string }>("SELECT id FROM users")).toEqual([]);
    expect(clerkUsers.size).toBe(0);
  });

  it("preserves the claimed deletion marker through a failed final D1 batch and retries", async () => {
    await requestHostedAccountDeletion(env, "alice", REQUESTED_AT);
    failNextFinalBatch = true;

    await expect(runHostedAccountDeletionCleanup(env, REQUESTED_AT + 30 * DAY + 1)).rejects.toThrow(
      "Injected local D1 final batch failure",
    );

    // The transactional batch rolled back: no user rows were partially purged
    // and the claimed marker still blocks access and recovery.
    expect(rows<{ id: string }>("SELECT id FROM users ORDER BY id")).toEqual([
      { id: "alice" },
      { id: "bob" },
    ]);
    expect(
      rows<{ name: string }>(
        "SELECT name FROM hosted_usernames WHERE name = 'alice' AND user_id = 'alice' AND retired_at IS NULL",
      ),
    ).toEqual([{ name: "alice" }]);
    expect(rows<{ id: string }>("SELECT id FROM files WHERE owner = 'alice' ORDER BY id")).toEqual([
      { id: "file-alice" },
      { id: "file-alice-site" },
    ]);
    expect(
      rows<{ cleanup_started_at: number | null; phase: string }>(
        "SELECT cleanup_started_at, phase FROM hosted_account_deletions WHERE user_id = 'alice'",
      ),
    ).toEqual([{ cleanup_started_at: REQUESTED_AT + 30 * DAY + 1, phase: "clerk_deleted" }]);
    expect(clerkUsers.has("clerk-alice")).toBe(false);
    expect([...objects.keys()].some((key) => key.includes("file-alice"))).toBe(false);
    await expect(recoverHostedAccount(env, "alice", REQUESTED_AT + 30 * DAY + 1)).rejects.toThrow(
      "cleanup_started",
    );

    expect(await runHostedAccountDeletionCleanup(env, REQUESTED_AT + 30 * DAY + 1)).toBe(1);
    expect(rows<{ id: string }>("SELECT id FROM users ORDER BY id")).toEqual([{ id: "bob" }]);
    expect(
      rows<{ name: string }>(
        "SELECT name FROM hosted_usernames WHERE name = 'alice' AND user_id IS NULL AND retired_at IS NOT NULL",
      ),
    ).toEqual([{ name: "alice" }]);
    expect(rows("SELECT * FROM hosted_account_deletions")).toEqual([]);
  });

  it("does not purge a replaced deletion request in the final D1 batch", async () => {
    await requestHostedAccountDeletion(env, "alice", REQUESTED_AT);
    onBeforeFinalBatch = async () => {
      sqlite
        .prepare(
          `UPDATE hosted_account_deletions
              SET request_id = ?, requested_at = ?, recovery_deadline = ?,
                  cleanup_started_at = NULL, attempts = 0,
                  objects_cursor = NULL, phase = 'pending'
            WHERE user_id = 'alice'`,
        )
        .run("replacement-request", REQUESTED_AT + 30 * DAY, REQUESTED_AT + 60 * DAY);
    };

    expect(await runHostedAccountDeletionCleanup(env, REQUESTED_AT + 30 * DAY + 1)).toBe(0);
    expect(rows<{ id: string }>("SELECT id FROM users ORDER BY id")).toEqual([
      { id: "alice" },
      { id: "bob" },
    ]);
    expect(rows<{ id: string }>("SELECT id FROM files WHERE owner = 'alice' ORDER BY id")).toEqual([
      { id: "file-alice" },
      { id: "file-alice-site" },
    ]);
    expect(
      rows<{
        requested_at: number;
        recovery_deadline: number;
        cleanup_started_at: number | null;
        phase: string;
      }>(
        "SELECT requested_at, recovery_deadline, cleanup_started_at, phase FROM hosted_account_deletions WHERE user_id = 'alice'",
      ),
    ).toEqual([
      {
        requested_at: REQUESTED_AT + 30 * DAY,
        recovery_deadline: REQUESTED_AT + 60 * DAY,
        cleanup_started_at: null,
        phase: "pending",
      },
    ]);
  });

  it("stops after one completed account per scheduled invocation", async () => {
    seedAccount("carol", "clerk-carol");
    clerkUsers.add("clerk-carol");
    objects.set("scenes/file-carol.json", 14);
    objects.set("thumbs/file-carol.svg", 3);
    const base = REQUESTED_AT - 3000;
    await requestHostedAccountDeletion(env, "bob", base);
    await requestHostedAccountDeletion(env, "alice", base + 1000);
    await requestHostedAccountDeletion(env, "carol", base + 2000);

    expect(await runHostedAccountDeletionCleanup(env, REQUESTED_AT + 30 * DAY + 1)).toBe(1);
    expect(rows<{ id: string }>("SELECT id FROM users ORDER BY id")).toEqual([
      { id: "alice" },
      { id: "carol" },
    ]);
    expect(clerkUsers.has("clerk-bob")).toBe(false);
    expect(clerkUsers.has("clerk-alice")).toBe(true);
    expect(clerkUsers.has("clerk-carol")).toBe(true);
    expect([...objects.keys()].some((key) => key.includes("file-bob"))).toBe(false);
    expect([...objects.keys()].some((key) => key.includes("file-alice"))).toBe(true);
    expect([...objects.keys()].some((key) => key.includes("file-carol"))).toBe(true);
  });

  it("does not let a delayed recovery delete a newer re-request with identical timestamps", async () => {
    await requestHostedAccountDeletion(env, "alice", REQUESTED_AT);
    const original = rows<{ request_id: string }>(
      "SELECT request_id FROM hosted_account_deletions WHERE user_id = 'alice'",
    )[0];

    // Recovery and re-request happen at the original request timestamp, so the
    // newer row has the same requested_at and recovery_deadline as the stale read.
    onBeforeRecoveryDelete = async () => {
      await recoverHostedAccount(env, "alice", REQUESTED_AT);
      await requestHostedAccountDeletion(env, "alice", REQUESTED_AT);
    };

    await expect(recoverHostedAccount(env, "alice", REQUESTED_AT)).rejects.toThrow(
      "deletion_not_pending",
    );

    const current = rows<{
      request_id: string;
      requested_at: number;
      recovery_deadline: number;
      cleanup_started_at: number | null;
      attempts: number;
    }>(
      `SELECT request_id, requested_at, recovery_deadline, cleanup_started_at, attempts
         FROM hosted_account_deletions WHERE user_id = 'alice'`,
    );
    expect(current).toHaveLength(1);
    expect(current[0].request_id).not.toBe(original.request_id);
    expect(current[0].requested_at).toBe(REQUESTED_AT);
    expect(current[0].recovery_deadline).toBe(REQUESTED_AT + 30 * DAY);
    expect(current[0].cleanup_started_at).toBeNull();
    expect(current[0].attempts).toBe(0);

    // The replacement request is still recoverable within its own window.
    await expect(
      recoverHostedAccount(env, "alice", REQUESTED_AT + 30 * DAY),
    ).resolves.toBeUndefined();
    expect(rows("SELECT * FROM hosted_account_deletions WHERE user_id = 'alice'")).toEqual([]);

    await requestHostedAccountDeletion(env, "alice", REQUESTED_AT + 30 * DAY);
    await runHostedAccountDeletionCleanup(env, REQUESTED_AT + 60 * DAY + 1);
    await runHostedAccountDeletionCleanup(env, REQUESTED_AT + 60 * DAY + 1);
    expect(rows<{ id: string }>("SELECT id FROM users ORDER BY id")).toEqual([{ id: "bob" }]);
    expect(clerkUsers.has("clerk-alice")).toBe(false);
  });

  it("does not let a delayed recovery at the deadline delete a newer request", async () => {
    const deadline = REQUESTED_AT + 30 * DAY;
    await requestHostedAccountDeletion(env, "alice", REQUESTED_AT);
    onBeforeRecoveryDelete = async () => {
      await recoverHostedAccount(env, "alice", deadline);
      await requestHostedAccountDeletion(env, "alice", deadline);
    };

    await expect(recoverHostedAccount(env, "alice", deadline)).rejects.toThrow(
      "deletion_not_pending",
    );
    expect(
      rows<{ requested_at: number; recovery_deadline: number }>(
        "SELECT requested_at, recovery_deadline FROM hosted_account_deletions WHERE user_id = 'alice'",
      ),
    ).toEqual([{ requested_at: deadline, recovery_deadline: deadline + 30 * DAY }]);
    expect(clerkUsers.has("clerk-alice")).toBe(true);
  });

  it("gives the fifth account progress when the four oldest repeatedly fail cleanup", async () => {
    for (const id of ["carol", "dave", "erin"]) {
      seedAccount(id, `clerk-${id}`);
      clerkUsers.add(`clerk-${id}`);
      objects.set(`scenes/file-${id}.json`, 10);
    }
    failClerkFor = new Set(["clerk-alice", "clerk-bob", "clerk-carol", "clerk-dave"]);
    const base = REQUESTED_AT - 4000;
    await requestHostedAccountDeletion(env, "alice", base);
    await requestHostedAccountDeletion(env, "bob", base + 1000);
    await requestHostedAccountDeletion(env, "carol", base + 2000);
    await requestHostedAccountDeletion(env, "dave", base + 3000);
    await requestHostedAccountDeletion(env, "erin", base + 4000);

    let selectionQuery = "";
    onCandidatesLoaded = async (query) => {
      selectionQuery = query;
    };
    const cleanupAt = REQUESTED_AT + 30 * DAY + 1;

    await expect(runHostedAccountDeletionCleanup(env, cleanupAt)).rejects.toThrow(
      "Clerk identity cleanup failed with status 503",
    );
    expect(selectionQuery).toMatch(/\bLIMIT\s+\?/i);
    expect(
      rows<{ user_id: string; attempts: number; phase: string }>(
        `SELECT user_id, attempts, phase FROM hosted_account_deletions ORDER BY user_id`,
      ),
    ).toEqual([
      { user_id: "alice", attempts: 1, phase: "objects_deleted" },
      { user_id: "bob", attempts: 1, phase: "objects_deleted" },
      { user_id: "carol", attempts: 1, phase: "objects_deleted" },
      { user_id: "dave", attempts: 1, phase: "objects_deleted" },
      { user_id: "erin", attempts: 0, phase: "pending" },
    ]);
    // Four bounded attempts per invocation, so erin was not touched in run 1.
    expect([...objects.keys()].some((key) => key.includes("file-erin"))).toBe(true);

    // The least-attempted unclaimed account is selected first on the next run.
    expect(await runHostedAccountDeletionCleanup(env, cleanupAt)).toBe(1);
    expect(rows<{ id: string }>("SELECT id FROM users ORDER BY id")).toEqual([
      { id: "alice" },
      { id: "bob" },
      { id: "carol" },
      { id: "dave" },
    ]);
    expect(clerkUsers.has("clerk-erin")).toBe(false);
    expect([...objects.keys()].some((key) => key.includes("file-erin"))).toBe(false);
    expect(
      rows<{ name: string }>(
        `SELECT name FROM hosted_usernames
          WHERE name = 'erin' AND user_id IS NULL AND retired_at IS NOT NULL`,
      ),
    ).toEqual([{ name: "erin" }]);

    await expect(runHostedAccountDeletionCleanup(env, cleanupAt)).rejects.toThrow(
      "Clerk identity cleanup failed with status 503",
    );
    expect(
      rows<{ user_id: string; attempts: number }>(
        `SELECT user_id, attempts FROM hosted_account_deletions ORDER BY user_id`,
      ),
    ).toEqual([
      { user_id: "alice", attempts: 2 },
      { user_id: "bob", attempts: 2 },
      { user_id: "carol", attempts: 2 },
      { user_id: "dave", attempts: 2 },
    ]);
    expect(rows<{ id: string }>("SELECT id FROM users ORDER BY id")).toEqual([
      { id: "alice" },
      { id: "bob" },
      { id: "carol" },
      { id: "dave" },
    ]);
  });
});

describe("preview deployment account deletion guards", () => {
  let clerkDeleteCalls: number;

  beforeEach(() => {
    clerkDeleteCalls = 0;
    const originalFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        clerkDeleteCalls += 1;
        return originalFetch(input, init);
      },
    );
  });

  function asPreview(): Env {
    return {
      ...env,
      HOSTED_DOMAIN: "https://pr-42.notable-preview.satryaputra.com",
      CLERK_PUBLISHABLE_KEY: "pk_test_Y2xlcmsucHJldmlldy5jbGVyay5hY2NvdW50cy5kZXYk",
      CLERK_SECRET_KEY: "sk_test_dummy",
      CLERK_ISSUER: "https://preview.clerk.accounts.dev",
    };
  }

  it("refuses to queue an account deletion from a preview", async () => {
    await expect(requestHostedAccountDeletion(asPreview(), "alice", REQUESTED_AT)).rejects.toThrow(
      "hosted_mode_required",
    );
    expect(rows("SELECT * FROM hosted_account_deletions")).toEqual([]);
    expect(clerkDeleteCalls).toBe(0);
  });

  it("refuses to recover a deletion from a preview", async () => {
    await requestHostedAccountDeletion(env, "alice", REQUESTED_AT);
    await expect(recoverHostedAccount(asPreview(), "alice", REQUESTED_AT + DAY)).rejects.toThrow(
      "hosted_mode_required",
    );
    expect(rows<{ user_id: string }>("SELECT user_id FROM hosted_account_deletions")).toEqual([
      { user_id: "alice" },
    ]);
    expect(clerkDeleteCalls).toBe(0);
  });

  it("does not run deletion cleanup or delete shared Clerk users from a preview", async () => {
    await requestHostedAccountDeletion(env, "alice", REQUESTED_AT);
    const deadline = REQUESTED_AT + 30 * DAY + 1;

    expect(await runHostedAccountDeletionCleanup(asPreview(), deadline)).toBe(0);
    expect(rows<{ id: string }>("SELECT id FROM users ORDER BY id")).toEqual([
      { id: "alice" },
      { id: "bob" },
    ]);
    expect(
      rows<{ cleanup_started_at: number | null; phase: string }>(
        "SELECT cleanup_started_at, phase FROM hosted_account_deletions WHERE user_id = 'alice'",
      ),
    ).toEqual([{ cleanup_started_at: null, phase: "pending" }]);
    expect(clerkUsers.has("clerk-alice")).toBe(true);
    expect(clerkUsers.has("clerk-bob")).toBe(true);
    expect([...objects.keys()].some((key) => key.includes("file-alice"))).toBe(true);
    expect(clerkDeleteCalls).toBe(0);
  });
});
