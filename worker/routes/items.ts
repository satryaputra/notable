// Bulk item routes mounted at `/api/items`.
//
// Every endpoint takes `{ items: ItemRef[] }` (files and folders mixed),
// at most `MAX_BULK_ITEMS` refs (413 above that). Shared rules:
//   * Every ref must be owned by the caller — one unknown ref 404s the
//     whole request, and nothing is written.
//   * State is checked per endpoint: move/trash/star/duplicate require
//     live items, restore requires top-level Trash rows, purge requires
//     trashed rows. A ref in the wrong state is a 404 (from the caller's
//     point of view the item isn't where they think it is).
//   * move/trash/duplicate drop refs whose ancestor folder is also in the
//     batch — acting on the folder already covers them.
//   * Writes run as a single `db.batch` (one D1 transaction).

import { and, eq, isNull } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { getDb, t } from "../db/client";
import { inIds } from "../db/filters";
import * as foldersRepo from "../db/repos/folders";
import { MAX_DEPTH } from "../db/repos/folders";
import { newId } from "../lib/crypto";
import { checkFolderMove, dedupeByAncestor, type ItemRef, MAX_BULK_ITEMS } from "../lib/items";
import { errorResponse, jsonResponse } from "../lib/responses";
import { now } from "../lib/util";
import { requireSession } from "../middleware/auth";
import type { AppEnv } from "../middleware/types";
import { DuplicateError, duplicateItems } from "../services/duplicate";
import { PublicationError } from "../services/publication";
import { publicationStatement } from "../services/publication-batch";
import {
  allocateOwnerSlug,
  assertMoveEligible,
  assertRestoreEligible,
  hostedMode,
  listMoveShareConflicts,
  loadLiveSubtree,
  moveWouldWidenAccess,
  restoreWouldWidenAccess,
} from "../services/publication-inherit";
import { restoreWithInheritedAccess } from "../services/publication-restore";
import { purgeItems, trashItems } from "../services/trash";
import type { Env, FileRow, FolderRow, MovePreviousPublic } from "../types";

const r = new Hono<AppEnv>();

export interface MoveScopeRow {
  type: ItemRef["type"];
  id: string;
  parentId: string | null;
  name: string;
  updatedAt: number;
}

export interface MoveChainRow {
  id: string;
  parentId: string | null;
  name: string;
  publicationId: string | null;
  source: string | null;
  publicationUpdatedAt: number | null;
  allowDownload: number | null;
}

export interface MovePublicationRow {
  type: ItemRef["type"];
  id: string;
  publicationId: string;
  slug: string;
  source: "direct" | "inherited";
  allowDownload: number;
  updatedAt: number;
}

export interface MoveShareRow {
  type: ItemRef["type"];
  id: string;
  token: string;
  permission: "read" | "write";
  allowDownload: number;
  label: string | null;
  createdAt: number;
  expiresAt: number | null;
}

export interface MoveSnapshot {
  target: string | null;
  roots: ItemRef[];
  scope: MoveScopeRow[];
  chain: MoveChainRow[];
  publications: MovePublicationRow[];
  shares: MoveShareRow[];
  destinationShares: MoveShareRow[];
  confirmation: string;
}

export interface MoveInheritedPlan {
  type: ItemRef["type"];
  id: string;
  allowDownload: number;
  newPublication?: {
    publicationId: string;
    slug: string;
    reclaim: boolean;
  };
}

function stableMoveSnapshot(snapshot: Omit<MoveSnapshot, "confirmation">): string {
  return JSON.stringify(snapshot);
}

