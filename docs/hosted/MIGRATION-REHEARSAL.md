# Notable Hosted v1 — Migration rehearsal and recovery runbook

[Issue #34](https://github.com/satryaputra/notable/issues/34) · [MIGRATION.md](./MIGRATION.md) · [TESTING.md](./TESTING.md)

This runbook is repeatable and **local-only**. It rehearses the Owner identity migration and data recovery on synthetic D1/R2 fixtures before any production change. It never contacts Cloudflare, Clerk, GitHub or any other network service, never reads `.dev.vars` or production config, and never publishes backup contents, credentials, tokens or real links.

## 1. Run the rehearsal

Prerequisites: Node.js ≥ 22.15 with native TypeScript type stripping and `node:sqlite` (built-in; no `node_modules`, Wrangler or npm install required). No `CLOUDFLARE_*` credentials may be set in the environment; the script refuses to start if they are present and disables `fetch` for its entire run.

```sh
node scripts/hosted-migration-rehearsal.mjs
# Write sanitized evidence into the repository (safe to commit):
node scripts/hosted-migration-rehearsal.mjs --evidence docs/hosted/evidence
```

The preflight requires a checkout without a root `.dev.vars`. To keep local credentials in place, run the committed revision in a disposable directory from PowerShell.

```powershell
$clean = New-Item -ItemType Directory (Join-Path $env:TEMP ("notable-rehearsal-" + [guid]::NewGuid()))
git archive -o "$clean/source.tar" HEAD worker drizzle scripts/hosted-migration-rehearsal.mjs
tar -xf "$clean/source.tar" -C $clean
node "$clean/scripts/hosted-migration-rehearsal.mjs"
```

Expected outcome: `56/56 checks passed` and exit code `0`. Any failed check prints the phase, check name and sanitized detail, sets a non-zero exit code, and marks the local go/no-go gates as `BLOCKED`.

Outputs when `--evidence` is supplied:

- [migration-rehearsal-evidence.md](./evidence/migration-rehearsal-evidence.md) — human-readable sanitized evidence.
- [migration-rehearsal-evidence.json](./evidence/migration-rehearsal-evidence.json) — machine-readable checks, inventory comparison summaries and expected link read results.

All working databases, copied R2 objects and scratch clones live under a fresh `mkdtemp` directory and are removed on exit. Only aggregate digests, counts and synthetic fixture labels are emitted as evidence.

## 2. What is real and what is simulated

**Real logic executed**

- Every file in `drizzle/*.sql` applied in order with `--> statement-breakpoint` handling and transaction rollback on error (`0000`–`0004` form the pre-migration baseline; `0005`–`0020` form the expansion).
- `worker/hosted-identity.ts` (`linkHostedOwnerIdentity`, `resolveOwnerUserId`), `worker/deployment.ts` (`resolveDeploymentConfig`, `localAuthAllowed`), `worker/hosted-account.ts` (`hostedAccountIsActive`, `requestHostedAccountDeletion`, `recoverHostedAccount`) and `worker/auth.ts` (`loginWithPassword`, `validateSession`), plus their repositories in `worker/db/repos/`.
- The R2 key layout from `worker/lib/responses.ts`, `worker/services/note-attachments.ts` and `worker/services/static-site.ts` (`scenes/<id>.json`, `committed/<id>/<nonce>.json`, `thumbs/<id>.svg`, `note-attachments/<id>/<attachment>`, `static-sites/<id>/…`).
- Source digests of the real Worker and SQL files are recorded in the evidence JSON.

**Local adapters (boundary)**

- D1 is backed by `node:sqlite` via a D1-compatible `prepare` / `bind` / `all` / `first` / `run` / `batch` adapter; online backup uses `node:sqlite`'s `backup()`.
- R2 is a local object directory implementing `put` / `get` / `delete` / `list` with cursor pagination, sizes and SHA-256 checksums.
- A Node module hook resolves extensionless `.ts` imports and supplies tiny shims for uninstalled external packages (`drizzle-orm`, `@clerk/backend` through `clerk-session`, `fflate` through `responses`). The deterministic clock is fixed so repeated runs produce comparable digests. Clerk JWT verification and GitHub OAuth redirects are intentionally out of scope here.

## 3. Synthetic fixture

Pre-migration schema (`0000`–`0004`), then expansion (`0005`–`0020`):

| Area | Synthetic coverage |
| --- | --- |
| Users | Sole original D1 admin `usr_legacy_owner`; active, suspendable and deletion-requesting members |
| Folders | `fld_root` → `fld_nested` → `fld_deep`, plus a trashed folder subtree (`fld_trash` → `fld_trash_child`) |
| Files (9) | `notes` with committed blob/images, `excalidraw`, `drawio`, `static-site` with HTML/CSS/SVG assets, generic `file`, and a trashed note |
| Previews/images/assets | `thumbs/*.svg`, `note-attachments/*` PNG bytes, `static-sites/fil_site/assets/*` |
| Relationships | Tags and taggings on files and folders, stars, folder hierarchy, Trash `deleted_at` / `trashed_via` |
| R2 | 21 objects, every D1 reference present, checksummed independently from D1 |

Share link states (all tokens are synthetic labels, not URLs):

| Token label | Target | Expected read after migration | Download | Notes |
| --- | --- | --- | --- | --- |
| `tok_direct_note_write_legacy` | `fil_note_img` | yes | yes | Legacy `write` grant downgraded to `read`; token, expiry and policy unchanged |
| `tok_direct_note_read_nodl` | `fil_note_img` | yes | no | Second valid token for the same target; downloads disabled |
| `tok_direct_site_read` | `fil_site` | yes | yes | Direct site link |
| `tok_folder_root_inherited` | `fld_root` | yes | yes | Inherited reads across nested children |
| `tok_folder_nested_nodl` | `fld_nested` | yes | no | Inherited reads, downloads disabled |
| `tok_member_file` | `fil_member` | yes | yes | Active member link |
| `tok_suspended_member` | `fil_suspended` | yes | yes | Withdrawn when the owner is suspended |
| `tok_deletion_member` | `fil_deletion` | yes | yes | Withdrawn while deletion is pending |
| `tok_expired` | `fil_canvas` | no | no | Expiry never extended |
| `tok_revoked` | `fil_site` | no | no | Revocation never revived |
| `tok_trashed_target` | `fil_trashed` | no | no | Trash target stays closed |

## 4. Rehearsal phases (mapped to acceptance criteria)

1. **Preflight** — refuse remote credentials, disable network, verify real sources and load real Worker modules.
2. **Fresh self-hosted (T01)** — apply all 17 migrations to an empty D1; confirm local auth allowed and hosted identity tables empty.
3. **Seed upgraded workspace (issue #34 AC1)** — apply `0000`–`0004`, seed all content types, nested folders, R2 objects, tags, Trash and 11 links in different states; verify every D1 reference exists in R2.
4. **Separate backups and restores (AC1, MIGRATION §2)** — online SQLite backup to `backups/d1-backup.sqlite` and independent R2 object copy + manifest; restore both into separate `restores/` resources and compare table/object digests.
5. **Schema expansion (MIGRATION §3)** — apply `0005`–`0020`; confirm legacy write grant downgraded without URL/expiry/download changes, previous Worker read queries succeed on expanded schema, no content newly listed and core file rows unchanged.
6. **Double migration (AC2, T18)** — with `DEPLOYMENT_MODE=hosted`, `REGISTRATION_ENABLED=false` and synthetic verified GitHub ID `9001`, call real `linkHostedOwnerIdentity` twice (`created: true`, then `created: false`). Compare inventories by IDs, ownership, versions, relationships, R2 keys, sizes, checksums, tags and Trash; confirm valid links remain readable read-only and publications stay at zero.
7. **Identity failure modes (AC3)** — mismatched GitHub ID (`owner_mismatch`), two admins (`ambiguous_owner`), open registration (`registration_open`) and reserved-name collision (`collision`) all fail with no identity writes.
8. **Interrupted migration (AC3)** — transaction rollback leaves no partial rows; an identity-only partial write is completed idempotently by re-running the real linker (reservation added, no duplicate identity).
9. **Failed release after schema expansion (AC3, MIGRATION §5)** — a Worker rollback leaves D1/R2 digests unchanged and old code still reads the expanded schema; data recovery from the separate backups works without any release or identity link; a forward fix re-applies expansion and linking with no data loss.
10. **Newer writes preserved (AC4)** — add a post-backup file, committed R2 object, updated file version and new share to the live resource; simulate damage only in a scratch clone; restore into isolated resources, re-apply expansion + real Owner link, replay the write journal and prove the recovered inventory equals live (including newer writes) without erasing live data.
11. **Account status and no auth fallback (AC4)** — real `hostedAccountIsActive`, `requestHostedAccountDeletion` and `recoverHostedAccount` prove immediate suspension and pending-deletion withdrawal, inclusive 30-day recovery, refusal after the deadline, Owner self-deletion protection, hosted password/invite rejection (`hosted_mode`), ignored legacy local cookie, closed registration and zero write grants.

## 5. Go/no-go checklist

All local rehearsal gates in [the evidence](./evidence/migration-rehearsal-evidence.md) must be `PASS` before production work is scheduled. In addition, an operator must complete these **private, non-automatable gates** and keep their results outside the repository:

- [ ] Confirm exact target Worker, production domain, Clerk application, GitHub OAuth callback, D1 database and R2 bucket; keep development and production credentials separate.
- [ ] Record release version, bindings, config and existing site signing secret needed for recovery.
- [ ] Pause concurrent content writes, invites and scheduled purges during the consistent backup and comparison window.
- [ ] Export D1, take an independent R2 backup with metadata, and verify both by restoring into isolated Cloudflare resources.
- [ ] Produce a private inventory of original user/file/folder IDs, object keys, byte counts, checksums, attachments, asset references and link statuses (Trash separately); reconcile D1 references against R2 availability before changing anything.
- [ ] Independently verify the configured GitHub provider ID and authenticated Clerk subject; bind only those to the sole original D1 admin. Stop if the Owner, backup completeness or restore evidence cannot be verified.
- [ ] Run the heavier hosted HTTP/browser acceptance suites (T01, T09, T14, T17–T18) on a disposable hosted instance with Clerk test settings (coordinated separately from this lightweight job).
- [ ] Keep `REGISTRATION_ENABLED=false` until Owner, anonymous visitor, self-hosted and account-isolation checks pass; only then open registration and verify a new GitHub account cannot claim `satryaputra` or read private files.

## 6. Recovery procedure (independent of deployment)

1. Close registration and pause affected writes and cleanup. Preserve current state and record every change since the baseline; **never erase post-backup data**.
2. **Application failure:** promote a tested compatible release or a forward fix that retains hosted access controls and read-only shares. A Worker rollback does not modify D1 or R2. Never reactivate password fallback, legacy write links or open registration to regain access.
3. **Data damage:** restore D1 and R2 **together** into isolated resources first, compare inventories, reconcile newer writes from the preserved write journal and switch only after validation. Keep the old code's ability to read the expanded schema verified (`oldReads` phase).
4. Repeat the Owner, anonymous, self-hosted and account-isolation checks before reopening; record outcome and outstanding discrepancies privately.

## 7. Gaps and coordination

- This single lightweight job does not drive Wrangler dev, a live Cloudflare D1/R2 binding, Clerk JWT/GitHub OAuth or a browser. Those heavier checks (including `pnpm test`, Worker HTTP suites and Playwright journeys) must be run separately on disposable hosted resources and are not implied by a passing local rehearsal.
- Real backup files are intentionally excluded from the repository and from this evidence; only digests, counts and synthetic labels are published.
- Production verification of the exact Worker, domain, Clerk app, callback, D1 and R2 targets remains an operator gate.
