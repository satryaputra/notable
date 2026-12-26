# Notable Hosted v1 — Data model and access rules

[Product specification](./PRD.md)

## Ownership and persistence

Treat the following as logical data contracts. Adapt the physical schema to the existing D1 and Drizzle conventions. Add fields, indexes and relationships in a sequence the previous Worker can tolerate during rollout.

| Record | Invariant |
| --- | --- |
| Workspace user | Keep the original internal ID. Files, folders, tags, shares and account state continue to reference it. Local email and password authentication remain available only in self-hosted mode. |
| Hosted identity | Enforce a unique Clerk subject and verified GitHub provider ID per linked workspace user. Use a stable provider identity for the Owner. Username, avatar and email are attributes, never authorization keys. |
| Username claim | One normalized name per hosted user, unique across active and retired names. Reserve application routes, protected names and the Owner name before general registration. Permanent deletion leaves a minimal name reservation. |
| Publication | Identify a live target by owner, target type and target ID. Track the effective slug, download policy, direct or inherited source, public pin and position. Scope slug uniqueness to the owner across both files and folders. |
| Share grant | Preserve token, target, owner, expiry, revocation and download choice. Read is the only effective visitor permission. New grants allow at most one active direct token per target. Grandfather multiple existing tokens until expiry, replacement or revocation. |
| Usage | Track charged bytes, file count, folder count and outstanding reservations per hosted member. Include attachment objects that have no standalone file row. Reconcile D1 counts with R2 objects after interrupted writes. |
| Account lifecycle | Track suspension independently from pending deletion, recovery deadline and purge progress. Preserve state across retries. The hosted Owner cannot be suspended or deleted through member controls. |

Existing local records require a password hash and a unique email. Extend the model so a hosted identity needs no usable local password. Preserve the local credential contract for self-hosters. An email collision or ambiguous identity must stop linking without mutating either workspace. Preserve original file IDs, R2 keys, attachment references and share targets.

## Access transitions

The three choices in the Share dialog describe effective access. Private means only the creator can open the item. Share grants unlisted read access by token. Public grants read access through a profile and slug. An active direct token and a public listing must never be presented as separate simultaneous access choices for the same item.

| Change | Result after success |
| --- | --- |
| Create or duplicate outside a published or shared folder | Private by default. A visitor's duplicate always starts in a private destination. |
| Private to Share | Issue a fresh opaque token with optional expiry and download policy. |
| Share to Share | Reuse the current token for normal edits. Regenerate explicitly revokes the previous grant and issues a fresh token. |
| Private to Public | Claim a unique slug and show the item on the profile or inside its public parent. |
| Share to Public | Confirm withdrawal of previous direct links. Publish and revoke them together. Keep the original access intact on cancellation or failure. |
| Public to Share | Withdraw the public address and listing, then issue a fresh token. A previously visible slug must never redirect to a secret link. |
| Share or Public to Private | Remove every direct visitor grant and public listing. Block the change if an ancestor would still grant access and explain how to resolve it. |
| Last Share token expires or is revoked | The target becomes Private unless another effective grant, including an ancestor, still covers it. |
| Public title changes | Preserve the URL. Explicit slug edits warn about link breakage and retire the previous URL. |
| Trash, suspension or pending account deletion | Stop serving affected content, including descendants and derived assets. Re-evaluate all permissions on recovery. Revoked and expired grants remain invalid. |

- Apply changes atomically from the reader's perspective. Reject conflicting claims and retryable failures without exposing a half-completed transition. Never use a slug as a credential.
- A Public folder publishes its live subtree, including future additions. A Share folder grants token access only within its live subtree. Validate membership for each child and attachment request. Never resolve a name outside the authorized subtree.
- Before a move or folder publication, show the affected scope, including descendants, new exposure and any conflicting direct links. Confirm changes that widen access. If unresolved direct grants conflict with the target policy, require explicit resolution. Never revoke or expose unrelated items silently.
- Moving an item out removes access inherited only from the old parent. Preserve independent direct publication where applicable. Re-evaluate the destination. An item must not be labeled Private while reachable through any ancestor.
- Generate slugs from titles on first publication, with a usable fallback for an empty normalized title. Resolve collisions deterministically with suffixes such as -2 and -3. Validate manual edits against the same namespace. Keep the URL independent of folder nesting.
- A private ancestor stays invisible when a child is explicitly published. Show that child at the first visible level and never reveal hidden ancestors in breadcrumbs, counts, cards, metadata or previews.

## Retention and recovery

- Suspending a member blocks workspace sessions and all public and token access immediately. Unsuspending re-evaluates the surviving grants and current item state.
- Hosted administration is authorized only for the account linked to `OWNER_GITHUB_ID`. Its inventory reads GitHub identity, username, last login and per-account file, storage and publication totals in one D1 query. Suspension and restoration preserve content and grant rows; the Owner cannot be suspended or deleted through member administration.
- Confirm self-deletion, hide the account immediately and allow recovery by the same verified identity through the exact 30-day deadline. Recovery must not bypass a suspension. Reject recovery once permanent cleanup starts.
- `hosted_account_deletions` records the recovery deadline, cleanup-start marker, R2 file cursor and durable cleanup phase. Start cleanup only after the deadline, process a bounded file batch per scheduled run, and advance phases only after each external cleanup succeeds. R2 deletion is retried idempotently; Clerk 404 means the identity is already gone.
- At expiry remove the account's D1 content and R2 objects, including scene blobs, thumbnails, note attachments and static-site assets. Remove shares, publications, folders, tags, quota state and identities. Retire the username with a minimal permanent reservation. Retry failures without re-enabling access or freeing the username. Keep the existing Trash purge separate from account cleanup.