async function moveConfirmation(snapshot: Omit<MoveSnapshot, "confirmation">): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(stableMoveSnapshot(snapshot)),
  );
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function readMoveSnapshot(
  env: Env,
  owner: string,
  refs: ItemRef[],
  target: string | null,
): Promise<MoveSnapshot> {
  const roots = JSON.stringify(refs);
  const ts = now();
  const [scopeRows, chainRows] = await Promise.all([
    env.DB.prepare(
      `WITH RECURSIVE roots(type, id) AS (
         SELECT json_extract(value, '$.type'), json_extract(value, '$.id')
         FROM json_each(?)
       ),
       tree(id) AS (
         SELECT f.id FROM folders f JOIN roots r ON r.type = 'folder' AND r.id = f.id
         WHERE f.owner = ? AND f.deleted_at IS NULL
         UNION
         SELECT f.id FROM folders f JOIN tree t ON f.parent_id = t.id
         WHERE f.owner = ? AND f.deleted_at IS NULL
       ),
       scope(type, id, parent_id, name, updated_at) AS (
         SELECT 'folder', f.id, f.parent_id, f.name, f.updated_at
         FROM folders f
         WHERE f.owner = ? AND f.deleted_at IS NULL
           AND (f.id IN (SELECT id FROM tree)
             OR f.id IN (SELECT id FROM roots WHERE type = 'folder'))
         UNION ALL
         SELECT 'file', f.id, f.folder_id, f.name, f.updated_at
         FROM files f
         WHERE f.owner = ? AND f.deleted_at IS NULL
           AND (f.id IN (SELECT id FROM roots WHERE type = 'file')
             OR f.folder_id IN (SELECT id FROM tree))
       )
       SELECT type, id, parent_id AS parentId, name, updated_at AS updatedAt
       FROM scope ORDER BY type, id`,
    )
      .bind(roots, owner, owner, owner, owner)
      .all<MoveScopeRow>(),
    env.DB.prepare(
      `WITH RECURSIVE chain(id, parent_id, name, depth) AS (
         SELECT id, parent_id, name, 1 FROM folders
         WHERE owner = ? AND id = ? AND deleted_at IS NULL
         UNION ALL
         SELECT f.id, f.parent_id, f.name, c.depth + 1
         FROM folders f JOIN chain c ON f.id = c.parent_id
         WHERE f.owner = ? AND f.deleted_at IS NULL
       )
       SELECT c.id, c.parent_id AS parentId, c.name, p.id AS publicationId, p.source,
              p.updated_at AS publicationUpdatedAt, p.allow_download AS allowDownload
       FROM chain c LEFT JOIN hosted_publications p
         ON p.owner = ? AND p.target_type = 'folder' AND p.target_id = c.id
       ORDER BY c.depth`,
    )
      .bind(owner, target, owner, owner)
      .all<MoveChainRow>(),
  ]);
  const scope = scopeRows.results ?? [];
  const chain = chainRows.results ?? [];
  const scopeKeys = JSON.stringify(scope.map(({ type, id }) => ({ type, id })));
  const chainIds = JSON.stringify(chain.map(({ id }) => id));
  const [publicationRows, shareRows, destinationShareRows] = await Promise.all([
    env.DB.prepare(
      `SELECT p.target_type AS type, p.target_id AS id, p.id AS publicationId,
              p.slug, p.source, p.allow_download AS allowDownload,
              p.updated_at AS updatedAt
       FROM hosted_publications p
       WHERE p.owner = ? AND p.target_type || ':' || p.target_id IN (
         SELECT json_extract(value, '$.type') || ':' || json_extract(value, '$.id')
         FROM json_each(?)
       )
       ORDER BY p.target_type, p.target_id`,
    )
      .bind(owner, scopeKeys)
      .all<MovePublicationRow>(),
    env.DB.prepare(
      `SELECT s.target_type AS type, s.target_id AS id, s.token, s.permission,
              s.allow_download AS allowDownload, s.label, s.created_at AS createdAt,
              s.expires_at AS expiresAt
       FROM shares s
       WHERE s.owner = ? AND s.revoked_at IS NULL
         AND (s.expires_at IS NULL OR s.expires_at > ?)
         AND s.target_type || ':' || s.target_id IN (
           SELECT json_extract(value, '$.type') || ':' || json_extract(value, '$.id')
           FROM json_each(?)
         )
       ORDER BY s.target_type, s.target_id, s.token`,
    )
      .bind(owner, ts, scopeKeys)
      .all<MoveShareRow>(),
    env.DB.prepare(
      `SELECT s.target_type AS type, s.target_id AS id, s.token, s.permission,
              s.allow_download AS allowDownload, s.label, s.created_at AS createdAt,
              s.expires_at AS expiresAt
       FROM shares s
       WHERE s.owner = ? AND s.revoked_at IS NULL
         AND (s.expires_at IS NULL OR s.expires_at > ?)
         AND s.target_type = 'folder'
         AND s.target_id IN (SELECT value FROM json_each(?))
       ORDER BY s.target_id, s.token`,
    )
      .bind(owner, ts, chainIds)
      .all<MoveShareRow>(),
  ]);
  const state = {
    target,
    roots: [...refs].sort((a, b) => `${a.type}:${a.id}`.localeCompare(`${b.type}:${b.id}`)),
    scope,
    chain,
    publications: publicationRows.results ?? [],
    shares: shareRows.results ?? [],
    destinationShares: destinationShareRows.results ?? [],
  };
  return { ...state, confirmation: await moveConfirmation(state) };
}

/** Effective access granted by the destination's ancestry in the snapshot.
 *  Public wins over Share, matching visitor access resolution. */
export function destinationAccessSnapshot(snapshot: MoveSnapshot): {
  access: "private" | "share" | "public";
  grant: { folderId: string; folderName: string } | null;
  isPublic: boolean;
  isShared: boolean;
} {
  const shareIds = new Set(snapshot.destinationShares.map((row) => row.id));
  let shareGrant: { folderId: string; folderName: string } | null = null;
  for (const row of snapshot.chain) {
    if (row.source === "direct") {
      return {
        access: "public",
        grant: { folderId: row.id, folderName: row.name },
        isPublic: true,
        isShared: false,
      };
    }
    if (!shareGrant && shareIds.has(row.id)) {
      shareGrant = { folderId: row.id, folderName: row.name };
    }
  }
  return shareGrant
    ? { access: "share", grant: shareGrant, isPublic: false, isShared: true }
    : { access: "private", grant: null, isPublic: false, isShared: false };
}

/** Reject the whole move if any requested root vanished before the snapshot.
 *  `readMoveSnapshot` only returns live rows, so a missing root here would
 *  otherwise make the CAS compare two identical (incomplete) states. */
export function assertSnapshotRoots(
  refs: readonly ItemRef[],
  snapshot: MoveSnapshot,
): Response | null {
  const present = new Set(snapshot.scope.map((row) => `${row.type}:${row.id}`));
  for (const ref of refs) {
    if (!present.has(`${ref.type}:${ref.id}`)) {
      return errorResponse(404, `${ref.type} not found: ${ref.id}`);
    }
  }
  return null;
}

