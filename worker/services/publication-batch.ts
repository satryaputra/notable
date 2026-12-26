// Atomic SQL batches for folder publication and inherited descendants.

import { newId } from "../lib/crypto";
import { now } from "../lib/util";
import type { Env, ShareTargetType } from "../types";

type Params = Record<string, string | number | null>;

export function publicationStatement(env: Env, query: string, params: Params): D1PreparedStatement {
  const binds: Array<string | number | null> = [];
  const sql = query.replace(/:([a-zA-Z][a-zA-Z0-9_]*)/g, (_, name: string) => {
    if (!(name in params)) throw new Error(`Missing SQL parameter ${name}`);
    binds.push(params[name] ?? null);
    return "?";
  });
  return env.DB.prepare(sql).bind(...binds);
}

export const TREE_CTE = `tree(id) AS (
  SELECT id FROM folders WHERE id = :folder AND owner = :owner AND deleted_at IS NULL
  UNION
  SELECT f.id FROM folders f JOIN tree ON f.parent_id = tree.id
  WHERE f.owner = :owner AND f.deleted_at IS NULL
)`;

const COVERED_CTE = `covered(id) AS (
  SELECT f.id FROM folders f
  JOIN hosted_publications p
    ON p.owner = f.owner AND p.target_type = 'folder'
   AND p.target_id = f.id AND p.source = 'direct'
  WHERE f.owner = :owner AND f.deleted_at IS NULL
  UNION
  SELECT f.id FROM folders f JOIN covered ON f.parent_id = covered.id
  WHERE f.owner = :owner AND f.deleted_at IS NULL
)`;

const ANCESTORS_CTE = `ancestors(id, parent_id) AS (
  SELECT parent.id, parent.parent_id
  FROM folders child
  JOIN folders parent ON parent.id = child.parent_id AND parent.owner = child.owner
  WHERE child.id = :folder AND child.owner = :owner AND parent.deleted_at IS NULL
  UNION
  SELECT f.id, f.parent_id FROM folders f
  JOIN ancestors ON f.id = ancestors.parent_id
  WHERE f.owner = :owner AND f.deleted_at IS NULL
)`;

const FILE_ANCESTORS_CTE = `ancestors(id, parent_id) AS (
  SELECT parent.id, parent.parent_id
  FROM files child
  JOIN folders parent ON parent.id = child.folder_id AND parent.owner = child.owner
  WHERE child.id = :file AND child.owner = :owner AND parent.deleted_at IS NULL
  UNION
  SELECT f.id, f.parent_id FROM folders f
  JOIN ancestors ON f.id = ancestors.parent_id
  WHERE f.owner = :owner AND f.deleted_at IS NULL
)`;

const PARENT_PUBLIC = `EXISTS (
  SELECT 1 FROM ancestors a
  JOIN hosted_publications p
    ON p.owner = :owner AND p.target_type = 'folder'
   AND p.target_id = a.id AND p.source = 'direct'
)`;

/** Whether any live ancestor folder directly grants Public access to a Note. */
export function fileParentPublicStatement(
  env: Env,
  owner: string,
  fileId: string,
): D1PreparedStatement {
  return publicationStatement(
    env,
    `WITH RECURSIVE ${FILE_ANCESTORS_CTE}
     SELECT ${PARENT_PUBLIC} AS blocked`,
    { owner, file: fileId },
  );
}

export function abortWhen(
  env: Env,
  owner: string,
  condition: string,
  params: Params = {},
  cte = "",
): D1PreparedStatement {
  return publicationStatement(
    env,
    `${cte ? `WITH RECURSIVE ${cte}` : ""}
     INSERT INTO hosted_publications (
       id, owner, target_type, target_id, slug, allow_download, source,
       public_pin, public_position, created_at, updated_at
     )
     SELECT NULL, :owner, 'folder', '', '', 1, 'direct', NULL, NULL, 0, 0
     WHERE ${condition}`,
    { ...params, owner },
  );
}

export interface PlannedPublication {
  id: string;
  type: ShareTargetType;
  target: string;
  slug: string;
  download: number;
  source: "direct" | "inherited";
  reclaim: number;
}

