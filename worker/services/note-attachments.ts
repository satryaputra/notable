// Note-owned image attachments.
//
// Attachments live under a per-note R2 prefix, not as `files` rows, so
// explorer listings, counts and storage totals stay unaffected:
//
//   note-attachments/{noteId}/{attachmentId} -- the raw image bytes
//
// Each object carries its own metadata: `httpMetadata.contentType` for
// the MIME and `customMetadata.name` for the (URI-encoded) filename.
// Per-object metadata avoids a shared manifest race when the editor
// pastes several images concurrently. Attachment ids are URL-safe
// `newId()` values and are scoped by the note prefix.

import {
  assertMemberSupportedImage,
  FilePolicyError,
  hostedFileRestrictionsApply,
} from "../hosted-file-policy";
import { newId } from "../lib/crypto";
import { errorResponse, jsonResponse, rawObjectResponse, safeMime } from "../lib/responses";
import type { Env, NoteAttachmentPublic } from "../types";
import { MAX_UPLOAD_BYTES } from "./file-blob";
import {
  addNoteAttachmentBytes,
  assertMemberAttachmentSize,
  ensureNoteAttachmentBytes,
  markAttachmentBytesUnknown,
  QuotaError,
  withQuota,
} from "./quota";

export function r2NoteAttachmentPrefix(noteId: string): string {
  return `note-attachments/${noteId}/`;
}

export function r2NoteAttachmentKey(noteId: string, attachmentId: string): string {
  return `${r2NoteAttachmentPrefix(noteId)}${attachmentId}`;
}

const ATTACHMENT_ID_RE = /^[A-Za-z0-9_-]+$/;

function encodeAttachmentName(name: string): string {
  return encodeURIComponent(name);
}

function decodeAttachmentName(raw: string | undefined): string {
  const value = raw ?? "";
  if (!value) return "Untitled";
  try {
    return decodeURIComponent(value) || "Untitled";
  } catch {
    return value;
  }
}

function attachmentFromObject(noteId: string, obj: R2Object): NoteAttachmentPublic {
  return {
    id: obj.key.slice(r2NoteAttachmentPrefix(noteId).length),
    name: decodeAttachmentName(obj.customMetadata?.name),
    mime: safeMime(obj.httpMetadata?.contentType),
    sizeBytes: obj.size,
  };
}

export async function listNoteAttachments(
  env: Env,
  noteId: string,
): Promise<NoteAttachmentPublic[]> {
  const prefix = r2NoteAttachmentPrefix(noteId);
  const out: NoteAttachmentPublic[] = [];
  let cursor: string | undefined;
  do {
    const list = await env.R2.list({
      prefix,
      cursor,
      limit: 1000,
      include: ["httpMetadata", "customMetadata"],
    });
    for (const obj of list.objects) out.push(attachmentFromObject(noteId, obj));
    cursor = list.truncated ? list.cursor : undefined;
  } while (cursor);
  return out;
}

export async function createNoteAttachment(
  env: Env,
  noteId: string,
  upload: {
    name: string;
    mime: string;
    size: number;
    body: ReadableStream | ArrayBuffer | ArrayBufferView | null;
  },
): Promise<NoteAttachmentPublic> {
  const id = newId();
  const name = (upload.name || "Untitled").trim().slice(0, 200) || "Untitled";
  const mime = safeMime(upload.mime);
  await env.R2.put(r2NoteAttachmentKey(noteId, id), upload.body ?? new Uint8Array(0), {
    httpMetadata: { contentType: mime },
    customMetadata: { name: encodeAttachmentName(name) },
  });
  return { id, name, mime, sizeBytes: upload.size };
}

/** Validate + store an attachment from a raw upload request and return
 *  the JSON response. Shared by owner-only and share-token routes. */
export async function uploadNoteAttachmentResponse(
  env: Env,
  noteId: string,
  request: Request,
  owner?: string,
): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const name = (params.get("name") || "").trim();
  if (!name) return errorResponse(400, "name required");

  const lengthHeader = request.headers.get("content-length");
  const size = lengthHeader === null ? Number.NaN : Number(lengthHeader);
  if (!Number.isInteger(size) || size < 0) return errorResponse(411, "Content-Length required");
  if (size === 0) return errorResponse(400, "empty body");
  if (size > MAX_UPLOAD_BYTES) {
    return errorResponse(413, `file too large (max ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB)`);
  }

  const mime = safeMime(request.headers.get("content-type"));
  if (!mime.startsWith("image/")) return errorResponse(415, "expected an image");
  try {
    let body: ReadableStream | ArrayBuffer | null = request.body;
    if (owner) {
      await assertMemberAttachmentSize(env, owner, size);
      if (await hostedFileRestrictionsApply(env, owner)) {
        const bytes = new Uint8Array(await request.arrayBuffer());
        await assertMemberSupportedImage(env, owner, bytes, mime);
        body = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      }
      await ensureNoteAttachmentBytes(env, noteId);
    }
    const meta = owner
      ? await withQuota(
          env,
          owner,
          { bytes: size },
          async () => {
            const created = await createNoteAttachment(env, noteId, {
              name,
              mime,
              size,
              body,
            });
            try {
              await addNoteAttachmentBytes(env, noteId, size);
            } catch (error) {
              await env.R2.delete(r2NoteAttachmentKey(noteId, created.id)).catch(() => {});
              await markAttachmentBytesUnknown(env, noteId).catch(() => {});
              throw error;
            }
            return created;
          },
          [noteId],
        )
      : await createNoteAttachment(env, noteId, {
          name,
          mime,
          size,
          body: request.body,
        });
    return jsonResponse(meta);
  } catch (error) {
    if (error instanceof FilePolicyError) return errorResponse(error.status, error.message);
    if (error instanceof QuotaError) return errorResponse(error.status, error.message);
    throw error;
  }
}

