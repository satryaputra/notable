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
const DATA_URI = /data:(image\/[a-zA-Z0-9.+-]+)(?:;charset=[^;,]+)?;base64,([A-Za-z0-9+/=\s]+)/gi;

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

export function sniffSupportedImage(
  bytes: Uint8Array,
): "image/png" | "image/jpeg" | "image/webp" | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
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

export async function assertMemberEmbeddedImages(
  env: Env,
  userId: string,
  blob: FileBlob | unknown,
): Promise<void> {
  if (!(await hostedFileRestrictionsApply(env, userId))) return;
  const text = typeof blob === "string" ? blob : JSON.stringify(blob);
  DATA_URI.lastIndex = 0;
  let match = DATA_URI.exec(text);
  while (match) {
    const mime = match[1] ?? "";
    const payload = match[2] ?? "";
    const bytes = decodeBase64(payload);
    if (!bytes) throw new FilePolicyError(415, "embedded image is not valid base64");
    await assertMemberSupportedImage(env, userId, bytes, mime);
    match = DATA_URI.exec(text);
  }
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
  const trimmed = text.trimStart().toLowerCase();
  if (trimmed.startsWith("<!doctype html") || trimmed.startsWith("<html")) {
    return "HTML sites are not a supported Markdown import";
  }
  return null;
}

export function validateImportedDrawio(xml: string): string | null {
  if (!xml.trim()) return "empty diagram";
  if (!/<mxfile[\s>]|<mxGraphModel[\s>]/.test(xml)) return "not a draw.io diagram";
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