export function plannedPublicationStatements(
  env: Env,
  owner: string,
  plan: PlannedPublication[],
  ts: number,
): D1PreparedStatement[] {
  if (plan.length === 0) return [];
  const params = { owner, plan: JSON.stringify(plan), ts };
  return [
    publicationStatement(
      env,
      `DELETE FROM hosted_retired_slugs
       WHERE owner = :owner AND EXISTS (
         SELECT 1 FROM json_each(:plan) j
         WHERE json_extract(j.value, '$.reclaim') = 1
           AND hosted_retired_slugs.slug = json_extract(j.value, '$.slug')
           AND hosted_retired_slugs.target_type = json_extract(j.value, '$.type')
           AND hosted_retired_slugs.target_id = json_extract(j.value, '$.target')
       )`,
      params,
    ),
    publicationStatement(
      env,
      `INSERT INTO hosted_publications (
         id, owner, target_type, target_id, slug, allow_download, source,
         public_pin, public_position, created_at, updated_at
       )
       SELECT json_extract(j.value, '$.id'), :owner,
              json_extract(j.value, '$.type'), json_extract(j.value, '$.target'),
              json_extract(j.value, '$.slug'), json_extract(j.value, '$.download'),
              json_extract(j.value, '$.source'), NULL, NULL, :ts, :ts
       FROM json_each(:plan) j
       WHERE NOT EXISTS (
         SELECT 1 FROM hosted_publications p
         WHERE p.owner = :owner
           AND p.target_type = json_extract(j.value, '$.type')
           AND p.target_id = json_extract(j.value, '$.target')
       )
       AND NOT EXISTS (
         SELECT 1 FROM hosted_publications p
         WHERE p.owner = :owner AND p.slug = json_extract(j.value, '$.slug')
       )
       AND NOT EXISTS (
         SELECT 1 FROM hosted_retired_slugs r
         WHERE r.owner = :owner AND r.slug = json_extract(j.value, '$.slug')
       )`,
      params,
    ),
    abortWhen(
      env,
      owner,
      `EXISTS (
         SELECT 1 FROM json_each(:plan) j
         WHERE NOT EXISTS (
           SELECT 1 FROM hosted_publications p
           WHERE p.owner = :owner
             AND p.target_type = json_extract(j.value, '$.type')
             AND p.target_id = json_extract(j.value, '$.target')
         )
       )`,
      { plan: params.plan },
    ),
  ];
}

const POLICY_CTE = `policy(id, allow_download) AS (
  SELECT f.id, p.allow_download
  FROM folders f
  JOIN hosted_publications p
    ON p.owner = f.owner AND p.target_type = 'folder' AND p.target_id = f.id
  WHERE f.id = :folder AND f.owner = :owner AND f.deleted_at IS NULL
    AND p.source = 'direct'
  UNION
  SELECT f.id, COALESCE(p.allow_download, policy.allow_download)
  FROM folders f
  JOIN policy ON f.parent_id = policy.id
  LEFT JOIN hosted_publications p
    ON p.owner = f.owner AND p.target_type = 'folder'
   AND p.target_id = f.id AND p.source = 'direct'
  WHERE f.owner = :owner AND f.deleted_at IS NULL
)`;

export function syncDownloadStatement(
  env: Env,
  owner: string,
  folderId: string,
  ts = now(),
): D1PreparedStatement {
  return publicationStatement(
    env,
    `WITH RECURSIVE ${POLICY_CTE},
     desired(type, id, allow_download) AS (
       SELECT 'folder', f.id, policy.allow_download
       FROM folders f JOIN policy ON policy.id = f.parent_id
       WHERE f.owner = :owner AND f.deleted_at IS NULL AND f.id <> :folder
       UNION ALL
       SELECT 'file', f.id, policy.allow_download
       FROM files f JOIN policy ON policy.id = f.folder_id
       WHERE f.owner = :owner AND f.deleted_at IS NULL
     )
     UPDATE hosted_publications
     SET allow_download = (
           SELECT desired.allow_download FROM desired
           WHERE desired.type = hosted_publications.target_type
             AND desired.id = hosted_publications.target_id
         ),
         updated_at = :ts
     WHERE owner = :owner AND source = 'inherited'
       AND EXISTS (
         SELECT 1 FROM desired
         WHERE desired.type = hosted_publications.target_type
           AND desired.id = hosted_publications.target_id
           AND desired.allow_download <> hosted_publications.allow_download
       )`,
    { owner, folder: folderId, ts },
  );
}

