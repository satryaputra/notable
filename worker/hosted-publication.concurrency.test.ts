import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getPlatformProxy } from "wrangler";
import * as sharesRepo from "./db/repos/shares";
import {
  findPublication,
  publicationPublic,
  switchPublicToShare,
  updatePublication,
} from "./services/publication";
import { inheritNewTarget } from "./services/publication-inherit";
import { type Env, isShareActive, type ShareRow } from "./types";

// Local D1 rehearsal for hosted publication concurrency (T10, T12).
// Two callers that both observed the same live publication must keep a
// durable Share token and the live download setting. Disposable
// persistence, synthetic IDs and an empty env file. Never reads
// .dev.vars or contacts Clerk, GitHub or a remote database.

const ROOT = process.cwd();
const WRANGLER_BIN = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const WRANGLER_CONFIG = path.join(ROOT, "wrangler.hosted.toml");
const OWNER = "user-alice-pub";
const USERNAME = "alice-notes";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

let tempRoot = "";
let persistDir = "";
let emptyEnvFile = "";
let proxy: Awaited<ReturnType<typeof getPlatformProxy>> | null = null;
let env: Env;

function wranglerEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CI: "1",
    WRANGLER_SEND_METRICS: "false",
    NO_UPDATE_NOTIFIER: "1",
  };
}

async function openProxy(): Promise<void> {
  proxy = await getPlatformProxy({
    configPath: WRANGLER_CONFIG,
    persist: { path: path.join(persistDir, "v3") },
    remoteBindings: false,
    envFiles: [emptyEnvFile],
  });
  env = {
    ...(proxy.env as Env),
    DEPLOYMENT_MODE: "hosted",
    HOSTED_DOMAIN: "http://localhost:5113",
    REGISTRATION_ENABLED: "false",
    OWNER_GITHUB_ID: "9201",
  };
}

function db(): D1Database {
  const binding = (proxy?.env as Env | undefined)?.DB;
  if (!binding) throw new Error("D1 proxy is not open");
  return binding;
}

