import { describe, expect, it } from "vitest";
import type { Env } from "../types";
import { abortIfFileParentPublic, fileParentPublicStatement } from "./publication-batch";

interface RecordedStatement {
  sql: string;
  binds: unknown[];
}

function fakeDb() {
  const recorded: RecordedStatement[] = [];
  const db = {
    prepare(sql: string) {
      const entry: RecordedStatement = { sql, binds: [] };
      recorded.push(entry);
      return {
        bind(...binds: unknown[]) {
          entry.binds = binds;
          return this;
        },
      };
    },
  };
  return { recorded, env: { DB: db } as unknown as Env };
}

describe("file parent-public SQL guards", () => {
  it("binds the Note ancestor query in placeholder order", () => {
    const { env, recorded } = fakeDb();
    fileParentPublicStatement(env, "owner-1", "note-1");
    expect(recorded).toHaveLength(1);
    const [statement] = recorded;
    expect(statement?.sql).toContain("FROM files child");
    expect(statement?.sql).toContain("p.source = 'direct'");
    expect(statement?.sql).toContain("? AS blocked");
    expect(statement?.binds).toEqual(["note-1", "owner-1", "owner-1", "owner-1"]);
  });

  it("aborts a Note publication batch when a live ancestor is directly public", () => {
    const { env, recorded } = fakeDb();
    abortIfFileParentPublic(env, "owner-1", "note-1");
    expect(recorded).toHaveLength(1);
    const [statement] = recorded;
    expect(statement?.sql).toContain("WITH RECURSIVE ancestors(id, parent_id) AS");
    expect(statement?.sql).toContain("FROM files child");
    expect(statement?.sql).toContain("INSERT INTO hosted_publications");
    expect(statement?.binds).toEqual(["note-1", "owner-1", "owner-1", "owner-1", "owner-1"]);
  });
});
