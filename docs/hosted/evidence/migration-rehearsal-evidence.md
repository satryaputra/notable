# Migration rehearsal — sanitized evidence (issue #34)

- Generated: 2026-12-26T15:10:49.785Z
- Mode: local-only, network disabled, synthetic D1/R2 fixtures, real Drizzle SQL and Worker migration logic
- Result: **56/56 checks passed**

## Environment (synthetic)

- Hosted domain: `https://notable.rehearsal.invalid`
- Owner GitHub provider ID: `9001`
- Registration: closed
- Node: v26.15.1

## Inventory comparison

| Snapshot | D1 tables | R2 objects | Identities | Reserved names | Publications | Missing R2 refs |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Pre-migration baseline | 8 | 21 | 0 | 0 | 0 | 0 |
| Restored isolated baseline | 8 | 21 | 0 | 0 | 0 | 0 |
| After double migration | 16 | 21 | 1 | 1 | 0 | 0 |
| After newer writes | 16 | 22 | 1 | 1 | 0 | 0 |

- Backup/restore inventory match: **PASS**
- Double-run inventory match (allowing identity/reservation rows only): **PASS**
- Expected link read results unchanged (write permission downgraded only): **PASS**

## Expected share link read results

| Synthetic token label | Readable | Downloadable | Write grant |
| --- | --- | --- | --- |
| `tok_deletion_member` | true | true | false |
| `tok_direct_note_read_nodl` | true | false | false |
| `tok_direct_note_write_legacy` | true | true | false |
| `tok_direct_site_read` | true | true | false |
| `tok_expired` | false | false | false |
| `tok_folder_nested_nodl` | true | false | false |
| `tok_folder_root_inherited` | true | true | false |
| `tok_member_file` | true | true | false |
| `tok_revoked` | false | false | false |
| `tok_suspended_member` | true | true | false |
| `tok_trashed_target` | false | false | false |

## Checks

| Phase | Check | Result | Detail |
| --- | --- | --- | --- |
| preflight | local-only environment has no Cloudflare credentials | PASS | — |
| preflight | no root .dev.vars or production secrets are read | PASS | — |
| preflight | real SQL migrations and Worker identity logic are present | PASS | — |
| preflight | real Worker migration, deployment, account and auth modules loaded | PASS | — |
| fresh-self-hosted | fresh self-hosted install applies all real migrations and allows local auth | PASS | 17 migrations |
| fresh-self-hosted | fresh self-hosted install has empty hosted identity tables | PASS | — |
| seed | seeded pre-migration workspace contains all content types, nested folders, previews, images, assets, tags and Trash | PASS | 9 files, 5 folders, 21 R2 objects |
| seed | seeded shares cover direct, inherited, multi-token, write, download-disabled, expired, revoked and Trash cases | PASS | 11 links |
| seed | D1 references match available R2 objects before any change | PASS | 0 missing |
| backup-restore | separate D1 and R2 backups restore into isolated resources with identical inventories | PASS | tables 8, R2 21 objects |
| backup-restore | independent R2 backup manifest matches live object keys, sizes and checksums | PASS | 21 objects |
| schema-expansion | real schema expansion migrations applied after backup | PASS | 12 files, 28 statements |
| schema-expansion | legacy write share downgraded to read-only without changing token, target, expiry or download policy | PASS | — |
| schema-expansion | previous Worker read queries succeed on the expanded schema | PASS | — |
| schema-expansion | expansion makes no content newly listed | PASS | 0 publications; file IDs, owners, versions and relationships unchanged |
| double-migration | registration is closed and hosted mode is configured | PASS | notable.rehearsal.invalid |
| double-migration | legacy password login is rejected at the hosted API | PASS | — |
| double-migration | local auth is disallowed in hosted mode | PASS | — |
| double-migration | old local session cookie is ignored on hosted requests | PASS | — |
| double-migration | first real Owner link binds verified GitHub ID and Clerk subject to the original D1 user | PASS | {"ok":true,"userId":"usr_legacy_owner","created":true} |
| double-migration | second migration run is idempotent with no duplicate rows or objects | PASS | {"ok":true,"userId":"usr_legacy_owner","created":false} |
| double-migration | IDs, ownership, versions, relationships, keys, checksums, Trash and tags match baseline after double run | PASS | no unexpected changes |
| double-migration | existing valid direct and inherited links remain readable without edits and never grant write | PASS | 8 valid links |
| double-migration | expired, revoked and Trash-target links stay unreadable (no lifetime extension or revival) | PASS | — |
| double-migration | no content becomes newly listed after migration | PASS | 0 publications |
| double-migration | Owner username is reserved to the original user and original R2 keys are unchanged | PASS | — |
| identity-failures | mismatched GitHub provider ID fails safely | PASS | {"ok":false,"reason":"owner_mismatch"} |
| identity-failures | ambiguous Owner (two admins) fails safely with no writes | PASS | {"ok":false,"reason":"ambiguous_owner"} |
| identity-failures | open registration fails closed for Owner linking | PASS | {"ok":false,"reason":"registration_open"} |
| identity-failures | reserved-name collision aborts without linking an identity | PASS | {"ok":false,"reason":"collision"} |
| interrupted-migration | interrupted transaction rolls back with zero identity or reservation rows | PASS | — |
| interrupted-migration | re-running migration after crash completes cleanly | PASS | {"ok":true,"userId":"usr_legacy_owner","created":true} |
| interrupted-migration | interrupted identity-only write is completed idempotently by re-run | PASS | {"ok":true,"userId":"usr_legacy_owner","created":false} |
| failed-release | Simulated hosted rollback keeps registration and local login closed and leaves D1/R2 unchanged | PASS | — |
| failed-release | failed release: previous Worker read queries still run against the expanded schema | PASS | — |
| failed-release | data recovery from separate backups succeeds independently of application rollback | PASS | — |
| failed-release | forward fix after recovery restores hosted Owner link without data loss | PASS | — |
| newer-writes | newer writes exist only in the live resource and not in the baseline backup | PASS | — |
| newer-writes | simulated data damage is confined to a disposable scratch copy | PASS | — |
| newer-writes | isolated recovery re-applies the Owner binding via real migration logic | PASS | — |
| newer-writes | recovery into isolated resources preserves and reconciles newer writes | PASS | files 10, R2 22 |
| newer-writes | live newer writes remain intact after isolated recovery | PASS | — |
| account-status | active Owner account passes hosted account check | PASS | — |
| account-status | active member account passes hosted account check | PASS | — |
| account-status | suspended member fails hosted account check immediately | PASS | — |
| account-status | suspension withdraws member share access immediately | PASS | — |
| account-status | pending deletion sets a 30-day recovery deadline and immediately blocks access | PASS | — |
| account-status | pending deletion withdraws share access without deleting R2 objects | PASS | — |
| account-status | same verified identity can recover at the inclusive deadline | PASS | — |
| account-status | recovery after the exact deadline is refused | PASS | — |
| account-status | Owner cannot request self-deletion | PASS | — |
| account-status | hosted password login fails closed for suspended member | PASS | — |
| account-status | hosted password/invite endpoints cannot establish a session | PASS | — |
| account-status | hosted registration remains closed | PASS | — |
| account-status | no legacy write grants remain in any D1 resource | PASS | — |
| evidence | sanitized evidence contains no credentials, tokens or real links | PASS | — |

