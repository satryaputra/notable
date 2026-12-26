import { describe, expect, it } from "vitest";
import type { FileRow } from "../types";
import {
  PublicDuplicateError,
  privateCopyRow,
  publicDuplicateErrorResponse,
  rewritePublicCopyBlob,
} from "./public-duplicate";

const sourceRow: FileRow = {
  id: "src-note-1",
  owner: "user-alice",
  folder_id: "folder-1",
  name: "Receipt runbook",
  kind: "notes",
  version: 7,
  size_bytes: 512,
  committed_key: "committed/src-note-1/claim-1.json",
  mime: null,
  has_thumb: true,
  thumb_updated_at: 1234,
  created_at: 1000,
  updated_at: 2000,
  deleted_at: null,
  trashed_via: null,
  starred_at: 1500,
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

describe("public duplication pure rules", () => {
  it("rewrites note attachment URLs to the copy's own id", () => {
    const source = encoder.encode(
      JSON.stringify({
        kind: "notes",
        format: "markdown-v1",
        source: "![diagram](/api/files/src-note-1/attachments/pic-1)",
      }),
    );
    const out = JSON.parse(
      decoder.decode(rewritePublicCopyBlob("notes", source, "src-note-1", "copy-note-2", "Copy")),
    ) as { source: string };
    expect(out.source).toBe("![diagram](/api/files/copy-note-2/attachments/pic-1)");
  });

  it("leaves external URLs and legacy blobs untouched", () => {
    const external = encoder.encode(
      JSON.stringify({
        kind: "notes",
        format: "markdown-v1",
        source: "[x](https://example.com/api/files/src-note-1/attachments/pic-1)",
      }),
    );
    expect(
      decoder.decode(rewritePublicCopyBlob("notes", external, "src-note-1", "copy-2", "Copy")),
    ).toBe(decoder.decode(external));

    const legacy = encoder.encode(JSON.stringify({ kind: "notes", blocks: [] }));
    expect(
      decoder.decode(rewritePublicCopyBlob("notes", legacy, "src-note-1", "copy-2", "Copy")),
    ).toBe(decoder.decode(legacy));
  });

  it("mirrors the copy name into an Excalidraw blob and leaves diagrams verbatim", () => {
    const scene = encoder.encode(
      JSON.stringify({ type: "excalidraw", appState: { name: "Original" }, elements: [] }),
    );
    const rewritten = JSON.parse(
      decoder.decode(
        rewritePublicCopyBlob("excalidraw", scene, "src-note-1", "copy-2", "Original (copy)"),
      ),
    ) as { appState: { name: string } };
    expect(rewritten.appState.name).toBe("Original (copy)");

    const unparseable = encoder.encode("not-json");
    expect(
      decoder.decode(
        rewritePublicCopyBlob("excalidraw", unparseable, "src-note-1", "copy-2", "Copy"),
      ),
    ).toBe("not-json");

    const xml = encoder.encode('<mxfile><diagram name="Page-1" /></mxfile>');
    expect(
      decoder.decode(rewritePublicCopyBlob("drawio", xml, "src-note-1", "copy-2", "Copy")),
    ).toBe('<mxfile><diagram name="Page-1" /></mxfile>');
  });

  it("creates a fresh private row for the recipient without copying source metadata", () => {
    const row = privateCopyRow(
      sourceRow,
      "user-bob",
      "copy-1",
      "Receipt runbook (copy)",
      640,
      true,
      9000,
    );
    expect(row).toEqual({
      id: "copy-1",
      owner: "user-bob",
      folder_id: null,
      name: "Receipt runbook (copy)",
      kind: "notes",
      version: 1,
      size_bytes: 640,
      committed_key: null,
      mime: null,
      has_thumb: true,
      thumb_updated_at: 9000,
      created_at: 9000,
      updated_at: 9000,
      deleted_at: null,
      trashed_via: null,
      starred_at: null,
    });
    expect(row).not.toHaveProperty("slug");
    expect(row).not.toHaveProperty("public_pin");
  });

  it("maps duplication errors to no-store JSON responses", () => {
    const denied = publicDuplicateErrorResponse(
      new PublicDuplicateError(403, "downloads disabled for this publication"),
    );
    expect(denied?.status).toBe(403);
    expect(denied?.headers.get("cache-control")).toBe("no-store");
    expect(publicDuplicateErrorResponse(new Error("unexpected"))).toBeNull();
  });
});