export async function planMoveInheritance(
  env: Env,
  owner: string,
  refs: ItemRef[],
  target: string | null,
  snapshot: MoveSnapshot,
): Promise<MoveInheritedPlan[]> {
  const scopeByKey = new Map(snapshot.scope.map((row) => [`${row.type}:${row.id}`, row] as const));
  const rootKeys = new Set(refs.map((ref) => `${ref.type}:${ref.id}`));
  const publications = new Map(
    snapshot.publications.map((row) => [`${row.type}:${row.id}`, row] as const),
  );
  const chainById = new Map(snapshot.chain.map((row) => [row.id, row] as const));
  // Walk the proposed tree: moved roots take `target` as their parent, so
  // their descendants inherit the destination's access and download policy
  // rather than the old parent's.
  const proposedParent = new Map<string, string | null>();
  for (const row of snapshot.scope) {
    if (row.type === "folder") proposedParent.set(row.id, row.parentId);
  }
  for (const row of snapshot.chain) proposedParent.set(row.id, row.parentId);
  for (const ref of refs) {
    if (ref.type === "folder") proposedParent.set(ref.id, target);
  }
  const desired: MoveInheritedPlan[] = [];
  for (const item of snapshot.scope) {
    if (publications.get(`${item.type}:${item.id}`)?.source === "direct") continue;
    let parentId = rootKeys.has(`${item.type}:${item.id}`) ? target : item.parentId;
    let grant: MoveChainRow | MovePublicationRow | undefined;
    const seen = new Set<string>();
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId);
      const parentPublication = publications.get(`folder:${parentId}`);
      if (parentPublication?.source === "direct") {
        grant = parentPublication;
        break;
      }
      const chainGrant = chainById.get(parentId);
      if (chainGrant?.source === "direct") {
        grant = chainGrant;
        break;
      }
      parentId = proposedParent.get(parentId) ?? null;
    }
    if (grant) {
      desired.push({
        type: item.type,
        id: item.id,
        allowDownload: grant.allowDownload ?? 1,
      });
    }
  }

  const missing = desired.filter((item) => !publications.has(`${item.type}:${item.id}`));
  if (!missing.length) return desired;

  const [liveRows, retiredRows] = await Promise.all([
    env.DB.prepare("SELECT slug FROM hosted_publications WHERE owner = ?")
      .bind(owner)
      .all<{ slug: string }>(),
    env.DB.prepare(
      `SELECT slug, target_type AS type, target_id AS id FROM hosted_retired_slugs
       WHERE owner = ? ORDER BY retired_at DESC`,
    )
      .bind(owner)
      .all<{ slug: string; type: ItemRef["type"]; id: string }>(),
  ]);
  const liveSlugs = new Set((liveRows.results ?? []).map((row) => row.slug));
  const taken = new Set([...liveSlugs, ...(retiredRows.results ?? []).map((row) => row.slug)]);
  for (const item of missing) {
    const scopeItem = scopeByKey.get(`${item.type}:${item.id}`);
    if (!scopeItem) continue;
    const retired = (retiredRows.results ?? []).find(
      (row) => row.type === item.type && row.id === item.id && !liveSlugs.has(row.slug),
    );
    const slug =
      retired?.slug ??
      (await allocateOwnerSlug(
        scopeItem.name,
        item.type === "folder" ? "folder" : "note",
        null,
        taken,
      ));
    taken.add(slug);
    item.newPublication = {
      publicationId: newId(),
      slug,
      reclaim: retired !== undefined,
    };
  }
  return desired;
}