export async function getNoteAttachment(
  env: Env,
  noteId: string,
  attachmentId: string,
  request?: Request,
) {
  if (!ATTACHMENT_ID_RE.test(attachmentId)) return null;
  const key = r2NoteAttachmentKey(noteId, attachmentId);
  const obj = await env.R2.get(
    key,
    request?.headers.has("range") ? { range: request.headers } : undefined,
  );
  return obj ? { obj, meta: attachmentFromObject(noteId, obj) } : null;
}

export async function streamNoteAttachmentResponse(
  env: Env,
  noteId: string,
  attachmentId: string,
  opts: { request?: Request } = {},
): Promise<Response> {
  const attachment = await getNoteAttachment(env, noteId, attachmentId, opts.request);
  if (!attachment) return errorResponse(404, "attachment not found");
  const { obj, meta } = attachment;
  return rawObjectResponse(obj, {
    name: meta.name,
    mime: meta.mime,
    request: opts.request,
    headers: (mime) => ({
      "x-file-id": meta.id,
      "x-file-mime": mime,
    }),
  });
}

export async function copyNoteAttachments(
  env: Env,
  sourceNoteId: string,
  destNoteId: string,
  attachmentIds?: readonly string[],
): Promise<number> {
  const fromPrefix = r2NoteAttachmentPrefix(sourceNoteId);
  const toPrefix = r2NoteAttachmentPrefix(destNoteId);
  let copiedBytes = 0;
  if (attachmentIds !== undefined) {
    for (const id of attachmentIds) {
      const obj = await env.R2.get(r2NoteAttachmentKey(sourceNoteId, id));
      if (!obj) continue;
      await env.R2.put(r2NoteAttachmentKey(destNoteId, id), obj.body, {
        httpMetadata: obj.httpMetadata,
        customMetadata: obj.customMetadata,
      });
      copiedBytes += obj.size;
    }
    return copiedBytes;
  }
  let cursor: string | undefined;
  do {
    const list = await env.R2.list({ prefix: fromPrefix, cursor, limit: 1000 });
    for (const o of list.objects) {
      const obj = await env.R2.get(o.key);
      if (!obj) continue;
      await env.R2.put(toPrefix + o.key.slice(fromPrefix.length), obj.body, {
        httpMetadata: obj.httpMetadata,
        customMetadata: obj.customMetadata,
      });
      copiedBytes += o.size;
    }
    cursor = list.truncated ? list.cursor : undefined;
  } while (cursor);
  return copiedBytes;
}

export async function deleteAllNoteAttachments(env: Env, noteId: string): Promise<void> {
  const prefix = r2NoteAttachmentPrefix(noteId);
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const list = await env.R2.list({ prefix, cursor, limit: 1000 });
    keys.push(...list.objects.map((o) => o.key));
    cursor = list.truncated ? list.cursor : undefined;
  } while (cursor);
  for (let i = 0; i < keys.length; i += 1000) {
    const batch = keys.slice(i, i + 1000);
    try {
      await env.R2.delete(batch);
    } catch {
      await Promise.allSettled(batch.map((k) => env.R2.delete(k)));
    }
  }
}

/** Rewrite local owner attachment URLs in canonical Markdown note blobs
 *  when a note is duplicated under a new id. Returns the rewritten JSON
 *  text, or `null` when the blob should be copied byte-for-byte (no
 *  matching URLs, legacy BlockNote blobs, or unparseable data). */
export function rewriteNoteBlobAttachmentUrls(
  text: string,
  oldNoteId: string,
  newNoteId: string,
): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const blob = parsed as Record<string, unknown>;
  if (
    blob.kind !== "notes" ||
    blob.format !== "markdown-v1" ||
    typeof blob.source !== "string" ||
    blob.blocks !== undefined
  ) {
    return null;
  }
  const nextSource = rewriteMarkdownAttachmentUrls(blob.source, oldNoteId, newNoteId);
  if (nextSource === blob.source) return null;
  return JSON.stringify({ ...blob, source: nextSource });
}

export function rewriteMarkdownAttachmentUrls(
  source: string,
  oldNoteId: string,
  newNoteId: string,
): string {
  const oldPath = `/api/files/${encodeURIComponent(oldNoteId)}/attachments/`;
  const newPath = `/api/files/${encodeURIComponent(newNoteId)}/attachments/`;
  const escaped = oldPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Do not touch the same path embedded inside an external URL like
  // `https://host/api/files/...`; only local owner URLs count.
  const re = new RegExp(`(?<![A-Za-z0-9:/._-])${escaped}`, "g");
  return source.replace(re, newPath);
}