const ORPHANS_CTE = `${TREE_CTE}, ${COVERED_CTE},
orphans(id) AS (
  SELECT p.id
  FROM hosted_publications p
  JOIN folders f
    ON p.target_type = 'folder' AND f.id = p.target_id AND f.owner = p.owner
  WHERE p.owner = :owner AND p.source = 'inherited'
    AND f.id IN (SELECT id FROM tree)
    AND (f.parent_id IS NULL OR f.parent_id NOT IN (SELECT id FROM covered))
  UNION ALL
  SELECT p.id
  FROM hosted_publications p
  JOIN files f
    ON p.target_type = 'file' AND f.id = p.target_id AND f.owner = p.owner
  WHERE p.owner = :owner AND p.source = 'inherited' AND f.deleted_at IS NULL
    AND f.folder_id IN (SELECT id FROM tree)
    AND f.folder_id NOT IN (SELECT id FROM covered)
)`;

export function dropOrphanedSubtreeStatements(
  env: Env,
  owner: string,
  folderId: string,
  ts = now(),
): D1PreparedStatement[] {
  const params = { owner, folder: folderId, ts };
  return [
    publicationStatement(
      env,
      `WITH RECURSIVE ${ORPHANS_CTE}
       INSERT INTO hosted_retired_slugs (owner, slug, target_type, target_id, retired_at)
       SELECT owner, slug, target_type, target_id, :ts
       FROM hosted_publications
       WHERE owner = :owner AND id IN (SELECT id FROM orphans)
       ON CONFLICT(owner, slug) DO UPDATE SET retired_at = excluded.retired_at`,
      params,
    ),
    publicationStatement(
      env,
      `WITH RECURSIVE ${ORPHANS_CTE}
       DELETE FROM hosted_publications
       WHERE owner = :owner AND id IN (SELECT id FROM orphans)`,
      params,
    ),
  ];
}

export function withdrawFolderStatements(
  env: Env,
  owner: string,
  folderId: string,
  ts: number,
): D1PreparedStatement[] {
  const params = { owner, folder: folderId, ts };
  return [
    // A direct grant under another public folder falls back to inherited access.
    publicationStatement(
      env,
      `WITH RECURSIVE ${ANCESTORS_CTE}
       UPDATE hosted_publications SET source = 'inherited', updated_at = :ts
       WHERE owner = :owner AND target_type = 'folder' AND target_id = :folder
         AND source = 'direct' AND ${PARENT_PUBLIC}`,
      params,
    ),
    publicationStatement(
      env,
      `INSERT INTO hosted_retired_slugs (owner, slug, target_type, target_id, retired_at)
       SELECT owner, slug, target_type, target_id, :ts
       FROM hosted_publications
       WHERE owner = :owner AND target_type = 'folder' AND target_id = :folder
         AND source = 'direct'
       ON CONFLICT(owner, slug) DO UPDATE SET retired_at = excluded.retired_at`,
      params,
    ),
    publicationStatement(
      env,
      `DELETE FROM hosted_publications
       WHERE owner = :owner AND target_type = 'folder' AND target_id = :folder
         AND source = 'direct'`,
      params,
    ),
    ...dropOrphanedSubtreeStatements(env, owner, folderId, ts),
  ];
}

export function abortIfParentPublic(
  env: Env,
  owner: string,
  folderId: string,
): D1PreparedStatement {
  return abortWhen(env, owner, PARENT_PUBLIC, { folder: folderId }, ANCESTORS_CTE);
}

/** Abort a Note's publication batch when a parent folder still grants Public access. */
export function abortIfFileParentPublic(
  env: Env,
  owner: string,
  fileId: string,
): D1PreparedStatement {
  return abortWhen(env, owner, PARENT_PUBLIC, { file: fileId }, FILE_ANCESTORS_CTE);
}

export function newPlannedPublication(
  type: ShareTargetType,
  target: string,
  slug: string,
  allowDownload: boolean,
  source: "direct" | "inherited",
  reclaim = false,
): PlannedPublication {
  return {
    id: newId(),
    type,
    target,
    slug,
    download: allowDownload ? 1 : 0,
    source,
    reclaim: reclaim ? 1 : 0,
  };
}