export async function moveItemsBatch(
  env: Env,
  owner: string,
  refs: ItemRef[],
  target: string | null,
  confirmed: boolean,
  snapshot: MoveSnapshot,
  inheritedPlan: MoveInheritedPlan[],
  revokeShares: boolean,
  hosted: boolean,
): Promise<boolean> {
  const guardKey = `move:${newId()}`;
  const ts = now();
  const roots = JSON.stringify(refs);
  const expectedScope = JSON.stringify(snapshot.scope);
  const expectedChain = JSON.stringify(snapshot.chain);
  const expectedPublications = JSON.stringify(snapshot.publications);
  const expectedShares = JSON.stringify(snapshot.shares);
  const expectedDestinationShares = JSON.stringify(snapshot.destinationShares);
  const desired = JSON.stringify(inheritedPlan);
  const statement = (query: string, values: Record<string, string | number | null>) =>
    publicationStatement(env, query, values);
  const statements = [
    statement(
      `WITH RECURSIVE roots(type, id) AS (
         SELECT json_extract(value, '$.type'), json_extract(value, '$.id')
         FROM json_each(:roots)
       ),
       tree(id) AS (
         SELECT f.id FROM folders f JOIN roots r ON r.type = 'folder' AND r.id = f.id
         WHERE f.owner = :owner AND f.deleted_at IS NULL
         UNION
         SELECT f.id FROM folders f JOIN tree t ON f.parent_id = t.id
         WHERE f.owner = :owner AND f.deleted_at IS NULL
       ),
       scope(type, id, parent_id, name, updated_at) AS (
         SELECT 'folder', f.id, f.parent_id, f.name, f.updated_at
         FROM folders f
         WHERE f.owner = :owner AND f.deleted_at IS NULL AND f.id IN (SELECT id FROM tree)
         UNION ALL
         SELECT 'file', f.id, f.folder_id, f.name, f.updated_at
         FROM files f
         WHERE f.owner = :owner AND f.deleted_at IS NULL
           AND (f.id IN (SELECT id FROM roots WHERE type = 'file')
             OR f.folder_id IN (SELECT id FROM tree))
       ),
       chain(id, parent_id) AS (
         SELECT id, parent_id FROM folders
         WHERE owner = :owner AND id = :target AND deleted_at IS NULL
         UNION
         SELECT f.id, f.parent_id FROM folders f JOIN chain c ON f.id = c.parent_id
         WHERE f.owner = :owner AND f.deleted_at IS NULL
       ),
       publications(type, id, publication_id, slug, source, allow_download, updated_at) AS (
         SELECT p.target_type, p.target_id, p.id, p.slug, p.source, p.allow_download, p.updated_at
         FROM hosted_publications p JOIN scope s
           ON p.target_type = s.type AND p.target_id = s.id
         WHERE p.owner = :owner
       ),
       destination_publications(id, source, publication_id, updated_at, allow_download) AS (
         SELECT p.target_id, p.source, p.id, p.updated_at, p.allow_download
         FROM hosted_publications p JOIN chain c ON p.target_id = c.id
         WHERE p.owner = :owner AND p.target_type = 'folder'
       ),
       active_shares(type, id, token, permission, allow_download, label, created_at, expires_at) AS (
         SELECT s.target_type, s.target_id, s.token, s.permission, s.allow_download,
                s.label, s.created_at, s.expires_at
         FROM shares s JOIN scope x ON x.type = s.target_type AND x.id = s.target_id
         WHERE s.owner = :owner AND s.revoked_at IS NULL
           AND (s.expires_at IS NULL OR s.expires_at > :ts)
       ),
       active_destination_shares(type, id, token, permission, allow_download, label, created_at, expires_at) AS (
         SELECT s.target_type, s.target_id, s.token, s.permission, s.allow_download,
                s.label, s.created_at, s.expires_at
         FROM shares s JOIN chain c ON s.target_type = 'folder' AND s.target_id = c.id
         WHERE s.owner = :owner AND s.revoked_at IS NULL
           AND (s.expires_at IS NULL OR s.expires_at > :ts)
       )
       INSERT INTO hosted_rate_limits (key, window_start, count)
       SELECT :guard, :ts, 1
       WHERE (:target IS NULL OR EXISTS (
         SELECT 1 FROM folders WHERE owner = :owner AND id = :target AND deleted_at IS NULL
       ))
       AND (:hosted = 0 OR :confirmed = 1 OR (
         NOT EXISTS (SELECT 1 FROM destination_publications WHERE source = 'direct')
         AND NOT EXISTS (SELECT 1 FROM active_destination_shares)
       ))
       AND NOT EXISTS (
         SELECT type, id, parent_id, name, updated_at FROM scope
         EXCEPT
         SELECT json_extract(value, '$.type'), json_extract(value, '$.id'),
                json_extract(value, '$.parentId'), json_extract(value, '$.name'),
                json_extract(value, '$.updatedAt') FROM json_each(:expectedScope)
       )
       AND NOT EXISTS (
         SELECT json_extract(value, '$.type'), json_extract(value, '$.id'),
                json_extract(value, '$.parentId'), json_extract(value, '$.name'),
                json_extract(value, '$.updatedAt') FROM json_each(:expectedScope)
         EXCEPT
         SELECT type, id, parent_id, name, updated_at FROM scope
       )
       AND NOT EXISTS (
         SELECT c.id, c.parent_id, p.id, p.source, p.updated_at, p.allow_download
         FROM chain c LEFT JOIN hosted_publications p
           ON p.owner = :owner AND p.target_type = 'folder' AND p.target_id = c.id
         EXCEPT
         SELECT json_extract(value, '$.id'), json_extract(value, '$.parentId'),
                json_extract(value, '$.publicationId'), json_extract(value, '$.source'),
                json_extract(value, '$.publicationUpdatedAt'), json_extract(value, '$.allowDownload')
         FROM json_each(:expectedChain)
       )
       AND NOT EXISTS (
         SELECT json_extract(value, '$.id'), json_extract(value, '$.parentId'),
                json_extract(value, '$.publicationId'), json_extract(value, '$.source'),
                json_extract(value, '$.publicationUpdatedAt'), json_extract(value, '$.allowDownload')
         FROM json_each(:expectedChain)
         EXCEPT
         SELECT c.id, c.parent_id, p.id, p.source, p.updated_at, p.allow_download
         FROM chain c LEFT JOIN hosted_publications p
           ON p.owner = :owner AND p.target_type = 'folder' AND p.target_id = c.id
       )
       AND NOT EXISTS (
         SELECT type, id, publication_id, slug, source, allow_download, updated_at FROM publications
         EXCEPT
         SELECT json_extract(value, '$.type'), json_extract(value, '$.id'),
                json_extract(value, '$.publicationId'), json_extract(value, '$.slug'),
                json_extract(value, '$.source'), json_extract(value, '$.allowDownload'),
                json_extract(value, '$.updatedAt') FROM json_each(:expectedPublications)
       )
       AND NOT EXISTS (
         SELECT json_extract(value, '$.type'), json_extract(value, '$.id'),
                json_extract(value, '$.publicationId'), json_extract(value, '$.slug'),
                json_extract(value, '$.source'), json_extract(value, '$.allowDownload'),
                json_extract(value, '$.updatedAt') FROM json_each(:expectedPublications)
         EXCEPT
         SELECT type, id, publication_id, slug, source, allow_download, updated_at FROM publications
       )
       AND NOT EXISTS (
         SELECT type, id, token, permission, allow_download, label, created_at, expires_at
         FROM active_shares
         EXCEPT
         SELECT json_extract(value, '$.type'), json_extract(value, '$.id'),
                json_extract(value, '$.token'), json_extract(value, '$.permission'),
                json_extract(value, '$.allowDownload'), json_extract(value, '$.label'),
                json_extract(value, '$.createdAt'), json_extract(value, '$.expiresAt')
         FROM json_each(:expectedShares)
       )
       AND NOT EXISTS (
         SELECT json_extract(value, '$.type'), json_extract(value, '$.id'),
                json_extract(value, '$.token'), json_extract(value, '$.permission'),
                json_extract(value, '$.allowDownload'), json_extract(value, '$.label'),
                json_extract(value, '$.createdAt'), json_extract(value, '$.expiresAt')
         FROM json_each(:expectedShares)
         EXCEPT
         SELECT type, id, token, permission, allow_download, label, created_at, expires_at
         FROM active_shares
       )
       AND NOT EXISTS (
         SELECT type, id, token, permission, allow_download, label, created_at, expires_at
         FROM active_destination_shares
         EXCEPT
         SELECT json_extract(value, '$.type'), json_extract(value, '$.id'),
                json_extract(value, '$.token'), json_extract(value, '$.permission'),
                json_extract(value, '$.allowDownload'), json_extract(value, '$.label'),
                json_extract(value, '$.createdAt'), json_extract(value, '$.expiresAt')
         FROM json_each(:expectedDestinationShares)
       )
       AND NOT EXISTS (
         SELECT json_extract(value, '$.type'), json_extract(value, '$.id'),
                json_extract(value, '$.token'), json_extract(value, '$.permission'),
                json_extract(value, '$.allowDownload'), json_extract(value, '$.label'),
                json_extract(value, '$.createdAt'), json_extract(value, '$.expiresAt')
         FROM json_each(:expectedDestinationShares)
         EXCEPT
         SELECT type, id, token, permission, allow_download, label, created_at, expires_at
         FROM active_destination_shares
       )`,
      {
        roots,
        owner,
        target,
        guard: guardKey,
        ts,
        confirmed: confirmed ? 1 : 0,
        hosted: hosted ? 1 : 0,
        expectedScope,
        expectedChain,
        expectedPublications,
        expectedShares,
        expectedDestinationShares,
      },
    ),
    statement(
      `UPDATE files SET folder_id = :target, updated_at = :ts
       WHERE owner = :owner AND deleted_at IS NULL
         AND id IN (
           SELECT json_extract(value, '$.id') FROM json_each(:roots)
           WHERE json_extract(value, '$.type') = 'file'
         )
         AND EXISTS (SELECT 1 FROM hosted_rate_limits WHERE key = :guard)`,
      { target, ts, owner, roots, guard: guardKey },
    ),
    statement(
      `UPDATE folders SET parent_id = :target, updated_at = :ts
       WHERE owner = :owner AND deleted_at IS NULL
         AND id IN (
           SELECT json_extract(value, '$.id') FROM json_each(:roots)
           WHERE json_extract(value, '$.type') = 'folder'
         )
         AND EXISTS (SELECT 1 FROM hosted_rate_limits WHERE key = :guard)`,
      { target, ts, owner, roots, guard: guardKey },
    ),
    statement(
      `INSERT INTO hosted_retired_slugs (owner, slug, target_type, target_id, retired_at)
       SELECT p.owner, p.slug, p.target_type, p.target_id, :ts
       FROM hosted_publications p
       WHERE p.owner = :owner AND p.source = 'inherited'
         AND :hosted = 1
         AND p.target_type || ':' || p.target_id IN (
           SELECT json_extract(value, '$.type') || ':' || json_extract(value, '$.id')
           FROM json_each(:scope)
         )
         AND p.target_type || ':' || p.target_id NOT IN (
           SELECT json_extract(value, '$.type') || ':' || json_extract(value, '$.id')
           FROM json_each(:desired)
         )
         AND EXISTS (SELECT 1 FROM hosted_rate_limits WHERE key = :guard)
       ON CONFLICT(owner, slug) DO UPDATE SET retired_at = excluded.retired_at`,
      {
        owner,
        ts,
        hosted: hosted ? 1 : 0,
        scope: JSON.stringify(snapshot.scope.map(({ type, id }) => ({ type, id }))),
        desired,
        guard: guardKey,
      },
    ),
    statement(
      `DELETE FROM hosted_publications
       WHERE owner = :owner AND source = 'inherited'
         AND :hosted = 1
         AND target_type || ':' || target_id IN (
           SELECT json_extract(value, '$.type') || ':' || json_extract(value, '$.id')
           FROM json_each(:scope)
         )
         AND target_type || ':' || target_id NOT IN (
           SELECT json_extract(value, '$.type') || ':' || json_extract(value, '$.id')
           FROM json_each(:desired)
         )
         AND EXISTS (SELECT 1 FROM hosted_rate_limits WHERE key = :guard)`,
      {
        owner,
        hosted: hosted ? 1 : 0,
        scope: JSON.stringify(snapshot.scope.map(({ type, id }) => ({ type, id }))),
        desired,
        guard: guardKey,
      },
    ),
    statement(
      `DELETE FROM hosted_retired_slugs
       WHERE owner = :owner AND :hosted = 1 AND EXISTS (
         SELECT 1 FROM json_each(:desired) j
         WHERE json_extract(j.value, '$.newPublication.reclaim') = 1
           AND hosted_retired_slugs.slug = json_extract(j.value, '$.newPublication.slug')
           AND hosted_retired_slugs.target_type = json_extract(j.value, '$.type')
           AND hosted_retired_slugs.target_id = json_extract(j.value, '$.id')
       )
       AND EXISTS (SELECT 1 FROM hosted_rate_limits WHERE key = :guard)`,
      { owner, desired, guard: guardKey, hosted: hosted ? 1 : 0 },
    ),
    statement(
      `INSERT INTO hosted_publications (
         id, owner, target_type, target_id, slug, allow_download, source,
         public_pin, public_position, created_at, updated_at
       )
       SELECT json_extract(j.value, '$.newPublication.publicationId'), :owner,
              json_extract(j.value, '$.type'), json_extract(j.value, '$.id'),
              json_extract(j.value, '$.newPublication.slug'),
              json_extract(j.value, '$.allowDownload'), 'inherited', NULL, NULL, :ts, :ts
       FROM json_each(:desired) j
       WHERE json_extract(j.value, '$.newPublication.publicationId') IS NOT NULL
         AND :hosted = 1
         AND EXISTS (SELECT 1 FROM hosted_rate_limits WHERE key = :guard)`,
      { owner, desired, ts, guard: guardKey, hosted: hosted ? 1 : 0 },
    ),
    statement(
      `UPDATE hosted_publications
       SET allow_download = (
             SELECT json_extract(j.value, '$.allowDownload') FROM json_each(:desired) j
             WHERE json_extract(j.value, '$.type') = hosted_publications.target_type
               AND json_extract(j.value, '$.id') = hosted_publications.target_id
           ),
           updated_at = :ts
       WHERE owner = :owner AND source = 'inherited'
         AND :hosted = 1
         AND EXISTS (
           SELECT 1 FROM json_each(:desired) j
           WHERE json_extract(j.value, '$.type') = hosted_publications.target_type
             AND json_extract(j.value, '$.id') = hosted_publications.target_id
             AND json_extract(j.value, '$.allowDownload') <> hosted_publications.allow_download
         )
         AND EXISTS (SELECT 1 FROM hosted_rate_limits WHERE key = :guard)`,
      { owner, desired, ts, guard: guardKey, hosted: hosted ? 1 : 0 },
    ),
    ...(revokeShares
      ? [
          statement(
            `UPDATE shares SET revoked_at = :ts
             WHERE owner = :owner AND revoked_at IS NULL
               AND (expires_at IS NULL OR expires_at > :ts)
               AND token IN (
                 SELECT json_extract(value, '$.token') FROM json_each(:shares)
               )
               AND EXISTS (SELECT 1 FROM hosted_rate_limits WHERE key = :guard)`,
            { owner, ts, shares: expectedShares, guard: guardKey },
          ),
        ]
      : []),
    // Abort the D1 transaction by colliding with its own guard if a trigger
    // removed or redirected a root while applying the move.
    statement(
      `INSERT INTO hosted_rate_limits (key, window_start, count)
       SELECT key, window_start, count FROM hosted_rate_limits
       WHERE key = :guard AND EXISTS (
         SELECT 1 FROM json_each(:roots) r
         WHERE CASE json_extract(r.value, '$.type')
           WHEN 'file' THEN NOT EXISTS (
             SELECT 1 FROM files WHERE owner = :owner AND deleted_at IS NULL
               AND id = json_extract(r.value, '$.id') AND folder_id IS :target
           )
           ELSE NOT EXISTS (
             SELECT 1 FROM folders WHERE owner = :owner AND deleted_at IS NULL
               AND id = json_extract(r.value, '$.id') AND parent_id IS :target
           )
         END
       )`,
      { guard: guardKey, roots, owner, target },
    ),
    statement("DELETE FROM hosted_rate_limits WHERE key = :guard", { guard: guardKey }),
  ];
  const results = await env.DB.batch(statements);
  return (results[0]?.meta.changes ?? 0) === 1;
}