async function sql(command: string): Promise<void> {
  await db().prepare(command).run();
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const PUBLICATION_LOOKUP =
  /FROM hosted_publications\s+WHERE owner = \? AND target_type = \? AND target_id = \?/i;
const SLUG_LOOKUP = /SELECT slug FROM hosted_publications\s+WHERE owner = \?/i;

interface ReadHooks {
  afterPublicationRead?: () => Promise<void>;
  afterSlugRead?: () => Promise<void>;
}

function wrapStatement(
  real: D1PreparedStatement,
  query: string,
  hooks: ReadHooks,
  realOf: WeakMap<D1PreparedStatement, D1PreparedStatement>,
): D1PreparedStatement {
  const wrapped = new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === "bind") {
        return (...values: unknown[]) =>
          wrapStatement(target.bind(...values), query, hooks, realOf);
      }
      if (prop === "first" || prop === "all") {
        return async (...args: unknown[]) => {
          const read = target[prop] as (...readArgs: unknown[]) => Promise<unknown>;
          const result = await read.apply(target, args);
          if (prop === "first" && PUBLICATION_LOOKUP.test(query)) {
            await hooks.afterPublicationRead?.();
          }
          if (SLUG_LOOKUP.test(query)) await hooks.afterSlugRead?.();
          return result;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  realOf.set(wrapped, real);
  return wrapped;
}

function wrapDb(binding: D1Database, hooks: ReadHooks): D1Database {
  const realOf = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  return new Proxy(binding, {
    get(target, prop, receiver) {
      if (prop === "prepare") {
        return (query: string) => wrapStatement(target.prepare(query), query, hooks, realOf);
      }
      if (prop === "batch") {
        return (statements: D1PreparedStatement[]) =>
          target.batch(statements.map((statement) => realOf.get(statement) ?? statement));
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function runGated<A, B>(
  first: (gated: Env) => Promise<A>,
  second: (gated: Env) => Promise<B>,
  firstGoesFirst: boolean,
  hook: "afterPublicationRead" | "afterSlugRead",
): Promise<[A, B]> {
  const bothRead = deferred();
  const firstWriterDone = deferred();
  const caller = new AsyncLocalStorage<string>();
  const paused = new Set<string>();
  const firstId = firstGoesFirst ? "first" : "second";
  let reads = 0;
  const gated: Env = {
    ...env,
    DB: wrapDb(env.DB, {
      [hook]: async () => {
        const id = caller.getStore();
        if (!id || paused.has(id)) return;
        paused.add(id);
        reads += 1;
        if (reads === 1) await bothRead.promise;
        else bothRead.resolve();
        if (id !== firstId) await firstWriterDone.promise;
      },
    }),
  };

  const launch = async <T>(id: string, fn: (gatedEnv: Env) => Promise<T>): Promise<T> =>
    caller.run(id, async () => {
      try {
        return await fn(gated);
      } finally {
        if (id === firstId) firstWriterDone.resolve();
      }
    });

  return Promise.all([launch("first", first), launch("second", second)]);
}

function runAfterBothPublicationReads<A, B>(
  first: (gated: Env) => Promise<A>,
  second: (gated: Env) => Promise<B>,
  firstGoesFirst: boolean,
): Promise<[A, B]> {
  return runGated(first, second, firstGoesFirst, "afterPublicationRead");
}

function runAfterBothSlugReads<A, B>(
  first: (gated: Env) => Promise<A>,
  second: (gated: Env) => Promise<B>,
  firstGoesFirst: boolean,
): Promise<[A, B]> {
  return runGated(first, second, firstGoesFirst, "afterSlugRead");
}

async function seedOwner(): Promise<void> {
  const ts = Date.now();
  await sql(
    `INSERT INTO users (id, email, password_hash, first_name, last_name, is_admin, disabled, created_at, updated_at, last_login_at) VALUES ('${OWNER}', 'alice@hosted-pub.test', 'hosted-unusable', 'Alice', 'Notes', 0, 0, ${ts}, ${ts}, NULL)`,
  );
  await sql(
    `INSERT INTO hosted_usernames (name, user_id, retired_at, created_at) VALUES ('${USERNAME}', '${OWNER}', NULL, ${ts})`,
  );
}

async function seedPublishedNote(
  fileId: string,
  slug: string,
  allowDownload: boolean,
): Promise<void> {
  const ts = Date.now();
  await sql(
    `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES ('${fileId}', '${OWNER}', NULL, '${slug}', 'notes', 1, 12, NULL, 0, 0, ${ts}, ${ts}, NULL, NULL, NULL)`,
  );
  await sql(
    `INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, allow_download, source, public_pin, public_position, created_at, updated_at) VALUES ('pub-${fileId}', '${OWNER}', 'file', '${fileId}', '${slug}', ${allowDownload ? 1 : 0}, 'direct', NULL, NULL, ${ts}, ${ts})`,
  );
}

async function seedInheritedChildren(): Promise<[string, string]> {
  const ts = Date.now();
  await sql(
    `INSERT INTO folders (id, owner, parent_id, name, created_at, updated_at, deleted_at, trashed_via, starred_at, icon, color, description, status, pinned_at) VALUES ('folder-concurrent', '${OWNER}', NULL, 'Guides', ${ts}, ${ts}, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`,
  );
  await sql(
    `INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, allow_download, source, public_pin, public_position, created_at, updated_at) VALUES ('pub-folder-concurrent', '${OWNER}', 'folder', 'folder-concurrent', 'guides', 0, 'direct', NULL, NULL, ${ts}, ${ts})`,
  );
  const ids = ["note-concurrent-a", "note-concurrent-b"];
  for (const id of ids) {
    await sql(
      `INSERT INTO files (id, owner, folder_id, name, kind, version, size_bytes, mime, has_thumb, thumb_updated_at, created_at, updated_at, deleted_at, trashed_via, starred_at) VALUES ('${id}', '${OWNER}', 'folder-concurrent', 'Monday', 'notes', 1, 12, NULL, 0, 0, ${ts}, ${ts}, NULL, NULL, NULL)`,
    );
  }
  return [ids[0], ids[1]];
}

async function livePublication(fileId: string) {
  const row = await findPublication(env, OWNER, "file", fileId);
  if (!row) return null;
  return publicationPublic(env, OWNER, row);
}

async function expectDurableToken(row: ShareRow): Promise<void> {
  expect(isShareActive(row, Date.now())).toBe(true);
  const live = await sharesRepo.findActive(env, row.token);
  expect(live?.token).toBe(row.token);
}

beforeAll(async () => {
  tempRoot = mkdtempSync(path.join(tmpdir(), "notable-hosted-publication-concurrency-"));
  persistDir = path.join(tempRoot, "state");
  emptyEnvFile = path.join(tempRoot, "empty.env");
  mkdirSync(persistDir, { recursive: true });
  writeFileSync(emptyEnvFile, "");
  execFileSync(
    process.execPath,
    [
      WRANGLER_BIN,
      "d1",
      "migrations",
      "apply",
      "DB",
      "--config",
      WRANGLER_CONFIG,
      "--local",
      "--persist-to",
      persistDir,
    ],
    {
      cwd: ROOT,
      env: wranglerEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  await openProxy();
}, 120_000);

beforeEach(async () => {
  await sql("DELETE FROM shares");
  await sql("DELETE FROM hosted_retired_slugs");
  await sql("DELETE FROM hosted_publications");
  await sql("DELETE FROM files");
  await sql("DELETE FROM folders");
  await sql("DELETE FROM hosted_usernames");
  await sql("DELETE FROM users");
  await seedOwner();
});

afterAll(async () => {
  await proxy?.dispose();
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

describe("hosted publication concurrency", () => {
  it.each([true, false])(
    "keeps a durable Share token when two Public to Share switches overlap (first writer %s)",
    async (firstGoesFirst) => {
      const fileId = firstGoesFirst ? "note-switch-a" : "note-switch-b";
      await seedPublishedNote(fileId, "overlap-share-note", true);

      const [one, two] = await runAfterBothPublicationReads(
        (gated) => switchPublicToShare(gated, OWNER, fileId, { allowDownload: true }),
        (gated) => switchPublicToShare(gated, OWNER, fileId, { allowDownload: true }),
        firstGoesFirst,
      );

      expect(one.token).toBe(two.token);
      await expectDurableToken(one);
      await expectDurableToken(two);
      const active = await sharesRepo.findActiveDirect(env, OWNER, "file", fileId);
      expect(active?.token).toBe(one.token);
      expect(await findPublication(env, OWNER, "file", fileId)).toBeNull();
    },
  );

  it("refuses a Public to Share commit once a parent folder grants Public access", async () => {
    const ts = Date.now();
    const folderId = "folder-public-guard";
    const fileId = "note-public-under-folder";
    await sql(
      `INSERT INTO folders (id, owner, parent_id, name, created_at, updated_at, deleted_at)
       VALUES ('${folderId}', '${OWNER}', NULL, 'Public parent', ${ts}, ${ts}, NULL)`,
    );
    await seedPublishedNote(fileId, "public-under-folder", true);
    await sql(`UPDATE files SET folder_id = '${folderId}' WHERE id = '${fileId}'`);

    // Simulate the parent publication winning the race immediately before
    // the Note's switch batch commits. The guard statement must abort the
    // whole batch so the Note stays Public and no token is issued.
    let parentPublished = false;
    const gatedDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            if (!parentPublished) {
              parentPublished = true;
              await sql(
                `INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, allow_download, source, public_pin, public_position, created_at, updated_at)
                 VALUES ('pub-${folderId}', '${OWNER}', 'folder', '${folderId}', 'public-parent', 1, 'direct', NULL, NULL, ${ts}, ${ts})`,
              );
            }
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    await expect(
      switchPublicToShare({ ...env, DB: gatedDb as D1Database }, OWNER, fileId, {
        allowDownload: true,
      }),
    ).rejects.toThrow(/parent folder/i);

    expect(parentPublished).toBe(true);
    expect(await findPublication(env, OWNER, "file", fileId)).toMatchObject({
      source: "direct",
      slug: "public-under-folder",
    });
    expect(await findPublication(env, OWNER, "folder", folderId)).toMatchObject({
      source: "direct",
      slug: "public-parent",
    });
    expect(await sharesRepo.findActiveDirect(env, OWNER, "file", fileId)).toBeNull();
  });

  it("keeps the live download setting when a slug-only edit overlaps an allow-download change", async () => {
    const fileId = "note-slug-after-allow";
    await seedPublishedNote(fileId, "download-race-note", true);

    const [allow, slug] = await runAfterBothPublicationReads(
      (gated) => updatePublication(gated, OWNER, fileId, { allowDownload: false }),
      (gated) =>
        updatePublication(gated, OWNER, fileId, {
          slug: "download-race-next",
          confirm: true,
        }),
      true,
    );

    expect(allow.allowDownload).toBe(false);
    expect(slug.slug).toBe("download-race-next");
    expect(slug.allowDownload).toBe(false);
    const live = await livePublication(fileId);
    expect(live).toMatchObject({ slug: "download-race-next", allowDownload: false });
  });

  it("preserves the live download setting when a slug-only edit commits before an allow-download change", async () => {
    const fileId = "note-allow-after-slug";
    await seedPublishedNote(fileId, "slug-first-note", true);

    const [slug, allow] = await runAfterBothPublicationReads(
      (gated) =>
        updatePublication(gated, OWNER, fileId, {
          slug: "slug-first-next",
          confirm: true,
        }),
      (gated) => updatePublication(gated, OWNER, fileId, { allowDownload: false }),
      true,
    );

    expect(slug.slug).toBe("slug-first-next");
    expect(slug.allowDownload).toBe(true);
    expect(allow.allowDownload).toBe(false);
    const live = await livePublication(fileId);
    expect(live).toMatchObject({ slug: "slug-first-next", allowDownload: false });
  });

  it.each([true, false])(
    "gives two new children distinct inherited slugs when allocation overlaps (first writer %s)",
    async (firstGoesFirst) => {
      const [firstId, secondId] = await seedInheritedChildren();
      await runAfterBothSlugReads(
        (gated) => inheritNewTarget(gated, OWNER, "file", firstId),
        (gated) => inheritNewTarget(gated, OWNER, "file", secondId),
        firstGoesFirst,
      );

      const firstPub = await findPublication(env, OWNER, "file", firstId);
      const secondPub = await findPublication(env, OWNER, "file", secondId);
      expect(firstPub).not.toBeNull();
      expect(secondPub).not.toBeNull();
      expect(firstPub?.slug).not.toBe(secondPub?.slug);
      expect(firstPub?.source).toBe("inherited");
      expect(secondPub?.source).toBe("inherited");
      expect(firstPub?.allow_download).toBe(0);
      expect(secondPub?.allow_download).toBe(0);
      const firstPublic = await publicationPublic(
        env,
        OWNER,
        firstPub as NonNullable<typeof firstPub>,
      );
      const secondPublic = await publicationPublic(
        env,
        OWNER,
        secondPub as NonNullable<typeof secondPub>,
      );
      expect(firstPublic?.canonicalPath).toBe(`/${USERNAME}/${firstPub?.slug}`);
      expect(secondPublic?.canonicalPath).toBe(`/${USERNAME}/${secondPub?.slug}`);
    },
  );
});
