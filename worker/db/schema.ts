// Drizzle schema for Inkwell — single source of truth for the D1 database.
//
// Conventions:
//   * Column names are explicit snake_case so generated migration SQL matches
//     existing on-disk table layouts and so handlers can read columns by the
//     name they always had.
//   * Boolean flags use `integer({ mode: "boolean" })`. Drizzle stores them as
//     0/1 in SQLite and surfaces JS booleans to the application. We keep the
//     `CHECK (col IN (0, 1))` constraints as a defense-in-depth guard.
//   * Timestamps are unix-ms integers. App code calls `Date.now()`; we never
//     rely on SQLite's `CURRENT_TIMESTAMP`.
//   * IDs and tokens are app-generated random strings (see `worker/util.ts`).
//   * Polymorphic columns (`taggings.target_id`, `shares.target_id`) are
//     plain TEXT — there is no SQL-level FK because the target lives in one
//     of two tables. Application code is responsible for cleanup.
//
// FK enforcement: D1 honors FKs only when `PRAGMA foreign_keys = ON` is set
// per connection, which Drizzle does NOT do automatically. App code already
// cleans up dependents explicitly; the `references()` declarations below
// document intent and shape the generated DDL.

import { sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

// ─── users ────────────────────────────────────────────────────────────
export const users = sqliteTable(
  "users",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    password_hash: text("password_hash").notNull(),
    first_name: text("first_name").notNull().default(""),
    last_name: text("last_name").notNull().default(""),
    is_admin: integer("is_admin", { mode: "boolean" }).notNull().default(false),
    disabled: integer("disabled", { mode: "boolean" }).notNull().default(false),
    created_at: integer("created_at").notNull(),
    updated_at: integer("updated_at").notNull(),
    last_login_at: integer("last_login_at"),
  },
  (t) => [
    uniqueIndex("users_email").on(t.email),
    check("users_is_admin_bool", sql`${t.is_admin} IN (0, 1)`),
    check("users_disabled_bool", sql`${t.disabled} IN (0, 1)`),
  ],
);

