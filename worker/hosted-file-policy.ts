// Hosted member file restrictions.
//
// Regular hosted members may create Notes, Whiteboards and Diagrams,
// import those formats, and attach PNG/JPEG/WebP images. HTML sites and
// standalone generic uploads stay available to the hosted Owner and to
// self-hosted users. The same checks run on create, save, import,
// attachment upload, copies and nested duplication.

import { isDrawioDocument } from "../src/lib/drawio-xml";
import { resolveDeploymentConfig } from "./deployment";
import { errorResponse } from "./lib/responses";
import { memberQuotaApplies } from "./services/quota";
import type { Env, FileBlob, FileKind } from "./types";

const MB = 1024 * 1024;

export class FilePolicyError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "FilePolicyError";
  }
}

export function filePolicyErrorResponse(error: unknown): Response | null {
  if (error instanceof FilePolicyError) return errorResponse(error.status, error.message);
  return null;
}

export async function hostedFileRestrictionsApply(env: Env, userId: string): Promise<boolean> {
  return memberQuotaApplies(env, userId);
}

export async function workspaceFileCapabilities(
  env: Env,
  userId: string,
): Promise<{ htmlSites: boolean; genericUploads: boolean }> {
  const restricted = await hostedFileRestrictionsApply(env, userId);
  return { htmlSites: !restricted, genericUploads: !restricted };
}

export async function assertMemberMayCreateKind(
  env: Env,
  userId: string,
  kind: FileKind,
): Promise<void> {
  if (!(await hostedFileRestrictionsApply(env, userId))) return;
  if (kind === "static-site") {
    throw new FilePolicyError(403, "HTML sites are not available for hosted members");
  }
  if (kind === "file") {
    throw new FilePolicyError(403, "generic uploads are not available for hosted members");
  }
}

export async function assertMemberMayUseHtmlSites(env: Env, userId: string): Promise<void> {
  if (await hostedFileRestrictionsApply(env, userId)) {
    throw new FilePolicyError(403, "HTML sites are not available for hosted members");
  }
}

export async function memberAttachmentCapBytes(env: Env): Promise<number> {
  const deployment = resolveDeploymentConfig(env);
  if (!deployment.ok) return 5 * MB;
  return deployment.config.limits.maxAttachmentMb * MB;
}

function readU16BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] ?? 0) << 24) |
      ((bytes[offset + 1] ?? 0) << 16) |
      ((bytes[offset + 2] ?? 0) << 8) |
      (bytes[offset + 3] ?? 0)) >>>
    0
  );
}