r.use("*", requireSession);

// ─── Body parsing ────────────────────────────────────────────────────
const itemRef = z.object({
  type: z.enum(["file", "folder"]),
  id: z.string().min(1).max(64),
});
const itemsBody = z.object({ items: z.array(itemRef).min(1) });
const folderTarget = z.string().min(1).max(64).nullable();

/** Parse + validate the body. The size cap is checked before the schema
 *  so an oversized batch is a clear 413 rather than a generic 400. */
async function parseBody<S extends z.ZodType>(
  req: Request,
  schema: S,
): Promise<z.infer<S> | Response> {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return errorResponse(400, "invalid JSON");
  }
  const items = (raw as { items?: unknown } | null)?.items;
  if (Array.isArray(items) && items.length > MAX_BULK_ITEMS) {
    return errorResponse(413, `at most ${MAX_BULK_ITEMS} items per request`);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    return errorResponse(400, `invalid body: ${where}${issue?.message ?? "invalid"}`);
  }
  return parsed.data;
}

// ─── Ref resolution ──────────────────────────────────────────────────
interface Resolved {
  files: Map<string, FileRow>;
  folders: Map<string, FolderRow>;
}

type RefState = "live" | "trashed" | "trash-top";

// Load every referenced row owned by `owner` (trashed included) and
// check each is in `state`. Returns a 404 Response if any ref is missing,
// foreign, or in the wrong state.
async function resolveRefs(
  env: Env,
  owner: string,
  refs: readonly ItemRef[],
  state: RefState,
): Promise<Resolved | Response> {
  const db = getDb(env);
  const fileIds = refs.filter((x) => x.type === "file").map((x) => x.id);
  const folderIds = refs.filter((x) => x.type === "folder").map((x) => x.id);
  const [fileRows, folderRows] = await Promise.all([
    fileIds.length > 0
      ? db
          .select()
          .from(t.files)
          .where(and(eq(t.files.owner, owner), inIds(t.files.id, fileIds)))
          .all()
      : Promise.resolve([] as FileRow[]),
    folderIds.length > 0
      ? db
          .select()
          .from(t.folders)
          .where(and(eq(t.folders.owner, owner), inIds(t.folders.id, folderIds)))
          .all()
      : Promise.resolve([] as FolderRow[]),
  ]);
  const files = new Map(fileRows.map((x) => [x.id, x]));
  const folders = new Map(folderRows.map((x) => [x.id, x]));
  const ok = (row: { deleted_at: number | null; trashed_via: string | null } | undefined) => {
    if (!row) return false;
    if (state === "live") return row.deleted_at === null;
    if (state === "trashed") return row.deleted_at !== null;
    return row.deleted_at !== null && row.trashed_via === null;
  };
  for (const ref of refs) {
    const row = ref.type === "file" ? files.get(ref.id) : folders.get(ref.id);
    if (!ok(row)) {
      return errorResponse(404, `${ref.type} not found: ${ref.id}`);
    }
  }
  return { files, folders };
}

