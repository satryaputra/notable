# Notable Hosted v1 — Migration and recovery

[Product specification](./PRD.md)

## Invariants

The hosted Owner must land in the existing workspace after the first GitHub login. Preserve the original D1 user ID, file and folder IDs, ownership, R2 object keys, versions, relationships, attachments, tags, stars, pins, Trash and live share URLs. No existing item becomes publicly listed. Downgrade write-capable links to read-only in both editions. Never extend a link's lifetime or revive an expired or revoked grant.

## 1. Rehearse with isolated resources

- [ ] Exercise a fresh self-hosted install and an upgrade from a seeded pre-migration database. Include nested folders, notes with images, Whiteboards, Diagrams, an HTML site with assets, generic files, thumbnails and Trash.
- [ ] Include direct and inherited shares, multiple valid tokens for one target, a write token, a download-disabled token and expired and revoked links. Record expected read results.
- [ ] Use a separate hosted development instance with Clerk test settings, isolated D1 and R2 and a test Owner. Repeat the migration twice. Check that the second run makes no duplicate rows or objects.
- [ ] Exercise an interrupted run, an identity mismatch and a failed deployment after schema changes. Verify recovery, including the old code's ability to read the expanded schema, before scheduling production work.

## 2. Establish a recoverable baseline

- [ ] Confirm the exact target Worker, production domain, Clerk application, GitHub OAuth callback, D1 database and R2 bucket. Keep development and production credentials separate. Mark registration closed.
- [ ] Record the release version, bindings and configuration needed for recovery. Preserve the existing site signing secret. Prevent concurrent content changes and scheduled purges during the consistent backup and comparison window.
- [ ] Export D1, take an independent backup of R2 objects and metadata, and verify both by restoring into isolated resources. Protect backups and keep them outside the repository.
- [ ] Record a private inventory of the original user, file and folder IDs, object keys, byte counts, checksums where available, attachments, asset references and shares by status. Inventory Trash separately. Compare actual object availability with D1 references before changing anything.
- [ ] Stop if the intended Owner, backup completeness or restore evidence cannot be verified. Preserve evidence and resolve discrepancies before retrying.

## 3. Switch identity without moving content

- [ ] After verifying the backup and receiving Owner approval, apply compatible D1 additions manually and verify the migration ledger. The hosted workflow never runs migrations. Preserve legacy credentials for self-hosting and reject them at the hosted API. Do not delete the original user or recreate the workspace.
- [ ] Reserve satryaputra and the route namespace before accepting any general claim. Bind the configured, independently verified GitHub provider ID and authenticated Clerk subject to exactly the original D1 user in an idempotent operation. Retain owner privileges. Abort on collisions, mismatches or an ambiguous account.
- [ ] Keep registration closed to other new accounts. Confirm hosted password and invite endpoints cannot establish sessions. Ignore old local session cookies on hosted requests.
- [ ] Keep legacy tokens readable under their existing expiry and download policy. Enforce read-only at the server and convert stored write grants without issuing replacement URLs. Preserve all older valid links until explicit replacement, revocation or expiry.
- [ ] Confirm the database still references the original R2 objects. No bulk move or file rewrite is required for the authentication change.

### Manual hosted release

- Configure the production environment to allow only the main branch and require Owner review. Keep bypass disabled. Check the active workflow revision before merging. An older workflow may still deploy on push.
- Provide `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `HOSTED_CLERK_PUBLISHABLE_KEY`, `HOSTED_CLERK_SECRET_KEY`, `HOSTED_CLERK_ISSUER` and `HOSTED_OWNER_GITHUB_ID` through GitHub Actions secrets. Use a verified numeric GitHub provider ID. The optional `HOSTED_CLERK_JWT_KEY` must match the production instance. Verify any pre-existing key too, since omitted Worker secrets persist.
- Pushes to main, including merges, automatically run formatting, lint, type checks, tests and a hosted build. Automatic releases preserve live registration and skip manual backup confirmation. Changes to drizzle/ or wrangler.hosted.production.toml since the last successful release block automatic deployment until a manual release succeeds. CI never applies production migrations.
- For a manual release, dispatch Deploy (hosted production) on main with the full current commit SHA. Confirm the restored backup and completed manual migrations. Select the Owner-approved registration policy explicitly. Choose `closed` for migration or recovery and `open` for normal releases after launch approval. The placeholder selection stops deployment. The production TOML defaults to closed when used outside this workflow. Review the workflow run and SHA before approving the production job. If main moves, revalidate the new commit before dispatching again.
- Keep registration closed throughout verification. The self-hosted `pnpm deploy:production` command targets the same Worker and must stay out of this flow.

## 4. Verify and open

- [ ] Compare before and after inventories by ID, ownership, relationship and object integrity. Reconcile only expected changes to identity and grant permissions. Check every referenced key and investigate any newly missing object.
- [ ] Sign in as the Owner, verify the original ID and full capabilities, open each file kind, inspect images, thumbnails, site assets and nested folders, then save and reload a disposable test document. Remove test content from the comparison.
- [ ] Test original visitor URLs as anonymous readers. Verify write, upload and trash attempts are denied. Check withdrawal, expiry and closed downloads. Confirm both landing addresses expose only deliberately published content.
- [ ] Restore normal maintenance and writes. Keep registration closed if any check fails. After Owner acceptance, open registration and verify a new GitHub account cannot claim the Owner name, inspect the Owner's private files or gain elevated capabilities.

## 5. Failure and rollback

1. Close registration and pause affected writes and cleanup. Preserve the current state and identify any changes made since the baseline. Do not erase post-backup data.
2. For an application failure, use a tested compatible release or a forward fix that retains hosted access controls and read-only shares. Do not reactivate password fallback, legacy write links or open registration to regain access.
3. A Worker rollback leaves D1 and R2 data unchanged. For data damage, restore into isolated resources first, reconcile newer writes, compare inventories and switch only after successful validation. Recover affected objects and matching references together.
4. Repeat the Owner, anonymous, self-hosted and account-isolation checks before reopening. Record the outcome and outstanding discrepancies privately.

See [Cloudflare Worker rollbacks](https://developers.cloudflare.com/workers/configuration/versions-and-deployments/rollbacks/), [D1 export and import](https://developers.cloudflare.com/d1/best-practices/import-export-data/), [Clerk GitHub configuration](https://clerk.com/docs/guides/configure/auth-strategies/social-connections/github) and [Clerk provider identity](https://clerk.com/docs/reference/backend/types/backend-external-account).
