import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMemoryD1, type MemoryD1 } from "../test/d1-memory";
import type { Env } from "../types";
import { accessSnapshotGuard, type Snapshot } from "./publication-restore";

// Deterministic guard rehearsal for #30 stale restore plans. No Wrangler or
// HTTP bindings: the restore CAS runs against an in-memory SQLite database.

const OWNER = "user-alice";
const TS = 1_700_000_000_000;

let mem: MemoryD1;
let env: Env;

function publication(id: string, targetId: string, source: "direct" | "inherited" = "direct") {
  mem.exec(
    `INSERT INTO hosted_publications (id, owner, target_type, target_id, slug, allow_download, source, created_at, updated_at)
     VALUES ('${id}', '${OWNER}', 'file', '${targetId}', '${targetId}-slug', 1, '${source}', ${TS}, ${TS})`,
  );
}

function share(token: string, targetId: string) {
  mem.exec(
    `INSERT INTO shares (token, owner, target_type, target_id, permission, allow_download, created_at)
     VALUES ('${token}', '${OWNER}', 'file', '${targetId}', 'read', 1, ${TS})`,
  );
}

async function guardMatches(snapshot: Snapshot): Promise<boolean> {
  const { guard, cleanup } = accessSnapshotGuard(env, OWNER, snapshot, TS);
  try {
    await guard.run();
    await cleanup.run();
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/NOT NULL constraint failed: hosted_rate_limits\.key/.test(message)) return false;
    throw error;
  }
}

function snapshot(): Snapshot {
  return {
    publications: [
      {
        id: "pub-one",
        owner: OWNER,
        target_type: "file" as const,
        target_id: "note-one",
        slug: "note-one-slug",
        allow_download: 1,
        source: "direct" as const,
      },
    ],
    retired: [],
    shares: [
      {
        token: "token-one",
        owner: OWNER,
        target_type: "file" as const,
        target_id: "note-two",
        permission: "read" as const,
        allow_download: true,
        label: null,
        created_at: TS,
        expires_at: null,
        revoked_at: null,
        last_accessed_at: null,
      },
    ],
    files: [],
  };
}

beforeEach(() => {
  mem = createMemoryD1();
  env = {
    DB: mem.binding,
    DEPLOYMENT_MODE: "hosted",
    HOSTED_DOMAIN: "http://localhost:5113",
  } as unknown as Env;
  publication("pub-one", "note-one", "direct");
  share("token-one", "note-two");
});

afterEach(() => {
  mem.close();
});

describe("restore access snapshot CAS", () => {
  it("commits when publications and active shares still match the plan", async () => {
    expect(await guardMatches(snapshot())).toBe(true);
    expect(mem.db.prepare("SELECT key FROM hosted_rate_limits").all()).toEqual([]);
  });

  it("aborts a stale plan after a publication changes", async () => {
    mem.exec(`UPDATE hosted_publications SET allow_download = 0 WHERE id = 'pub-one'`);
    expect(await guardMatches(snapshot())).toBe(false);
  });

  it("aborts a stale plan after a new Share link appears", async () => {
    share("token-two", "note-three");
    expect(await guardMatches(snapshot())).toBe(false);
  });

  it("aborts a stale plan after a conflicting Share link is revoked or replaced", async () => {
    mem.exec(`UPDATE shares SET revoked_at = ${TS + 1} WHERE token = 'token-one'`);
    expect(await guardMatches(snapshot())).toBe(false);
  });

  it("aborts a stale plan after a retired slug changes", async () => {
    mem.exec(
      `INSERT INTO hosted_retired_slugs (owner, slug, target_type, target_id, retired_at)
       VALUES ('${OWNER}', 'note-three-slug', 'file', 'note-three', ${TS})`,
    );
    expect(await guardMatches(snapshot())).toBe(false);
  });
});
