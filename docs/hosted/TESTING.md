# Notable Hosted v1 — Testing and acceptance

[Product specification](./PRD.md)

## Testing Decisions

### Test boundary

Drive the Worker through HTTP against disposable local D1 and R2 bindings. This is the primary integration boundary for session verification, authorization, publication, serving HTML, assets and quotas. Exercise the same routes used by the browser and assert visible outcomes through subsequent reads, including a second account or an anonymous client. Use controlled Clerk identities and a clock for deterministic cases. Verify a real GitHub redirect and callback separately with the development instance before release.

Extend the existing Playwright smoke workflow for journeys that depend on browser history, OAuth return destinations, visible controls, layout or keyboard shortcuts. Use the existing Vitest patterns for targeted cases such as name normalization, share expiry, Markdown compatibility, upload classification, folder paths and note attachment copying. Existing tests already exercise file blob validation and R2-like attachment storage. The cross-route Worker suite is a proposed addition.

A useful test names an actor, starting state, action and observable result. Assert status, returned content, visible controls, URLs and durable outcomes. Avoid snapshots of component internals, SQL text, mock call counts or private helper structure. Set the deployment mode, role and limits explicitly for each fixture. Use synthetic data and retain no tokens in screenshots or logs.

### Acceptance matrix

| ID | Scenario | Expected evidence |
| --- | --- | --- |
| T01 | Fresh and upgraded self-hosted instances without Clerk configuration | Local bootstrap, invitation, login, password changes and logout work. Existing Home and all file types remain available. No Clerk request or hosted profile appears. |
| T02 | Hosted request with wrong host, missing credentials, invalid session, expired token, legacy cookie, password or invite | Protected operations fail closed. No local fallback or accidental new user. Valid member can navigate directly to authenticated media. |
| T03 | Owner, existing member and new user with registration closed and open | Prelinked Owner and returning users retain access. Closed registration creates no workspace. Open registration creates an ordinary member only. |
| T04 | Fresh, returning, canceled and interrupted OAuth | One login action. Only incomplete accounts need username selection. Safe internal return, logout and account switching never leak the previous workspace. |
| T05 | Username lengths 0, 1, 39 and 40, case variants, forbidden hyphens, route names, retired names and two simultaneous claims | Valid names resolve once. Invalid names give clear feedback. One concurrent claimant wins. A changed GitHub login cannot move a profile. |
| T06 | Two members request each other's documents, thumbnails, attachments, management actions and administration | No cross-account access or metadata leakage. Only the verified Owner has hosted administration and full file capabilities. |
| T07 | Create, import, upload, save, duplicate, copy folder and site asset calls using supported, mislabeled and unsupported data | Only valid supported content succeeds for regular members. Check actual image bytes. Reject generic files and HTML sites even through direct HTTP. Owner and self-hosted behavior survives. |
| T08 | Exercise storage, document, attachment and count limits just below, at and above each boundary, including concurrent writes and failures | Settings and warning match persisted usage. Attachments and Trash count. Reads and non-growing edits work at capacity. Purge frees usage. Failed requests leave no partial copy or leaked reservation. |
| T09 | Use new and legacy token URLs against file and nested folder targets, including former write grants | Reads still work until expiry or revocation. Direct calls to edit, create, upload and trash fail in both editions. Reopening shows unchanged content. |
| T10 | Exercise every access transition, cancel confirmation, regenerate tokens and expire one of multiple legacy links | Effective state matches the transition table. No extra new token on a repeated Share action. Only explicitly removed or expired links stop working. Private has no remaining public read path. |
| T11 | Publish a subtree, add children, move items in and out, cancel a bulk move and publish a child of a private parent | Confirm exposure before committing. Inherited access follows membership. Private ancestors and hidden siblings stay hidden. Breadcrumbs and counts include only visible items. |
| T12 | Claim duplicate and blank-title slugs, rename titles, change slugs and move files | Stable addresses, deterministic suffixes, no cross-owner collision. Withdrawn URLs return generic 404. A slug never redirects to a private token. |
| T13 | Load the home page, both profile views and public content without client JavaScript | HTML includes appropriate public content and metadata, with one canonical Owner profile. No private fields or rich Share previews. Token pages use noindex. |
| T14 | Warm browser and edge caches, then unpublish, suspend, expire, trash or delete | New requests cannot retrieve protected body, thumbnail, attachment, copied content or site assets through stale access. A direct public URL has the generic unavailable response. |
| T15 | Toggle downloads and try buttons, keyboard export, direct file downloads, folder ZIP and duplication | Disabled actions cannot be executed through the application. Reading remains possible. Recheck permissions at action time, including from an already open page. |
| T16 | Duplicate a permitted Public file with attachments, then change or remove the original | Recipient owns an independent Private copy with working images and usage charged once. Block unsupported content, Share sources, insufficient capacity and disabled downloads. |
| T17 | Suspend and restore a member, request deletion, recover at and after the exact deadline, then inject R2 and Clerk cleanup failures and repeat bounded scheduled runs | Pending deletion immediately withdraws sessions, publications and shares. Only the same verified identity can recover through the inclusive deadline; an independent suspension remains. Cleanup retries without restoring access, removes the full D1/R2 account graph once, preserves the retired username, never touches another account or the Owner, and cannot be reversed after cleanup starts. |
| T18 | Rehearse the migration twice, inject a failed identity match and recover after a failed Worker deployment | Original IDs, relationships, object inventory and live URLs match the baseline. No duplicate workspace. Failed verification keeps registration closed. |

### Browser journeys

- **New member** — Start at a public profile, authenticate, resolve a name conflict, complete onboarding, import a Note, paste an image and publish. Refresh as a guest after autosave. Change the slug and then make the Note Private. Verify both old addresses and asset requests.
- **Reader** — Check Grid and List on desktop and mobile, empty and missing profiles, the permanent banner, author navigation, direct slug reload, nested folder Back, Note rendering, canvas zoom and fullscreen, and direct isolated site rendering. The Owner preview alone offers layout editing.
- **Creator** — Reorder and pin public work, verify private order is unchanged, cancel and accept bulk publication, then inspect Shared and Public tabs. Verify the link and globe indicators and inherited access explanation.
- **Recipient** — Follow legacy and new file and folder links. Test with downloads on and off, including Ctrl/Cmd+Shift+S. Navigate into a nested file and return to its original folder. Confirm there is no write affordance or mutation.
- **Operator** — Verify recovery and admin actions in an isolated environment. Run the existing local invitation and workspace smoke journey again after the hosted checks.

### Release evidence

Record pass or fail per scenario, deployment mode, tested version and any failure evidence. Run formatting, lint, type checking, Vitest, Worker HTTP tests, browser smoke tests and production builds. Record the migration rehearsal and restore checks separately. These are acceptance requirements for future work. No feature implementation or successful deployment is implied by this document.
