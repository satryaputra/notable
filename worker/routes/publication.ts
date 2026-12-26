// Owner publication routes for hosted Notes, Whiteboards, Diagrams, HTML sites and files.
// Nested under /api/files/:id/publication. Self-hosted requests 404.

import { Hono } from "hono";
import { errorResponse, jsonResponse } from "../lib/responses";
import { requireSession } from "../middleware/auth";
import { parseJsonOrEmpty } from "../middleware/body";
import type { AppEnv } from "../middleware/types";
import {
  listOwnerPublications,
  PublicationError,
  type PublicLayoutItem,
  publishFile,
  updateOwnerPublicLayout,
  updatePublication,
  withdrawPublication,
} from "../services/publication";
import {
  previewFolderPublication,
  publishFolder,
  updateFolderPublication,
  withdrawFolderPublication,
} from "../services/publication-folder";

function publicationError(error: unknown): Response | null {
  if (error instanceof PublicationError) return errorResponse(error.status, error.message);
  return null;
}

function isPublicLayoutItem(value: unknown): value is PublicLayoutItem {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return (
    (item.type === "file" || item.type === "folder") &&
    typeof item.id === "string" &&
    item.id.length > 0 &&
    typeof item.pinned === "boolean" &&
    typeof item.position === "number" &&
    Number.isSafeInteger(item.position) &&
    item.position >= 0
  );
}

export const filePublicationNested = new Hono<AppEnv>();
filePublicationNested.use("*", requireSession);

filePublicationNested.put("/", async (c) => {
  const owner = c.get("session").userId;
  const fileId = c.req.param("id");
  if (!fileId) return errorResponse(404, "file not found");
  const body = await parseJsonOrEmpty<{
    allowDownload?: boolean;
    confirm?: boolean;
    slug?: string;
  }>(c);
  try {
    const publication = await publishFile(c.env, owner, fileId, body);
    return jsonResponse({ access: "public", publication });
  } catch (error) {
    return publicationError(error) ?? Promise.reject(error);
  }
});

filePublicationNested.patch("/", async (c) => {
  const owner = c.get("session").userId;
  const fileId = c.req.param("id");
  if (!fileId) return errorResponse(404, "file not found");
  const body = await parseJsonOrEmpty<{
    slug?: string;
    allowDownload?: boolean;
    confirm?: boolean;
  }>(c);
  try {
    const publication = await updatePublication(c.env, owner, fileId, body);
    return jsonResponse({ access: "public", publication });
  } catch (error) {
    return publicationError(error) ?? Promise.reject(error);
  }
});

filePublicationNested.delete("/", async (c) => {
  const owner = c.get("session").userId;
  const fileId = c.req.param("id");
  if (!fileId) return errorResponse(404, "file not found");
  try {
    await withdrawPublication(c.env, owner, fileId);
    return jsonResponse({ ok: true, access: "private" });
  } catch (error) {
    return publicationError(error) ?? Promise.reject(error);
  }
});

export const folderPublicationNested = new Hono<AppEnv>();
folderPublicationNested.use("*", requireSession);

folderPublicationNested.get("/", async (c) => {
  const owner = c.get("session").userId;
  const folderId = c.req.param("id");
  if (!folderId) return errorResponse(404, "folder not found");
  try {
    return jsonResponse(await previewFolderPublication(c.env, owner, folderId));
  } catch (error) {
    return publicationError(error) ?? Promise.reject(error);
  }
});

folderPublicationNested.put("/", async (c) => {
  const owner = c.get("session").userId;
  const folderId = c.req.param("id");
  if (!folderId) return errorResponse(404, "folder not found");
  const body = await parseJsonOrEmpty<{
    allowDownload?: boolean;
    confirm?: boolean;
    confirmConflicts?: boolean;
    slug?: string;
  }>(c);
  try {
    const publication = await publishFolder(c.env, owner, folderId, body);
    return jsonResponse({ access: "public", publication });
  } catch (error) {
    return publicationError(error) ?? Promise.reject(error);
  }
});

folderPublicationNested.patch("/", async (c) => {
  const owner = c.get("session").userId;
  const folderId = c.req.param("id");
  if (!folderId) return errorResponse(404, "folder not found");
  const body = await parseJsonOrEmpty<{
    slug?: string;
    allowDownload?: boolean;
    confirm?: boolean;
  }>(c);
  try {
    const publication = await updateFolderPublication(c.env, owner, folderId, body);
    return jsonResponse({ access: "public", publication });
  } catch (error) {
    return publicationError(error) ?? Promise.reject(error);
  }
});

folderPublicationNested.delete("/", async (c) => {
  const owner = c.get("session").userId;
  const folderId = c.req.param("id");
  if (!folderId) return errorResponse(404, "folder not found");
  try {
    await withdrawFolderPublication(c.env, owner, folderId);
    return jsonResponse({ ok: true, access: "private" });
  } catch (error) {
    return publicationError(error) ?? Promise.reject(error);
  }
});

export const publicationsRoot = new Hono<AppEnv>();
publicationsRoot.use("*", requireSession);

publicationsRoot.patch("/layout", async (c) => {
  const body = await parseJsonOrEmpty<{
    items?: unknown;
  }>(c);
  const items = body.items;
  if (!Array.isArray(items) || items.length > 1000 || !items.every(isPublicLayoutItem)) {
    return errorResponse(400, "invalid public layout");
  }
  const identities = items.map((item) => `${item.type}:${item.id}`);
  const positions = items.map((item) => item.position);
  if (
    new Set(identities).size !== identities.length ||
    new Set(positions).size !== positions.length
  ) {
    return errorResponse(400, "invalid public layout");
  }
  const owner = c.get("session").userId;
  try {
    await updateOwnerPublicLayout(c.env, owner, items);
    return jsonResponse({ ok: true });
  } catch (error) {
    return publicationError(error) ?? Promise.reject(error);
  }
});

publicationsRoot.get("/", async (c) => {
  const owner = c.get("session").userId;
  return jsonResponse({ publications: await listOwnerPublications(c.env, owner) });
});