function readU16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) |
      ((bytes[offset + 1] ?? 0) << 8) |
      ((bytes[offset + 2] ?? 0) << 16) |
      ((bytes[offset + 3] ?? 0) << 24)) >>>
    0
  );
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let crc = n;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  return crc >>> 0;
});

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let crc = 0xffffffff;
  for (let i = start; i < end; i++) {
    crc = (CRC_TABLE[(crc ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Walk every PNG chunk to an `IEND` terminator, verifying chunk lengths,
 *  CRCs, the `IHDR` header and a non-empty zlib-compressed `IDAT` stream.
 *  Signature-only, mid-chunk and zero-payload truncations cannot pass. */
function isCompletePng(bytes: Uint8Array): boolean {
  if (
    bytes.length < 8 + 25 + 12 ||
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return false;
  }
  let at = 8;
  let sawIhdr = false;
  let sawIdat = false;
  let idatBytes = 0;
  let zlibHeaderChecked = false;
  while (at < bytes.length) {
    if (at + 12 > bytes.length) return false;
    const length = readU32BE(bytes, at);
    const typeAt = at + 4;
    const dataEnd = typeAt + 4 + length;
    if (length > bytes.length - at - 12) return false;
    const type = String.fromCharCode(
      bytes[typeAt] ?? 0,
      bytes[typeAt + 1] ?? 0,
      bytes[typeAt + 2] ?? 0,
      bytes[typeAt + 3] ?? 0,
    );
    if (!/^[A-Za-z]{4}$/.test(type)) return false;
    if (readU32BE(bytes, dataEnd) !== crc32(bytes, typeAt, dataEnd)) return false;
    if (!sawIhdr) {
      if (type !== "IHDR" || length !== 13) return false;
      if (readU32BE(bytes, typeAt + 4) === 0 || readU32BE(bytes, typeAt + 8) === 0) return false;
      sawIhdr = true;
    } else if (type === "IHDR") {
      return false;
    }
    if (type === "IDAT") {
      sawIdat = true;
      idatBytes += length;
      // A valid zlib stream starts with CMF/FLG (deflate, window <= 32K,
      // no preset dictionary, checksum divisible by 31).
      if (length > 0 && !zlibHeaderChecked) {
        if (length < 2) return false;
        const cmf = bytes[typeAt + 4] ?? 0;
        const flg = bytes[typeAt + 5] ?? 0;
        if (
          (cmf & 0x0f) !== 8 ||
          cmf >> 4 > 7 ||
          ((cmf << 8) | flg) % 31 !== 0 ||
          (flg & 0x20) !== 0
        ) {
          return false;
        }
        zlibHeaderChecked = true;
      }
    }
    if (type === "IEND") {
      return length === 0 && sawIhdr && sawIdat && idatBytes >= 7 && dataEnd + 4 === bytes.length;
    }
    at = dataEnd + 4;
  }
  return false;
}

const JPEG_SOF = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

/** Parse JPEG marker segments through entropy-coded scan data to a final EOI.
 *  A byte pattern `FF D9` inside truncated scan data is not mistaken for the
 *  end of the file. */
function isCompleteJpeg(bytes: Uint8Array): boolean {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  let at = 2;
  let sawSof = false;
  let sawSos = false;

  while (at < bytes.length) {
    if (bytes[at] !== 0xff) return false;
    let markerAt = at + 1;
    while (markerAt < bytes.length && bytes[markerAt] === 0xff) markerAt++;
    if (markerAt >= bytes.length) return false;
    const marker = bytes[markerAt] ?? 0;
    at = markerAt + 1;
    if (marker === 0xd9) return sawSof && sawSos && at === bytes.length;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0x00) return false;
    if (at + 2 > bytes.length) return false;
    const length = readU16BE(bytes, at);
    if (length < 2 || at + length > bytes.length) return false;
    if (JPEG_SOF.has(marker)) {
      if (length < 8) return false;
      if (readU16BE(bytes, at + 3) === 0 || readU16BE(bytes, at + 5) === 0) return false;
      sawSof = true;
    }
    if (marker === 0xda) {
      if (length < 6) return false;
      sawSos = true;
      at += length;
      let scan = at;
      let entropyBytes = 0;
      while (scan < bytes.length) {
        if (bytes[scan] !== 0xff) {
          scan++;
          entropyBytes++;
          continue;
        }
        let next = scan + 1;
        while (next < bytes.length && bytes[next] === 0xff) next++;
        if (next >= bytes.length) return false;
        const following = bytes[next] ?? 0;
        if (following === 0x00 || (following >= 0xd0 && following <= 0xd7)) {
          entropyBytes += next - scan;
          scan = next + 1;
          continue;
        }
        at = next - 1;
        break;
      }
      if (scan >= bytes.length || entropyBytes === 0) return false;
      continue;
    }
    at += length;
  }
  return false;
}

function readU24LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8) | ((bytes[offset + 2] ?? 0) << 16);
}

interface RiffChunk {
  id: string;
  size: number;
  dataAt: number;
  end: number;
}

function readRiffChunk(bytes: Uint8Array, at: number, limit: number): RiffChunk | null {
  if (at + 8 > limit) return null;
  const id = String.fromCharCode(
    bytes[at] ?? 0,
    bytes[at + 1] ?? 0,
    bytes[at + 2] ?? 0,
    bytes[at + 3] ?? 0,
  );
  const size = readU32LE(bytes, at + 4);
  const dataAt = at + 8;
  const end = dataAt + size + (size & 1);
  if (end > limit) return null;
  return { id, size, dataAt, end };
}

/** Require a VP8/VP8L chunk with a valid frame header and actual compressed
 *  image data, not just the 10-byte VP8 or 5-byte VP8L header. */
function isCompleteWebpFrame(bytes: Uint8Array, at: number, limit: number): boolean {
  let chunk = readRiffChunk(bytes, at, limit);
  if (!chunk) return false;
  if (chunk.id === "ALPH") {
    if (chunk.size < 2 || ((bytes[chunk.dataAt] ?? 0) & 0xfe) !== 0) return false;
    const headerSize = 1 + ((bytes[chunk.dataAt] ?? 0) & 1 ? 4 : 0);
    if (chunk.size <= headerSize) return false;
    chunk = readRiffChunk(bytes, chunk.end, limit);
    if (!chunk) return false;
  }
  if (chunk.end !== limit) return false;
  if (chunk.id === "VP8 ") {
    if (
      chunk.size <= 10 ||
      ((bytes[chunk.dataAt] ?? 0) & 0x0f) !== 0 || // key frame, version 0
      bytes[chunk.dataAt + 3] !== 0x9d ||
      bytes[chunk.dataAt + 4] !== 0x01 ||
      bytes[chunk.dataAt + 5] !== 0x2a ||
      (readU16LE(bytes, chunk.dataAt + 6) & 0x3fff) === 0 ||
      (readU16LE(bytes, chunk.dataAt + 8) & 0x3fff) === 0
    ) {
      return false;
    }
    return true;
  }
  if (chunk.id === "VP8L") {
    return chunk.size > 5 && bytes[chunk.dataAt] === 0x2f;
  }
  return false;
}

/** Verify the RIFF size, chunk bounds, image payloads and (for animated WebP)
 *  the VP8X/ANIM/ANMF structure. Extended still WebP with ICCP/EXIF/XMP chunks
 *  and animated WebP with frame chunks inside ANMF are both supported. */
function isCompleteWebp(bytes: Uint8Array): boolean {
  if (bytes.length < 26) return false;
  if (
    bytes[0] !== 0x52 ||
    bytes[1] !== 0x49 ||
    bytes[2] !== 0x46 ||
    bytes[3] !== 0x46 ||
    bytes[8] !== 0x57 ||
    bytes[9] !== 0x45 ||
    bytes[10] !== 0x42 ||
    bytes[11] !== 0x50
  ) {
    return false;
  }
  const riffEnd = 8 + readU32LE(bytes, 4);
  if (riffEnd !== bytes.length) return false;
  let at = 12;
  let first = true;
  let extended = false;
  let animated = false;
  let sawAnim = false;
  let sawAnmf = false;
  let sawImage = false;
  while (at < riffEnd) {
    const chunk = readRiffChunk(bytes, at, riffEnd);
    if (!chunk) return false;
    const { id, size, dataAt, end } = chunk;
    if (first) {
      if (id === "VP8X") {
        if (size !== 10) return false;
        const flags = bytes[dataAt] ?? 0;
        if ((flags & 0x0d) !== 0) return false; // reserved flags must be zero
        if (readU24LE(bytes, dataAt + 4) >= 0x4000 || readU24LE(bytes, dataAt + 7) >= 0x4000) {
          return false;
        }
        extended = true;
        animated = (flags & 0x02) !== 0;
      } else if (!isCompleteWebpFrame(bytes, at, riffEnd)) {
        return false;
      } else {
        sawImage = true;
      }
      first = false;
      at = end;
      continue;
    }
    if (id === "ANIM") {
      if (!extended || !animated || sawAnim || sawAnmf || size < 6) return false;
      sawAnim = true;
    } else if (id === "ANMF") {
      if (!extended || !animated || !sawAnim || size < 24) return false;
      if (!isCompleteWebpFrame(bytes, dataAt + 16, dataAt + size)) return false;
      sawAnmf = true;
    } else if (id === "VP8 " || id === "VP8L" || id === "VP8X") {
      if (animated || sawImage || !isCompleteWebpFrame(bytes, at, riffEnd)) return false;
      sawImage = true;
    }
    at = end;
  }
  return animated ? sawAnmf : sawImage;
}

export function sniffSupportedImage(
  bytes: Uint8Array,
): "image/png" | "image/jpeg" | "image/webp" | null {
  if (isCompletePng(bytes)) return "image/png";
  if (isCompleteJpeg(bytes)) return "image/jpeg";
  if (isCompleteWebp(bytes)) return "image/webp";
  return null;
}

function normalizeImageMime(mime: string): string {
  const value = mime.toLowerCase().split(";")[0]?.trim() ?? "";
  if (value === "image/jpg") return "image/jpeg";
  return value;
}

export function assertMemberImageBytes(
  bytes: Uint8Array,
  mime: string,
  maxBytes: number,
): string | null {
  if (bytes.byteLength > maxBytes) return "image too large";
  const sniffed = sniffSupportedImage(bytes);
  if (!sniffed) return "hosted members may attach PNG, JPEG and WebP images only";
  if (normalizeImageMime(mime) !== sniffed) return "image bytes do not match the declared type";
  return null;
}

export async function assertMemberSupportedImage(
  env: Env,
  userId: string,
  bytes: Uint8Array,
  mime: string,
): Promise<void> {
  if (!(await hostedFileRestrictionsApply(env, userId))) return;
  const cap = await memberAttachmentCapBytes(env);
  const error = assertMemberImageBytes(bytes, mime, cap);
  if (!error) return;
  throw new FilePolicyError(error === "image too large" ? 413 : 415, error);
}

function decodeBase64(value: string): Uint8Array | null {
  try {
    const compact = value.replace(/\s+/g, "");
    const binary = atob(compact);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

interface EmbeddedImageDataUri {
  mime: string;
  base64: boolean;
  payload: string;
}

function collectEmbeddedImageDataUris(text: string): EmbeddedImageDataUri[] {
  const found: EmbeddedImageDataUri[] = [];
  const pattern = /data:(image\/[a-zA-Z0-9.+-]+)/gi;
  let match = pattern.exec(text);
  while (match) {
    const mime = match[1] ?? "";
    const headerStart = match.index + match[0].length;
    const comma = text.indexOf(",", headerStart);
    if (comma === -1) {
      match = pattern.exec(text);
      continue;
    }
    const header = text.slice(headerStart, comma);
    if (header.length > 200 || /["'<>]/.test(header)) {
      match = pattern.exec(text);
      continue;
    }
    const base64 = /(?:^|;)base64(?:;|$)/i.test(header.trim());
    let end = comma + 1;
    if (base64) {
      while (end < text.length && /[A-Za-z0-9+/=\s]/.test(text[end] ?? "")) end++;
    } else {
      while (end < text.length && !/["'\s<>)]/.test(text[end] ?? "")) end++;
    }
    found.push({ mime, base64, payload: text.slice(comma + 1, end) });
    pattern.lastIndex = Math.max(end, pattern.lastIndex);
    match = pattern.exec(text);
  }
  return found;
}

function assertEmbeddedImagesWithCap(blob: FileBlob | unknown, cap: number): void {
  const text = typeof blob === "string" ? blob : JSON.stringify(blob);
  for (const image of collectEmbeddedImageDataUris(text)) {
    if (!image.base64) {
      throw new FilePolicyError(415, "embedded image must be a base64 data URI");
    }
    const bytes = decodeBase64(image.payload);
    if (!bytes) throw new FilePolicyError(415, "embedded image is not valid base64");
    const error = assertMemberImageBytes(bytes, image.mime, cap);
    if (!error) continue;
    throw new FilePolicyError(error === "image too large" ? 413 : 415, error);
  }
}

export async function assertMemberEmbeddedImages(
  env: Env,
  userId: string,
  blob: FileBlob | unknown,
): Promise<void> {
  if (!(await hostedFileRestrictionsApply(env, userId))) return;
  const cap = await memberAttachmentCapBytes(env);
  assertEmbeddedImagesWithCap(blob, cap);
}

function parseDocumentBlob(blob: FileBlob | unknown): Record<string, unknown> | null {
  if (typeof blob === "string") {
    try {
      const parsed: unknown = JSON.parse(blob);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return null;
    } catch {
      return null;
    }
  }
  if (typeof blob === "object" && blob !== null && !Array.isArray(blob)) {
    return blob as Record<string, unknown>;
  }
  return null;
}

export function validateMemberMarkdownSource(
  source: string,
  options: { allowEmpty?: boolean } = {},
): string | null {
  if (!options.allowEmpty && source.length === 0) return "empty body";
  if (source.includes("\0")) return "Markdown import must be text";
  const trimmed = source.trimStart().toLowerCase();
  if (trimmed.startsWith("<!doctype html") || trimmed.startsWith("<html")) {
    return "HTML sites are not a supported Markdown import";
  }
  return null;
}

export async function assertMemberStoredDocument(
  env: Env,
  userId: string,
  blob: FileBlob | unknown,
): Promise<void> {
  if (!(await hostedFileRestrictionsApply(env, userId))) return;
  const parsed = parseDocumentBlob(blob);
  if (parsed) {
    if (parsed.kind === "notes" && typeof parsed.source === "string") {
      const markdownError = validateMemberMarkdownSource(parsed.source, { allowEmpty: true });
      if (markdownError) throw new FilePolicyError(400, markdownError);
    }
    if (parsed.kind === "drawio" && typeof parsed.xml === "string") {
      const drawioError = validateImportedDrawio(parsed.xml);
      if (drawioError) throw new FilePolicyError(400, drawioError);
    }
  } else if (typeof blob === "string") {
    throw new FilePolicyError(400, "stored document is not valid JSON");
  }
  const cap = await memberAttachmentCapBytes(env);
  assertEmbeddedImagesWithCap(blob, cap);
}

export function looksLikeMarkdown(text: string): boolean {
  return !text.includes("\0");
}

export function validateImportedMarkdown(bytes: Uint8Array): string | null {
  if (bytes.byteLength === 0) return "empty body";
  if (bytes.includes(0)) return "Markdown import must be text";
  const text = new TextDecoder("utf-8").decode(bytes);
  if (text.includes("\uFFFD")) return "Markdown import must be UTF-8 text";
  if (!looksLikeMarkdown(text)) return "Markdown import must be text";
  return validateMemberMarkdownSource(text);
}

export { isDrawioDocument };

export function validateImportedDrawio(xml: string): string | null {
  if (!xml.trim()) return "empty diagram";
  if (!isDrawioDocument(xml)) return "not a draw.io diagram";
  return null;
}

export function inferImportKind(
  name: string,
  kindParam: string | null,
): "notes" | "drawio" | "excalidraw" {
  if (kindParam === "notes" || kindParam === "drawio" || kindParam === "excalidraw") {
    return kindParam;
  }
  const lower = name.toLowerCase();
  if (lower.endsWith(".md") || lower.endsWith(".markdown") || lower.endsWith(".txt")) {
    return "notes";
  }
  if (lower.endsWith(".drawio") || lower.endsWith(".drawio.xml") || lower.endsWith(".xml")) {
    return "drawio";
  }
  return "excalidraw";
}
