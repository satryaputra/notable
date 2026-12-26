// Owner-side share routes (the parts of share/* that require a session).
//
// Three Hono apps exported here:
//   * `sharesRoot` — mounted at `/api/shares`
//   * `fileSharesNested` — mounted at `/api/files/:id/shares`
//   * `folderSharesNested` — mounted at `/api/folders/:id/shares`
//
// The public, token-gated endpoints live in `worker/routes/public-share.ts`.

import { Hono } from "hono";
import * as filesRepo from "../db/repos/files";
import * as foldersRepo from "../db/repos/folders";
import * as sharesRepo from "../db/repos/shares";
import { errorResponse, jsonResponse } from "../lib/responses";
import { requireSession } from "../middleware/auth";
import { parseJsonOrEmpty } from "../middleware/body";
import type { AppEnv } from "../middleware/types";
import {
  findPublication,
  makeNotePrivate,
  PublicationError,
  switchPublicToShare,
} from "../services/publication";
import { makeFolderPrivate } from "../services/publication-folder";
import {
  publishedCoveringFolderNames,
  targetCoveredByPublishedFolder,
} from "../services/publication-inherit";
import { loadShareAccess } from "../services/share-access";
import { rotateShare } from "../services/share-cascade";
import { type CreateShareBody, createShareRow } from "../services/share-create";
import type { SharePermission, ShareRow } from "../types";
import { rowToSharePublic } from "../types";

// ─── Owner: list / patch / rotate / delete generic ──────────────────
export const sharesRoot = new Hono<AppEnv>();
sharesRoot.use("*", requireSession);

sharesRoot.get("/", async (c) => {
  const owner = c.get("session").userId;
  const shares = await sharesRepo.listAllForOwnerWithTarget(c.env, owner);
  return jsonResponse({ shares });
});

interface UpdateShareBody {
  permission?: SharePermission;
  // `null` clears expiry, a number replaces it, `undefined` leaves alone.
  expiresAt?: number | null;
  // `null` clears the label, a string replaces it, `undefined` leaves alone.
  label?: string | null;
  allowDownload?: boolean;
}

sharesRoot.patch("/:token", async (c) => {
  const owner = c.get("session").userId;
  const token = c.req.param("token");
  const body = await parseJsonOrEmpty<UpdateShareBody>(c);

  const row = await sharesRepo.findByTokenForOwner(c.env, owner, token);
  if (!row) return errorResponse(404, "share not found");
  // Revoked shares cannot be edited (the row is tombstoned). Expired
  // shares CAN be edited — the common case is the user wanting to
  // extend the expiry on a link they're still using.
  if (row.revoked_at) return errorResponse(410, "share is revoked");
  // Visitor links are read-only in both editions. Reject legacy write requests
  // before mutating anything so a client cannot recreate an edit grant.
  if (body.permission === "write") return errorResponse(400, "shares are read-only");

  // Resolve the next state. Each field is independent: undefined
  // leaves it alone, a value replaces it, `null` is the explicit clear
  // for nullable fields.
  const nextAllowDownload =
    typeof body.allowDownload === "boolean" ? body.allowDownload : row.allow_download;

  let nextExpiresAt: number | null = row.expires_at;
  if (body.expiresAt === null) {
    nextExpiresAt = null;
  } else if (typeof body.expiresAt === "number" && Number.isFinite(body.expiresAt)) {
    nextExpiresAt = Number(body.expiresAt);
  }

  let nextLabel: string | null = row.label;
  if (body.label === null) {
    nextLabel = null;
  } else if (typeof body.label === "string") {
    const trimmed = body.label.slice(0, 200);
    nextLabel = trimmed.length > 0 ? trimmed : null;
  }

  await sharesRepo.update(c.env, owner, token, {
    permission: "read",
    allow_download: nextAllowDownload,
    expires_at: nextExpiresAt,
    label: nextLabel,
  });

  const updated: ShareRow = {
    ...row,
    permission: "read",
    allow_download: nextAllowDownload,
    expires_at: nextExpiresAt,
    label: nextLabel,
  };
  return jsonResponse(rowToSharePublic(updated));
});

