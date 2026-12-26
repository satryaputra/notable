import { describe, expect, it } from "vitest";
import { r2FileKey } from "../lib/responses";
import type { Env } from "../types";
import { loadNotePublicationSource, type NotePublicationRow } from "./note-publication-source";

function row(id: string, committedKey: string | null = null): NotePublicationRow {
  return { id, committed_key: committedKey };
}

function fakeEnv(body: string | null): Env {
  return {
    R2: {
      get: async () => (body === null ? null : { text: async () => body }),
    },
  } as unknown as Env;
}

function markdown(source = "# Title\n\nBody."): string {
  return JSON.stringify({ kind: "notes", format: "markdown-v1", source });
}

describe("loadNotePublicationSource", () => {
  it("returns canonical Markdown source for legacy rows", async () => {
    const source = "# Title\n\nBody.";
    const env = fakeEnv(markdown(source));
    await expect(loadNotePublicationSource(env, row("note1"))).resolves.toEqual({
      state: "markdown",
      source,
    });
  });

  it("refuses legacy BlockNote blocks and unparseable blobs", async () => {
    const legacy = fakeEnv(
      JSON.stringify({ kind: "notes", blocks: [{ type: "paragraph", content: "Old" }] }),
    );
    await expect(loadNotePublicationSource(legacy, row("note1"))).resolves.toEqual({
      state: "unsupported",
    });
    await expect(loadNotePublicationSource(fakeEnv("{bad json"), row("note1"))).resolves.toEqual({
      state: "unsupported",
    });
  });

  it("reports a missing blob distinctly", async () => {
    await expect(loadNotePublicationSource(fakeEnv(null), row("note1"))).resolves.toEqual({
      state: "missing",
    });
  });

  it("reads the authoritative committed key for publication and public view", async () => {
    const keys: string[] = [];
    const bodies = new Map<string, string>([
      [r2FileKey("note-42"), markdown("stale canonical")],
      ["committed/note-42/claim-7.json", markdown("authoritative")],
    ]);
    const env = {
      R2: {
        get: async (key: string) => {
          keys.push(key);
          const body = bodies.get(key);
          return body === undefined ? null : { text: async () => body };
        },
      },
    } as unknown as Env;

    await expect(
      loadNotePublicationSource(env, row("note-42", "committed/note-42/claim-7.json")),
    ).resolves.toEqual({ state: "markdown", source: "authoritative" });
    expect(keys).toEqual(["committed/note-42/claim-7.json"]);
  });

  it("never falls back to a stale canonical mirror when the committed key is missing", async () => {
    const keys: string[] = [];
    const env = {
      R2: {
        get: async (key: string) => {
          keys.push(key);
          return key === r2FileKey("note-42")
            ? { text: async () => markdown("stale canonical") }
            : null;
        },
      },
    } as unknown as Env;

    await expect(
      loadNotePublicationSource(env, row("note-42", "committed/note-42/missing.json")),
    ).resolves.toEqual({ state: "missing" });
    expect(keys).toEqual(["committed/note-42/missing.json"]);
  });

  it("reads the canonical R2 blob key for rows without a committed pointer", async () => {
    let readKey = "";
    const env = {
      R2: {
        get: async (key: string) => {
          readKey = key;
          return { text: async () => markdown("") };
        },
      },
    } as unknown as Env;
    await loadNotePublicationSource(env, row("note-42", null));
    expect(readKey).toBe(r2FileKey("note-42"));
  });
});
