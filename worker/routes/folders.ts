// Owner-side folder routes mounted at `/api/folders`.
//
// Folder shares (`/api/folders/:id/shares`) are mounted from the shares
// route module — see `worker/routes/shares.ts`.

import { Hono } from "hono";
import * as foldersRepo from "../db/repos/folders";
import { MAX_DEPTH } from "../db/repos/folders";
import * as sharesRepo from "../db/repos/shares";
import * as tagsRepo from "../db/repos/tags";
import { newId } from "../lib/crypto";
import { parseFolderMeta } from "../lib/folder-meta";
import { checkFolderMove } from "../lib/items";
import { errorResponse, jsonResponse } from "../lib/responses";
import { now } from "../lib/util";
import { requireSession } from "../middleware/auth";
import { parseJson } from "../middleware/body";
import type { AppEnv } from "../middleware/types";
import { PublicationError } from "../services/publication";
import {
  applyMoveInheritance,
  hostedMode,
  inheritNewTarget,
  loadEffectiveVisibility,
} from "../services/publication-inherit";
import { withQuota } from "../services/quota";
import { purgeItems, trashItems } from "../services/trash";
import type { FolderMeta, FolderRow } from "../types";
import { rowToFolderMeta } from "../types";

const r = new Hono<AppEnv>();

r.use("*", requireSession);

// ─── List ────────────────────────────────────────────────────────────
r.get("/", async (c) => {
  const owner = c.get("session").userId;
  const folderRows = await foldersRepo.listForOwner(c.env, owner);
  const aggregates = await foldersRepo.loadListAggregates(c.env, owner);
  const shareMap = await sharesRepo.countActiveByTarget(
    c.env,
    owner,
    "folder",
    folderRows.map((f) => f.id),
  );
  const visibilityMap = await loadEffectiveVisibility(
    c.env,
    owner,
    folderRows.map((folder) => ({
      type: "folder",
      id: folder.id,
      parentId: folder.parent_id,
    })),
    folderRows,
  );

  const out: FolderMeta[] = folderRows.map((f) =>
    rowToFolderMeta(f, {
      tags: aggregates.tagsByFolder.get(f.id) ?? [],
      ...visibilityMap.get(`folder:${f.id}`),
      fileCount: aggregates.fileCounts.get(f.id) ?? 0,
      subfolderCount: aggregates.subfolderCounts.get(f.id) ?? 0,
      previews: aggregates.previewsByFolder.get(f.id) ?? [],
      activeShareCount: shareMap.get(f.id) ?? 0,
    }),
  );
  return jsonResponse({ folders: out });
});

// ─── Create ──────────────────────────────────────────────────────────
interface CreateFolderBody {
  name?: string;
  parentId?: string | null;
  tags?: string[];
  icon?: string | null;
  color?: string | null;
  description?: string | null;
  status?: string | null;
}

r.post("/", async (c) => {
  const owner = c.get("session").userId;
  const body = await parseJson<CreateFolderBody>(c);
  if (body instanceof Response) return body;

  const name = (body.name ?? "").trim().slice(0, 200);
  if (!name) return errorResponse(400, "name required");
  const parentId = body.parentId ?? null;
  if (parentId !== null) {
    const parent = await foldersRepo.findById(c.env, owner, parentId);
    if (!parent) return errorResponse(404, "parent folder not found");
    const depth = await foldersRepo.depthOf(c.env, owner, parentId);
    if (depth >= MAX_DEPTH) return errorResponse(400, `max nesting depth is ${MAX_DEPTH}`);
  }

  const meta = parseFolderMeta(body);
  if (typeof meta === "string") return errorResponse(400, meta);

  const id = newId();
  const ts = now();
  const row: FolderRow = {
    id,
    owner,
    parent_id: parentId,
    name,
    created_at: ts,
    updated_at: ts,
    deleted_at: null,
    trashed_via: null,
    starred_at: null,
    icon: meta.icon ?? null,
    color: meta.color ?? null,
    description: meta.description ?? null,
    status: meta.status ?? null,
    pinned_at: meta.pinned_at ?? null,
  };
  await withQuota(c.env, owner, { folders: 1 }, async () => {
    await foldersRepo.insert(c.env, row);
  });
  try {
    await inheritNewTarget(c.env, owner, "folder", id);
    const tags = Array.isArray(body.tags)
      ? await tagsRepo.replaceForEntity(c.env, owner, "folder", id, body.tags)
      : [];
    const visibilityMap = await loadEffectiveVisibility(c.env, owner, [
      { type: "folder", id, parentId },
    ]);
    return jsonResponse(
      rowToFolderMeta(row, {
        tags,
        ...visibilityMap.get(`folder:${id}`),
        fileCount: 0,
        subfolderCount: 0,
      }),
    );
  } catch (error) {
    try {
      await trashItems(c.env, owner, [{ type: "folder", id }]);
      await purgeItems(c.env, owner, [{ type: "folder", id }]);
    } catch (rollbackError) {
      throw new AggregateError(
        [error, rollbackError],
        "Folder creation failed to inherit publication and could not be rolled back.",
      );
    }
    if (error instanceof PublicationError) return errorResponse(error.status, error.message);
    throw error;
  }
});