sharesRoot.post("/:token/rotate", async (c) => {
  const owner = c.get("session").userId;
  const token = c.req.param("token");
  const row = await sharesRepo.findByTokenForOwner(c.env, owner, token);
  if (!row) return errorResponse(404, "share not found");
  // Revoked shares cannot be rotated (the row is tombstoned). Expired
  // shares CAN — rotating gives the user a fresh URL with the same
  // settings without forcing them to recreate the share from scratch.
  if (row.revoked_at) return errorResponse(410, "share is revoked");
  try {
    const fresh = await rotateShare(c.env, owner, row);
    return jsonResponse({
      old: { token: row.token },
      new: rowToSharePublic(fresh),
    });
  } catch {
    return errorResponse(409, "share could not be rotated");
  }
});

sharesRoot.delete("/:token", async (c) => {
  const owner = c.get("session").userId;
  const token = c.req.param("token");
  const ok = await sharesRepo.revoke(c.env, owner, token);
  if (!ok) return errorResponse(404, "share not found");
  return jsonResponse({ ok: true });
});

async function privateBlockedResponse(
  env: AppEnv["Bindings"],
  owner: string,
  targetType: "file" | "folder",
  targetId: string,
) {
  const state = await loadShareAccess(env, owner, targetType, targetId);
  if (!state)
    return errorResponse(404, targetType === "file" ? "file not found" : "folder not found");
  if (!state.canMakePrivate) {
    const published = await publishedCoveringFolderNames(env, owner, targetType, targetId);
    const names = [...published, ...state.inherited.map((g) => g.folderName)].join(", ");
    return jsonResponse(
      {
        error: `This item is still available through ${names || "a parent folder"}. Move it out of that folder to make it Private.`,
        inherited: state.inherited,
        access: state.access,
        canMakePrivate: false,
      },
      { status: 409 },
    );
  }
  if (targetType === "file") {
    if (await targetCoveredByPublishedFolder(env, owner, "file", targetId)) {
      const stateNow = await loadShareAccess(env, owner, targetType, targetId);
      const names = stateNow?.inherited.map((g) => g.folderName).join(", ") || "a parent folder";
      return jsonResponse(
        {
          error: `This item is still available through ${names}. Move it out of that folder to make it Private.`,
          inherited: stateNow?.inherited ?? [],
          access: stateNow?.access ?? "public",
          canMakePrivate: false,
        },
        { status: 409 },
      );
    }
    try {
      await makeNotePrivate(env, owner, targetId);
    } catch (error) {
      if (error instanceof PublicationError) return errorResponse(error.status, error.message);
      throw error;
    }
  } else {
    try {
      await makeFolderPrivate(env, owner, targetId);
    } catch (error) {
      if (error instanceof PublicationError) return errorResponse(error.status, error.message);
      throw error;
    }
  }
  return jsonResponse({ ok: true, access: "private" });
}

// ─── Nested under /api/files/:id ────────────────────────────────────
//
// Hono nested routers receive their parent path params via `c.req.param`,
// so `:id` resolves correctly here too.
export const fileSharesNested = new Hono<AppEnv>();
fileSharesNested.use("*", requireSession);

fileSharesNested.get("/", async (c) => {
  const owner = c.get("session").userId;
  const fileId = c.req.param("id");
  if (!fileId) return errorResponse(404, "file not found");
  const state = await loadShareAccess(c.env, owner, "file", fileId);
  if (!state) return errorResponse(404, "file not found");
  return jsonResponse(state);
});

fileSharesNested.post("/", async (c) => {
  const owner = c.get("session").userId;
  const fileId = c.req.param("id");
  if (!fileId) return errorResponse(404, "file not found");
  const row = await filesRepo.findById(c.env, owner, fileId);
  if (!row) return errorResponse(404, "file not found");
  const body = await parseJsonOrEmpty<CreateShareBody>(c);
  if (body.permission === "write") return errorResponse(400, "shares are read-only");
  const ancestorBlocked =
    "This item is still available through a parent folder. Move it out of that folder to share it.";
  try {
    const publication = await findPublication(c.env, owner, "file", fileId);
    // Inherited Public can return access "public" with no publication row for
    // this file, and a direct publication is not enough to make a file
    // shareable while a live published ancestor still grants Public access.
    // Refuse before issuing any token, and guard the switch commit.
    if (
      publication?.source === "inherited" ||
      (await targetCoveredByPublishedFolder(c.env, owner, "file", fileId))
    ) {
      return errorResponse(409, ancestorBlocked);
    }
    const created = publication
      ? await switchPublicToShare(c.env, owner, fileId, body)
      : await createShareRow(c.env, owner, "file", fileId, body);
    return jsonResponse(rowToSharePublic(created));
  } catch (error) {
    if (error instanceof PublicationError) return errorResponse(error.status, error.message);
    if (await targetCoveredByPublishedFolder(c.env, owner, "file", fileId)) {
      return errorResponse(409, ancestorBlocked);
    }
    const publication = await findPublication(c.env, owner, "file", fileId);
    if (publication) {
      try {
        const created = await switchPublicToShare(c.env, owner, fileId, body);
        return jsonResponse(rowToSharePublic(created));
      } catch (retryError) {
        if (retryError instanceof PublicationError) {
          return errorResponse(retryError.status, retryError.message);
        }
        throw retryError;
      }
    }
    throw error;
  }
});

