// Hosted member file restrictions.
//
// Regular hosted members may create Notes, Whiteboards and Diagrams,
// import those formats, and attach PNG/JPEG/WebP images. HTML sites and
// standalone generic uploads stay available to the hosted Owner and to
// self-hosted users. The same checks run on create, save, import,
// attachment upload, copies and nested duplication.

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

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] ?? 0) << 24) |
      ((bytes[offset + 1] ?? 0) << 16) |
      ((bytes[offset + 2] ?? 0) << 8) |
      (bytes[offset + 3] ?? 0)) >>>
    0
  );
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

function isCompletePng(bytes: Uint8Array): boolean {
  if (bytes.length < 33) return false;
  if (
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
  return (
    readU32BE(bytes, 8) === 13 &&
    bytes[12] === 0x49 &&
    bytes[13] === 0x48 &&
    bytes[14] === 0x44 &&
    bytes[15] === 0x52
  );
}

function isCompleteJpeg(bytes: Uint8Array): boolean {
  if (bytes.length < 12) return false;
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return false;
  for (let i = 3; i < bytes.length - 1; i++) {
    if (bytes[i] === 0xff && bytes[i + 1] === 0xd9) return true;
  }
  return false;
}

function isCompleteWebp(bytes: Uint8Array): boolean {
  if (bytes.length < 20) return false;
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
  const chunk = String.fromCharCode(bytes[12] ?? 0, bytes[13] ?? 0, bytes[14] ?? 0, bytes[15] ?? 0);
  if (chunk !== "VP8 " && chunk !== "VP8L" && chunk !== "VP8X") return false;
  const chunkSize = readU32LE(bytes, 16);
  return chunkSize > 0 && 20 + chunkSize <= bytes.length;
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

export function isDrawioDocument(xml: string): boolean {
  let rest = xml.replace(/^\uFEFF/, "");
  for (;;) {
    rest = rest.trimStart();
    if (rest.startsWith("<?")) {
      const end = rest.indexOf("?>");
      if (end === -1) return false;
      rest = rest.slice(end + 2);
      continue;
    }
    if (rest.startsWith("<!--")) {
      const end = rest.indexOf("-->");
      if (end === -1) return false;
      rest = rest.slice(end + 3);
      continue;
    }
    if (/^<!DOCTYPE\b/i.test(rest)) {
      const end = rest.indexOf(">");
      if (end === -1) return false;
      rest = rest.slice(end + 1);
      continue;
    }
    break;
  }
  return /^<mxfile(?:\s|>|\/)/.test(rest) || /^<mxGraphModel(?:\s|>|\/)/.test(rest);
}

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