## Go/no-go checklist

### Local rehearsal gates

- [x] Separate D1 and R2 backups restore into isolated resources with identical inventories — PASS
- [x] Additive schema expansion is readable by the previous Worker without content changes — PASS
- [x] Two Owner migration runs with registration closed produce no duplicate rows or objects — PASS
- [x] IDs, ownership, versions, relationships, R2 keys and checksums match the baseline — PASS
- [x] Valid direct and inherited links stay readable read-only; expired, revoked and Trash links stay closed — PASS
- [x] No content becomes newly listed and no legacy write grants remain — PASS
- [x] Ambiguous admins, mismatched GitHub ID, open registration and reserved-name collisions fail safely — PASS
- [x] Interrupted migration rolls back or completes idempotently on re-run — PASS
- [x] Worker rollback leaves D1/R2 untouched and data recovery works independently of the release — PASS
- [x] Post-backup writes survive isolated restore and reconciliation — PASS
- [x] Suspension and pending deletion withdraw access; recovery works at the inclusive deadline only — PASS
- [x] Local password/invite fallback and legacy session cookies fail closed in hosted mode — PASS

### Operator production gates (pending private verification)

- [ ] Confirm exact production Worker, domain, Clerk app, GitHub OAuth callback, D1 database and R2 bucket — PENDING
- [ ] Record release version, bindings, config and site signing secret in a private change record — PENDING
- [ ] Pause concurrent content writes, invites and scheduled purges during the consistent backup window — PENDING
- [ ] Export production D1 and take an independent R2 backup with metadata; restore into isolated Cloudflare resources — PENDING
- [ ] Produce a private inventory including original IDs, object keys, byte counts, checksums and live share statuses — PENDING
- [ ] Independently verify the configured GitHub provider ID and Clerk subject before binding the sole admin — PENDING
- [ ] Run the hosted HTTP/browser acceptance suite (T01, T09, T14, T17-T18) on a disposable hosted instance — PENDING
- [ ] Complete Owner, anonymous visitor, self-hosted and account-isolation checks before opening registration — PENDING

## Scope and limitations

- No live Cloudflare D1/R2, Wrangler dev, Clerk or GitHub OAuth network calls; heavy HTTP/browser verification is coordinated separately.
- No real production data, credentials, backup contents or live share URLs are included.
- D1 is simulated with node:sqlite and R2 with a local fixture; migrate via Wrangler against disposable Cloudflare resources before production cutover.