// ─── Patch (rename / move / retag / project metadata) ───────────────────────────────────
interface PatchFolderBody {
  name?: string;
  parentId?: string | null;
  confirm?: boolean;
  tags?: string[];
  icon?: string | null;
  color?: string | null;
  description?: string | null;
  status?: string | null;
  pinnedAt?: number | null;
}

r.patch("/:id", async (c) => {
  const owner = c.get("session").userId;
  const id = c.req.param("id");
  const folder = await foldersRepo.findById(c.env, owner, id);
  if (!folder) return errorResponse(404, "folder not found");

  const body = await parseJson<PatchFolderBody>(c);
  if (body instanceof Response) return body;

  const meta = parseFolderMeta(body);
  if (typeof meta === "string") return errorResponse(400, meta);

  let nextName = folder.name;
  let nextParent: string | null = folder.parent_id;
  let moving = false;

  if (body.name !== undefined) {
    const trimmed = body.name.trim().slice(0, 200);
    if (!trimmed) return errorResponse(400, "name required");
    nextName = trimmed;
  }

  if (body.parentId !== undefined && body.parentId !== folder.parent_id) {
    moving = true;
    if (hostedMode(c.env)) {
      return errorResponse(
        409,
        "Use the safe move preview and commit endpoints to move hosted content.",
      );
    }
    const newParent = body.parentId;
    if (newParent === id) return errorResponse(400, "cannot nest a folder under itself");
    if (newParent !== null) {
      const target = await foldersRepo.findById(c.env, owner, newParent);
      if (!target) return errorResponse(404, "parent folder not found");
      // Cycle + depth checks, shared with `POST /api/items/move` (which
      // answers a cycle with 409; this endpoint keeps its historical 400).
      const parentOf = await foldersRepo.liveParentMap(c.env, owner);
      const problem = checkFolderMove(parentOf, id, newParent, MAX_DEPTH);
      if (problem === "cycle") {
        return errorResponse(400, "cannot move a folder into its own descendant");
      }
      if (problem === "depth") {
        return errorResponse(400, `max nesting depth is ${MAX_DEPTH}`);
      }
    }
    nextParent = newParent;
  }

  const ts = now();
  // Omit an unchanged parent_id: a rename-only PATCH must never write back
  // the previously read parent and undo a concurrent safe move.
  await foldersRepo.update(c.env, owner, id, {
    name: nextName,
    updated_at: ts,
    ...meta,
    ...(moving ? { parent_id: nextParent } : {}),
  });
  if (moving) {
    try {
      await applyMoveInheritance(c.env, owner, [{ type: "folder", id }]);
    } catch (error) {
      try {
        await c.env.DB.prepare(
          `UPDATE folders SET parent_id = ?, updated_at = ?
           WHERE owner = ? AND id = ? AND parent_id IS ? AND deleted_at IS NULL`,
        )
          .bind(folder.parent_id, now(), owner, id, nextParent)
          .run();
        await applyMoveInheritance(c.env, owner, [{ type: "folder", id }]);
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          "Folder move publication failed and could not be rolled back.",
        );
      }
      if (error instanceof PublicationError) return errorResponse(error.status, error.message);
      throw error;
    }
  }

  let tags = await tagsRepo.listForEntity(c.env, "folder", id);
  if (Array.isArray(body.tags)) {
    tags = await tagsRepo.replaceForEntity(c.env, owner, "folder", id, body.tags);
  }

  const counts = await foldersRepo.childCounts(c.env, owner, id);
  const updated: FolderRow = (await foldersRepo.findById(c.env, owner, id)) ?? {
    ...folder,
    name: nextName,
    parent_id: nextParent,
    updated_at: ts,
    ...meta,
  };
  const visibilityMap = await loadEffectiveVisibility(c.env, owner, [
    { type: "folder", id, parentId: updated.parent_id },
  ]);
  return jsonResponse(
    rowToFolderMeta(updated, {
      tags,
      ...visibilityMap.get(`folder:${id}`),
      fileCount: counts.fileCount,
      subfolderCount: counts.subfolderCount,
    }),
  );
});

// ─── Delete (→ Trash) ────────────────────────────────────────────────
// Kept for compatibility; now a soft delete of the whole subtree (it
// used to hard-delete the folder and promote its children). Permanent
// deletion goes through Trash (`/api/items/purge`, `/api/trash`).
r.delete("/:id", async (c) => {
  const owner = c.get("session").userId;
  const id = c.req.param("id");
  const folder = await foldersRepo.findById(c.env, owner, id);
  if (!folder) return errorResponse(404, "folder not found");
  await trashItems(c.env, owner, [{ type: "folder", id }]);
  return jsonResponse({ ok: true });
});

export default r;