fileSharesNested.delete("/", async (c) => {
  const owner = c.get("session").userId;
  const fileId = c.req.param("id");
  if (!fileId) return errorResponse(404, "file not found");
  return await privateBlockedResponse(c.env, owner, "file", fileId);
});

fileSharesNested.delete("/:token", async (c) => {
  const owner = c.get("session").userId;
  const fileId = c.req.param("id");
  const token = c.req.param("token");
  if (!fileId || !token) return errorResponse(404, "file not found");
  const row = await filesRepo.findById(c.env, owner, fileId);
  if (!row) return errorResponse(404, "file not found");
  const ok = await sharesRepo.revoke(c.env, owner, token);
  if (!ok) return errorResponse(404, "share not found");
  return jsonResponse({ ok: true });
});

// ─── Nested under /api/folders/:id ──────────────────────────────────
export const folderSharesNested = new Hono<AppEnv>();
folderSharesNested.use("*", requireSession);

folderSharesNested.get("/", async (c) => {
  const owner = c.get("session").userId;
  const folderId = c.req.param("id");
  if (!folderId) return errorResponse(404, "folder not found");
  const state = await loadShareAccess(c.env, owner, "folder", folderId);
  if (!state) return errorResponse(404, "folder not found");
  return jsonResponse(state);
});

folderSharesNested.post("/", async (c) => {
  const owner = c.get("session").userId;
  const folderId = c.req.param("id");
  if (!folderId) return errorResponse(404, "folder not found");
  if (!(await foldersRepo.existsForOwner(c.env, owner, folderId))) {
    return errorResponse(404, "folder not found");
  }
  const body = await parseJsonOrEmpty<CreateShareBody>(c);
  if (body.permission === "write") return errorResponse(400, "shares are read-only");
  try {
    const publication = await findPublication(c.env, owner, "folder", folderId);
    if (
      publication?.source === "inherited" ||
      (await targetCoveredByPublishedFolder(c.env, owner, "folder", folderId))
    ) {
      return errorResponse(
        409,
        "This folder is still available through a parent folder. Move it out of that folder to share it.",
      );
    }
    let created: ShareRow;
    if (publication) {
      const { switchFolderPublicToShare } = await import("../services/publication-folder");
      created = await switchFolderPublicToShare(c.env, owner, folderId, body);
    } else {
      created = await createShareRow(c.env, owner, "folder", folderId, body);
    }
    return jsonResponse(rowToSharePublic(created));
  } catch (error) {
    if (error instanceof PublicationError) return errorResponse(error.status, error.message);
    throw error;
  }
});

folderSharesNested.delete("/", async (c) => {
  const owner = c.get("session").userId;
  const folderId = c.req.param("id");
  if (!folderId) return errorResponse(404, "folder not found");
  return await privateBlockedResponse(c.env, owner, "folder", folderId);
});

folderSharesNested.delete("/:token", async (c) => {
  const owner = c.get("session").userId;
  const folderId = c.req.param("id");
  const token = c.req.param("token");
  if (!folderId || !token) return errorResponse(404, "folder not found");
  if (!(await foldersRepo.existsForOwner(c.env, owner, folderId))) {
    return errorResponse(404, "folder not found");
  }
  const ok = await sharesRepo.revoke(c.env, owner, token);
  if (!ok) return errorResponse(404, "share not found");
  return jsonResponse({ ok: true });
});
