// Canonical Markdown source for public Note publication.
//
// Legacy BlockNote JSON and unparseable blobs cannot be rendered as a
// public Markdown article. Refuse them explicitly instead of publishing
// an empty article; the editor converts legacy Notes to `markdown-v1`
// when the author saves them.

import { parseStoredFileBlob, r2FileKey } from "../lib/responses";
import type { Env } from "../types";

export type NotePublicationSource =
  | { state: "markdown"; source: string }
  | { state: "unsupported" }
  | { state: "missing" };

export async function loadNotePublicationSource(
  env: Env,
  fileId: string,
): Promise<NotePublicationSource> {
  const obj = await env.R2.get(r2FileKey(fileId));
  if (!obj) return { state: "missing" };
  const blob = await parseStoredFileBlob(obj);
  if (
    blob?.kind === "notes" &&
    "format" in blob &&
    blob.format === "markdown-v1" &&
    typeof blob.source === "string"
  ) {
    return { state: "markdown", source: blob.source };
  }
  return { state: "unsupported" };
}
