import { describe, expect, it } from "vitest";
import { r2FileKey } from "../lib/responses";
import type { Env } from "../types";
import { loadNotePublicationSource } from "./note-publication-source";

function fakeEnv(body: string | null): Env {
  return {
    R2: {
      get: async () => (body === null ? null : { text: async () => body }),
    },
  } as unknown as Env;
}

describe("loadNotePublicationSource", () => {
  it("returns canonical Markdown source", async () => {
    const source = "# Title\n\nBody.";
    const env = fakeEnv(JSON.stringify({ kind: "notes", format: "markdown-v1", source }));
    await expect(loadNotePublicationSource(env, "note1")).resolves.toEqual({
      state: "markdown",
      source,
    });
  });

  it("refuses legacy BlockNote blocks and unparseable blobs", async () => {
    const legacy = fakeEnv(
      JSON.stringify({ kind: "notes", blocks: [{ type: "paragraph", content: "Old" }] }),
    );
    await expect(loadNotePublicationSource(legacy, "note1")).resolves.toEqual({
      state: "unsupported",
    });
    await expect(loadNotePublicationSource(fakeEnv("{bad json"), "note1")).resolves.toEqual({
      state: "unsupported",
    });
  });

  it("reports a missing blob distinctly", async () => {
    await expect(loadNotePublicationSource(fakeEnv(null), "note1")).resolves.toEqual({
      state: "missing",
    });
  });

  it("reads the canonical R2 blob key", async () => {
    let readKey = "";
    const env = {
      R2: {
        get: async (key: string) => {
          readKey = key;
          return {
            text: async () =>
              JSON.stringify({ kind: "notes", format: "markdown-v1", source: "" }),
          };
        },
      },
    } as unknown as Env;
    await loadNotePublicationSource(env, "note-42");
    expect(readKey).toBe(r2FileKey("note-42"));
  });
});