async function dedupe(
  env: Env,
  owner: string,
  refs: readonly ItemRef[],
  resolved: Resolved,
  parentOf?: Map<string, string | null>,
): Promise<ItemRef[]> {
  const parents = parentOf ?? (await foldersRepo.liveParentMap(env, owner));
  const fileFolder = new Map([...resolved.files.values()].map((f) => [f.id, f.folder_id]));
  return dedupeByAncestor(refs, parents, fileFolder);
}

// Target folder must be a live folder of the caller (`null` = root).
async function checkTarget(env: Env, owner: string, target: string | null): Promise<boolean> {
  return target === null || (await foldersRepo.existsForOwner(env, owner, target));
}

// ─── POST /api/items/move ────────────────────────────────────────────
const moveBody = itemsBody.extend({
  targetFolderId: folderTarget,
  confirm: z.boolean().optional(),
  confirmConflicts: z.boolean().optional(),
  confirmedConflictIds: z.array(z.string().min(1).max(72)).optional(),
  confirmation: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});

r.post("/move/preview", async (c) => {
  const owner = c.get("session").userId;
  const body = await parseBody(c.req.raw, itemsBody.extend({ targetFolderId: folderTarget }));
  if (body instanceof Response) return body;
  if (!(await checkTarget(c.env, owner, body.targetFolderId))) {
    return errorResponse(404, "target folder not found");
  }

  const resolved = await resolveRefs(c.env, owner, body.items, "live");
  if (resolved instanceof Response) return resolved;
  const parentOf = await foldersRepo.liveParentMap(c.env, owner);
  const refs = await dedupe(c.env, owner, body.items, resolved, parentOf);
  const snapshot = await readMoveSnapshot(c.env, owner, refs, body.targetFolderId);
  const missing = assertSnapshotRoots(refs, snapshot);
  if (missing) return missing;
  for (const ref of refs) {
    if (ref.type !== "folder") continue;
    const problem = checkFolderMove(parentOf, ref.id, body.targetFolderId, MAX_DEPTH);
    if (problem === "cycle") {
      return errorResponse(409, "cannot move a folder into itself or its own subfolder");
    }
    if (problem === "depth") return errorResponse(400, `max nesting depth is ${MAX_DEPTH}`);
  }

  try {
    await assertMoveEligible(c.env, owner, refs, body.targetFolderId);
  } catch (error) {
    if (error instanceof PublicationError) return errorResponse(error.status, error.message);
    throw error;
  }

  const items = refs.map((ref) => ({
    ...ref,
    name:
      ref.type === "file"
        ? (resolved.files.get(ref.id)?.name ?? "File")
        : (resolved.folders.get(ref.id)?.name ?? "Folder"),
  }));
  const descendants: Array<{ type: "file" | "folder"; id: string; name: string }> = [];
  for (const ref of refs.filter((item) => item.type === "folder")) {
    const subtree = await loadLiveSubtree(c.env, owner, ref.id);
    descendants.push(
      ...subtree.folders
        .filter((folder) => folder.id !== ref.id)
        .map((folder) => ({ type: "folder" as const, id: folder.id, name: folder.name })),
      ...subtree.files.map((file) => ({ type: "file" as const, id: file.id, name: file.name })),
    );
  }
  const destination = hostedMode(c.env)
    ? destinationAccessSnapshot(snapshot)
    : { access: "private" as const, grant: null, isPublic: false, isShared: false };
  const accessWillIncrease = await moveWouldWidenAccess(c.env, owner, refs, body.targetFolderId);
  const conflicts = destination.isPublic ? await listMoveShareConflicts(c.env, owner, refs) : [];
  return jsonResponse({
    destinationAccess: destination.access,
    destinationGrant: destination.grant,
    requiresConfirmation: destination.access !== "private",
    accessWillIncrease,
    searchIndexingRisk: destination.isPublic,
    items,
    descendants,
    descendantFiles: descendants.filter((item) => item.type === "file").length,
    descendantFolders: descendants.filter((item) => item.type === "folder").length,
    conflicts,
    confirmation: snapshot.confirmation,
  });
});

