# Upgrades

[Back to README](../../README.md) · [Using the workspace](./workspace.md) · [Architecture](./architecture.md) · [Deployment](./deployment.md)

Always back up D1 (and R2 for production migrations) before upgrading, and apply migrations **before** deploying a new Worker that requires the new columns.

## Upgrading to the redesign (migration 0003)

Migration [`drizzle/0003_trash_stars.sql`](../../drizzle/0003_trash_stars.sql) adds `deleted_at`, `trashed_via` and `starred_at` to `files` and `folders` and `note` to `invites`, plus their indexes. It only adds columns, but back up production before applying it:

```bash
pnpm db:migrate:local                                   # try it locally first
pnpm exec wrangler d1 export DB --remote --output backup-$(date +%F).sql
pnpm db:migrate:remote
pnpm deploy                                             # new Worker needs the new columns
```

Apply the migration **before** deploying the new Worker. The old Worker ignores the new columns, but the new one requires them. The deploy also registers the daily purge cron from [`wrangler.toml`](../../wrangler.toml).

**Behaviour change:** deleting a folder used to delete the folder and move its children up to the parent. Now the **whole subtree goes to Trash**, and it can be restored for 30 days. `DELETE /api/files/:id` and `DELETE /api/folders/:id` also move items to Trash rather than deleting them permanently.

## Upgrading to read-only shares (migration 0005)

Migration [`drizzle/0005_read_only_shares.sql`](../../drizzle/0005_read_only_shares.sql) normalizes legacy `write` share grants to `read` while preserving token URLs, targets, ownership, labels, expiry, revocation and download settings. The Worker also enforces read-only at runtime, so an unmigrated legacy row can never write.

Existing self-hosted installs must keep their existing D1/R2 bindings and secrets while upgrading: retain your current `database_id`, `bucket_name`, route and Worker secrets in your deployment config (the live production config is [`wrangler.production.toml`](../../wrangler.production.toml)); do **not** replace them with the placeholder values in [`wrangler.toml`](../../wrangler.toml). Back up D1, then apply migrations before deploying the new Worker:

```bash
pnpm db:migrations:list:production:remote
pnpm db:migrate:production:remote
pnpm deploy:production
```