// ─── hosted_identities ────────────────────────────────────────────────
// Clerk subject + verified GitHub provider ID bound to the original
// workspace user. Unique on all three keys so a GitHub rename cannot
// move ownership. See drizzle/0006_hosted_identities.sql.
export const hostedIdentities = sqliteTable(
  "hosted_identities",
  {
    user_id: text("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    clerk_user_id: text("clerk_user_id").notNull(),
    github_id: text("github_id").notNull(),
    github_login: text("github_login"),
    created_at: integer("created_at").notNull(),
    updated_at: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("hosted_identities_clerk_user_id").on(t.clerk_user_id),
    uniqueIndex("hosted_identities_github_id").on(t.github_id),
  ],
);

export const hostedLoginSessions = sqliteTable(
  "hosted_login_sessions",
  {
    user_id: text("user_id")
      .notNull()
      .references(() => hostedIdentities.user_id, { onDelete: "cascade" }),
    session_id: text("session_id").notNull(),
    expires_at: integer("expires_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.user_id, t.session_id] })],
);

// ─── hosted_reserved_names ────────────────────────────────────────────
// Public usernames reserved before general hosted claims. The Owner
// name `satryaputra` is bound to the original workspace user ID.
// See drizzle/0007_hosted_reserved_names.sql.
export const hostedReservedNames = sqliteTable(
  "hosted_reserved_names",
  {
    name: text("name").primaryKey(),
    user_id: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    created_at: integer("created_at").notNull(),
  },
  (t) => [index("hosted_reserved_names_user_id").on(t.user_id)],
);

// ─── hosted_usernames ─────────────────────────────────────────────────
// Permanent member claims. Unique across active and retired names.
// See drizzle/0011_hosted_usernames.sql.
export const hostedUsernames = sqliteTable(
  "hosted_usernames",
  {
    name: text("name").primaryKey(),
    user_id: text("user_id").references(() => users.id, { onDelete: "set null" }),
    retired_at: integer("retired_at"),
    created_at: integer("created_at").notNull(),
  },
  (t) => [uniqueIndex("hosted_usernames_user_id").on(t.user_id)],
);

export const hostedRateLimits = sqliteTable("hosted_rate_limits", {
  key: text("key").primaryKey(),
  window_start: integer("window_start").notNull(),
  count: integer("count").notNull(),
});

// ─── hosted_publications ──────────────────────────────────────────────
// Live public listings. Slugs are unique per owner across files and
// folders. See drizzle/0012_hosted_publications.sql.
export const hostedPublications = sqliteTable(
  "hosted_publications",
  {
    id: text("id").primaryKey(),
    owner: text("owner")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    target_type: text("target_type", { enum: ["file", "folder"] }).notNull(),
    target_id: text("target_id").notNull(),
    slug: text("slug").notNull(),
    allow_download: integer("allow_download", { mode: "boolean" }).notNull().default(true),
    source: text("source", { enum: ["direct", "inherited"] })
      .notNull()
      .default("direct"),
    public_pin: integer("public_pin"),
    public_position: integer("public_position"),
    created_at: integer("created_at").notNull(),
    updated_at: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("hosted_publications_owner_slug").on(t.owner, t.slug),
    uniqueIndex("hosted_publications_owner_target").on(t.owner, t.target_type, t.target_id),
    index("hosted_publications_owner").on(t.owner),
    check("hosted_publications_allow_download_bool", sql`${t.allow_download} IN (0, 1)`),
    check("hosted_publications_target_type", sql`${t.target_type} IN ('file', 'folder')`),
    check("hosted_publications_source", sql`${t.source} IN ('direct', 'inherited')`),
  ],
);

// ─── hosted_retired_slugs ─────────────────────────────────────────────
// Previous public addresses stay reserved per owner. See
// drizzle/0014_hosted_retired_slugs.sql.
export const hostedRetiredSlugs = sqliteTable(
  "hosted_retired_slugs",
  {
    owner: text("owner")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    target_type: text("target_type", { enum: ["file", "folder"] }).notNull(),
    target_id: text("target_id").notNull(),
    retired_at: integer("retired_at").notNull(),
  },
  (t) => [
    uniqueIndex("hosted_retired_slugs_owner_slug").on(t.owner, t.slug),
    index("hosted_retired_slugs_owner").on(t.owner),
    check("hosted_retired_slugs_target_type", sql`${t.target_type} IN ('file', 'folder')`),
  ],
);

export const hostedAccountDeletions = sqliteTable(
  "hosted_account_deletions",
  {
    user_id: text("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    request_id: text("request_id").notNull().default(sql`(lower(hex(randomblob(16))))`),
    requested_at: integer("requested_at").notNull(),
    recovery_deadline: integer("recovery_deadline").notNull(),
    cleanup_started_at: integer("cleanup_started_at"),
    attempts: integer("attempts").notNull().default(0),
    objects_cursor: text("objects_cursor"),
    phase: text("phase", {
      enum: ["pending", "objects_deleted", "clerk_deleted"],
    })
      .notNull()
      .default("pending"),
  },
  (t) => [
    index("hosted_account_deletions_deadline").on(t.recovery_deadline, t.cleanup_started_at),
    index("hosted_account_deletions_fair_queue").on(
      t.cleanup_started_at,
      t.attempts,
      t.recovery_deadline,
      t.user_id,
    ),
    check(
      "hosted_account_deletions_phase",
      sql`${t.phase} IN ('pending', 'objects_deleted', 'clerk_deleted')`,
    ),
  ],
);

// ─── hosted_quota_usage ───────────────────────────────────────────────
// Per-member revision protects measurements against concurrent writes.
export const hostedQuotaUsage = sqliteTable("hosted_quota_usage", {
  user_id: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  revision: integer("revision").notNull().default(0),
});

// ─── hosted_quota_holds ───────────────────────────────────────────────
// In-flight reservations so concurrent writes cannot overshoot a limit.
export const hostedQuotaHolds = sqliteTable(
  "hosted_quota_holds",
  {
    id: text("id").primaryKey(),
    user_id: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    bytes: integer("bytes").notNull().default(0),
    files: integer("files").notNull().default(0),
    folders: integer("folders").notNull().default(0),
    created_at: integer("created_at").notNull(),
    expires_at: integer("expires_at").notNull(),
  },
  (t) => [
    index("hosted_quota_holds_user_id").on(t.user_id),
    index("hosted_quota_holds_expires_at").on(t.expires_at),
  ],
);

// ─── invites ──────────────────────────────────────────────────────────
// Single-use, optionally-expiring registration tokens. `created_by` cascades
// so deleting a user cleans up their invites; `used_by_user_id` is set-null
// so we keep the audit row when the inviter deletes themselves.
export const invites = sqliteTable(
  "invites",
  {
    token: text("token").primaryKey(),
    created_by: text("created_by")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    created_at: integer("created_at").notNull(),
    expires_at: integer("expires_at"),
    used_by_user_id: text("used_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    used_at: integer("used_at"),
    revoked_at: integer("revoked_at"),
    // Free-form admin note (≤ 200 chars, enforced in the route).
    note: text("note"),
  },
  (t) => [index("invites_created_by").on(t.created_by), index("invites_unused").on(t.used_at)],
);

// ─── folders ──────────────────────────────────────────────────────────
// Per-user nested folders. Cycle prevention and depth limits are enforced
// in app code; the self-loop CHECK is a last-resort guard. Folders may
// live at the literal root (`parent_id IS NULL`); there is no longer a
// per-user "Inbox" folder.
export const folders = sqliteTable(
  "folders",
  {
    id: text("id").primaryKey(),
    owner: text("owner")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    parent_id: text("parent_id").references((): AnySQLiteColumn => folders.id, {
      onDelete: "cascade",
    }),
    name: text("name").notNull(),
    created_at: integer("created_at").notNull(),
    updated_at: integer("updated_at").notNull(),
    // Trash (soft delete). See migration 0003 and `services/trash.ts`:
    // `deleted_at` NULL = live; `trashed_via` is the id of the top-level
    // item whose trash operation swept this row along (NULL on the
    // top-level item itself).
    deleted_at: integer("deleted_at"),
    trashed_via: text("trashed_via"),
    starred_at: integer("starred_at"),
    // Project metadata (migration 0004). Curated keys are validated in
    // `routes/folders.ts`; see `lib/folder-meta.ts`.
    icon: text("icon"),
    color: text("color"),
    description: text("description"),
    status: text("status", { enum: ["active", "paused", "done"] }),
    pinned_at: integer("pinned_at"),
  },
  (t) => [
    // Hot path: list children of a folder, list roots, sort by name.
    index("folders_owner_parent").on(t.owner, t.parent_id, t.name),
    index("folders_owner_deleted").on(t.owner, t.deleted_at),
    index("folders_trashed_via").on(t.trashed_via),
    check("folders_name_len", sql`length(${t.name}) BETWEEN 1 AND 200`),
    check("folders_no_self_parent", sql`${t.parent_id} IS NULL OR ${t.parent_id} <> ${t.id}`),
  ],
);

// ─── files ────────────────────────────────────────────────────────────
// Metadata index for file blobs in R2. The R2 key prefix is still
// `scenes/{id}.json` for historical reasons (renaming would require a full
// blob copy with no user-visible payoff); the worker's `r2FileKey` helper
// documents that divergence. `folder_id` is nullable: `NULL` means "lives
// at the root level" (a top-level file with no parent folder); otherwise
// it points at a `folders.id`.
export const files = sqliteTable(
  "files",
  {
    id: text("id").primaryKey(),
    owner: text("owner")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    folder_id: text("folder_id").references(() => folders.id, {
      onDelete: "set null",
    }),
    name: text("name").notNull().default("Untitled"),
    kind: text("kind", { enum: ["excalidraw", "drawio", "notes", "static-site", "file"] })
      .notNull()
      .default("excalidraw"),
    version: integer("version").notNull().default(1),
    size_bytes: integer("size_bytes").notNull().default(0),
    // Authoritative R2 object for a committed autosave/rename (migration
    // 0020): `committed/<id>/<nonce>.json`. NULL means a legacy row or a
    // kind whose manifest lives only at the canonical `scenes/<id>.json`
    // (uploads and static sites).
    committed_key: text("committed_key"),
    // Content-Type of a generic uploaded file (`kind = 'file'`); NULL otherwise.
    mime: text("mime"),
    has_thumb: integer("has_thumb", { mode: "boolean" }).notNull().default(false),
    // Cache-bust token for the thumbnail. Bumped to `now()` on every
    // successful `putThumb`. Decoupled from `version` (which represents
    // file blob content) and `updated_at` (which drives list ordering)
    // so a thumb re-upload doesn't pretend the file was edited.
    thumb_updated_at: integer("thumb_updated_at").notNull().default(0),
    created_at: integer("created_at").notNull(),
    updated_at: integer("updated_at").notNull(),
    // Trash + stars — same semantics as on `folders`.
    deleted_at: integer("deleted_at"),
    trashed_via: text("trashed_via"),
    starred_at: integer("starred_at"),
  },
  (t) => [
    // Hot path: dashboard list within a folder.
    index("files_owner_folder_updated").on(t.owner, t.folder_id, sql`${t.updated_at} DESC`),
    // "All my files by recency" (the 'All files' view).
    index("files_owner_updated").on(t.owner, sql`${t.updated_at} DESC`),
    // LIKE-friendly name search.
    index("files_owner_name").on(t.owner, t.name),
    index("files_owner_deleted").on(t.owner, t.deleted_at),
    index("files_trashed_via").on(t.trashed_via),
    check("files_name_len", sql`length(${t.name}) BETWEEN 1 AND 200`),
    check("files_has_thumb_bool", sql`${t.has_thumb} IN (0, 1)`),
  ],
);

// ─── file_storage_bytes ───────────────────────────────────────────────
// Per-file thumbnail and note-attachment sizes for hosted quota
// measurement. Missing rows are unknown and backfilled from R2.
export const fileStorageBytes = sqliteTable("file_storage_bytes", {
  file_id: text("file_id")
    .primaryKey()
    .references(() => files.id, { onDelete: "cascade" }),
  thumb_bytes: integer("thumb_bytes"),
  attachment_bytes: integer("attachment_bytes"),
});

// ─── hosted_quota_reconcile_cursor ────────────────────────────────────
// Singleton progress marker for hosted scheduled storage reconciliation.
export const hostedQuotaReconcileCursor = sqliteTable(
  "hosted_quota_reconcile_cursor",
  {
    id: integer("id").primaryKey(),
    last_owner: text("last_owner"),
    last_file_id: text("last_file_id"),
  },
  (t) => [check("hosted_quota_reconcile_cursor_singleton", sql`${t.id} = 1`)],
);

// ─── tags ─────────────────────────────────────────────────────────────
// One tag namespace per user; `name` is normalized in app code.
export const tags = sqliteTable(
  "tags",
  {
    id: text("id").primaryKey(),
    owner: text("owner")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    created_at: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("tags_owner_name").on(t.owner, t.name),
    check("tags_name_len", sql`length(${t.name}) BETWEEN 1 AND 50`),
  ],
);

// ─── taggings ─────────────────────────────────────────────────────────
// Polymorphic join: a tag attached to either a file or a folder. There is
// no FK on `target_id` because the target lives in one of two tables.
export const taggings = sqliteTable(
  "taggings",
  {
    tag_id: text("tag_id")
      .notNull()
      .references(() => tags.id, { onDelete: "cascade" }),
    target_type: text("target_type", { enum: ["file", "folder"] }).notNull(),
    target_id: text("target_id").notNull(),
    owner: text("owner").notNull(),
    created_at: integer("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tag_id, t.target_type, t.target_id] }),
    // "Tags for this file/folder".
    index("taggings_target").on(t.target_type, t.target_id),
    // "All tags for this owner" — sidebar list with counts.
    index("taggings_owner_tag").on(t.owner, t.tag_id),
  ],
);

// ─── shares ───────────────────────────────────────────────────────────
// Public, anonymous tokens against a file OR a folder subtree.
export const shares = sqliteTable(
  "shares",
  {
    token: text("token").primaryKey(),
    owner: text("owner")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    target_type: text("target_type", { enum: ["file", "folder"] }).notNull(),
    target_id: text("target_id").notNull(),
    permission: text("permission", { enum: ["read", "write"] }).notNull(),
    allow_download: integer("allow_download", { mode: "boolean" }).notNull().default(true),
    label: text("label"),
    created_at: integer("created_at").notNull(),
    expires_at: integer("expires_at"),
    revoked_at: integer("revoked_at"),
    last_accessed_at: integer("last_accessed_at"),
  },
  (t) => [
    index("shares_owner_created").on(t.owner, sql`${t.created_at} DESC`),
    index("shares_target").on(t.target_type, t.target_id),
    check("shares_allow_download_bool", sql`${t.allow_download} IN (0, 1)`),
  ],
);