r.post("/move", async (c) => {
  const owner = c.get("session").userId;
  const body = await parseBody(c.req.raw, moveBody);
  if (body instanceof Response) return body;
  const target = body.targetFolderId;

  const resolved = await resolveRefs(c.env, owner, body.items, "live");
  if (resolved instanceof Response) return resolved;
  if (!(await checkTarget(c.env, owner, target))) {
    return errorResponse(404, "target folder not found");
  }

  const parentOf = await foldersRepo.liveParentMap(c.env, owner);
  const refs = await dedupe(c.env, owner, body.items, resolved, parentOf);

  // Same cycle/depth rules as `PATCH /api/folders/:id`; a cycle is a
  // conflict with the current tree, hence 409 here.
  for (const ref of refs) {
    if (ref.type !== "folder") continue;
    const problem = checkFolderMove(parentOf, ref.id, target, MAX_DEPTH);
    if (problem === "cycle") {
      return errorResponse(409, "cannot move a folder into itself or its own subfolder");
    }
    if (problem === "depth") return errorResponse(400, `max nesting depth is ${MAX_DEPTH}`);
  }

  const snapshot = await readMoveSnapshot(c.env, owner, refs, target);
  const missing = assertSnapshotRoots(refs, snapshot);
  if (missing) return missing;
  const currentParents = new Map<string, string | null>();
  for (const folder of snapshot.scope.filter((item) => item.type === "folder")) {
    currentParents.set(folder.id, folder.parentId);
  }
  for (const folder of snapshot.chain) currentParents.set(folder.id, folder.parentId);
  for (const ref of refs) {
    if (ref.type !== "folder") continue;
    const problem = checkFolderMove(currentParents, ref.id, target, MAX_DEPTH);
    if (problem === "cycle") {
      return errorResponse(409, "cannot move a folder into itself or its own subfolder");
    }
    if (problem === "depth") return errorResponse(400, `max nesting depth is ${MAX_DEPTH}`);
  }
  const isHosted = hostedMode(c.env);
  const destination = isHosted
    ? destinationAccessSnapshot(snapshot)
    : { access: "private" as const, grant: null, isPublic: false, isShared: false };
  const destinationExposes = destination.access !== "private";
  if (destinationExposes) {
    try {
      await assertMoveEligible(c.env, owner, refs, target);
    } catch (error) {
      if (error instanceof PublicationError) return errorResponse(error.status, error.message);
      throw error;
    }
  }
  if (destinationExposes && body.confirm !== true) {
    return errorResponse(
      409,
      destination.isPublic
        ? "Confirm moving these items into a folder that grants public access."
        : "Confirm moving these items into a folder that grants Share access.",
    );
  }
  const conflicts = destination.isPublic ? await listMoveShareConflicts(c.env, owner, refs) : [];
  const currentConflictIds = conflicts
    .map((conflict) => `${conflict.targetType}:${conflict.targetId}`)
    .sort();
  const confirmedConflictIds = [...(body.confirmedConflictIds ?? [])].sort();
  if (
    conflicts.length > 0 &&
    (body.confirmConflicts !== true ||
      currentConflictIds.length !== confirmedConflictIds.length ||
      currentConflictIds.some((id, index) => id !== confirmedConflictIds[index]))
  ) {
    return errorResponse(409, "Confirm which existing Share links will be revoked by this move.");
  }

  if (
    (destinationExposes && body.confirmation === undefined) ||
    (body.confirmation !== undefined && body.confirmation !== snapshot.confirmation)
  ) {
    return errorResponse(
      409,
      "The reviewed move changed; preview the current destination and affected items again.",
    );
  }

  const previous: MovePreviousPublic[] = refs.map((ref) => ({
    type: ref.type,
    id: ref.id,
    parentId:
      snapshot.scope.find((item) => item.type === ref.type && item.id === ref.id)?.parentId ?? null,
  }));

  const inheritedPlan = isHosted
    ? await planMoveInheritance(c.env, owner, refs, target, snapshot)
    : [];
  if (
    !(await moveItemsBatch(
      c.env,
      owner,
      refs,
      target,
      body.confirm === true,
      snapshot,
      inheritedPlan,
      destination.isPublic,
      isHosted,
    ))
  ) {
    return errorResponse(409, "The destination or affected items changed; review the move again.");
  }
  return jsonResponse({ previous });
});

// ─── POST /api/items/trash ───────────────────────────────────────────
r.post("/trash", async (c) => {
  const owner = c.get("session").userId;
  const body = await parseBody(c.req.raw, itemsBody);
  if (body instanceof Response) return body;
  const resolved = await resolveRefs(c.env, owner, body.items, "live");
  if (resolved instanceof Response) return resolved;
  const refs = await dedupe(c.env, owner, body.items, resolved);
  await trashItems(c.env, owner, refs);
  // Only the top-level refs: restoring them brings the rest back, which
  // is exactly what the client's undo needs.
  return jsonResponse({ trashed: refs });
});

// ─── POST /api/items/restore ─────────────────────────────────────────
r.post("/restore", async (c) => {
  const owner = c.get("session").userId;
  const body = await parseBody(c.req.raw, itemsBody.extend({ confirm: z.boolean().optional() }));
  if (body instanceof Response) return body;
  const resolved = await resolveRefs(c.env, owner, body.items, "trash-top");
  if (resolved instanceof Response) return resolved;
  const refs = uniqueRefs(body.items);
  const parents = new Map<string, string | null>();
  for (const ref of refs) {
    parents.set(
      ref.id,
      ref.type === "file"
        ? (resolved.files.get(ref.id)?.folder_id ?? null)
        : (resolved.folders.get(ref.id)?.parent_id ?? null),
    );
  }
  try {
    await assertRestoreEligible(c.env, owner, refs, resolved.files, parents);
    const outcome = await restoreWithInheritedAccess(
      c.env,
      owner,
      refs,
      parents,
      body.confirm === true,
      () => restoreWouldWidenAccess(c.env, owner, refs, parents),
    );
    if (outcome.status === "confirmation-required") {
      const hasConflicts = outcome.conflicts.length > 0;
      return jsonResponse(
        {
          code: "PUBLICATION_EXPOSURE_CONFIRMATION_REQUIRED",
          error: hasConflicts
            ? "Confirm that restoring these items will make them public and withdraw conflicting direct links."
            : "Confirm that restoring these items will make them public through the destination folder.",
          conflicts: outcome.conflicts,
        },
        { status: 409 },
      );
    }
    return jsonResponse({ restored: outcome.restored });
  } catch (error) {
    if (error instanceof PublicationError) return errorResponse(error.status, error.message);
    throw error;
  }
});

// ─── POST /api/items/purge ───────────────────────────────────────────
r.post("/purge", async (c) => {
  const owner = c.get("session").userId;
  const body = await parseBody(c.req.raw, itemsBody);
  if (body instanceof Response) return body;
  const resolved = await resolveRefs(c.env, owner, body.items, "trashed");
  if (resolved instanceof Response) return resolved;
  await purgeItems(c.env, owner, uniqueRefs(body.items));
  return jsonResponse({ ok: true });
});

// ─── POST /api/items/star ────────────────────────────────────────────
const starBody = itemsBody.extend({ starred: z.boolean() });

r.post("/star", async (c) => {
  const owner = c.get("session").userId;
  const body = await parseBody(c.req.raw, starBody);
  if (body instanceof Response) return body;
  const resolved = await resolveRefs(c.env, owner, body.items, "live");
  if (resolved instanceof Response) return resolved;

  const fileIds = body.items.filter((x) => x.type === "file").map((x) => x.id);
  const folderIds = body.items.filter((x) => x.type === "folder").map((x) => x.id);
  const db = getDb(c.env);
  if (body.starred) {
    // Already-starred items keep their original `starred_at`, so
    // re-starring doesn't reshuffle the Starred list.
    const ts = now();
    await db.batch([
      db
        .update(t.files)
        .set({ starred_at: ts })
        .where(
          and(eq(t.files.owner, owner), isNull(t.files.starred_at), inIds(t.files.id, fileIds)),
        ),
      db
        .update(t.folders)
        .set({ starred_at: ts })
        .where(
          and(
            eq(t.folders.owner, owner),
            isNull(t.folders.starred_at),
            inIds(t.folders.id, folderIds),
          ),
        ),
    ]);
  } else {
    await db.batch([
      db
        .update(t.files)
        .set({ starred_at: null })
        .where(and(eq(t.files.owner, owner), inIds(t.files.id, fileIds))),
      db
        .update(t.folders)
        .set({ starred_at: null })
        .where(and(eq(t.folders.owner, owner), inIds(t.folders.id, folderIds))),
    ]);
  }
  return jsonResponse({ ok: true });
});

// ─── POST /api/items/duplicate ───────────────────────────────────────
// `targetFolderId` omitted → next to each original; `null` → root.
const duplicateBody = itemsBody.extend({ targetFolderId: folderTarget.optional() });

r.post("/duplicate", async (c) => {
  const owner = c.get("session").userId;
  const body = await parseBody(c.req.raw, duplicateBody);
  if (body instanceof Response) return body;
  const resolved = await resolveRefs(c.env, owner, body.items, "live");
  if (resolved instanceof Response) return resolved;
  const target = body.targetFolderId;
  if (target !== undefined && !(await checkTarget(c.env, owner, target))) {
    return errorResponse(404, "target folder not found");
  }
  const refs = await dedupe(c.env, owner, body.items, resolved);
  try {
    const result = await duplicateItems(c.env, owner, refs, resolved.files, target);
    return jsonResponse(result);
  } catch (e) {
    if (e instanceof DuplicateError) return errorResponse(e.status, e.message);
    throw e;
  }
});

function uniqueRefs(refs: readonly ItemRef[]): ItemRef[] {
  const seen = new Set<string>();
  return refs.filter((x) => {
    const key = `${x.type}:${x.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export default r;
