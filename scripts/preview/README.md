# Private PR preview automation

Keep the repository variable `PREVIEW_ENABLED=false` through review and the manual pilot. Production releases remain manual. The controller only runs from the current main commit and never checks out the PR.

## Before activation

1. Restrict the GitHub environment `preview` to main. Configure environment secrets with the prefix `PREVIEW_` followed by each of `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `CLERK_ISSUER`, `CLERK_SECRET_KEY`, `CLERK_PUBLISHABLE_KEY`, `CLERK_JWT_KEY`, `CLERK_USER_ID`, `OWNER_GITHUB_ID` and `SESSION_SECRET`. Use a dedicated random signing secret and Clerk Development credentials. The Clerk user and GitHub ID identify the synthetic Owner. Keep production credentials out of this environment.
2. Verify wildcard Cloudflare Access, the dedicated notable-preview parent Worker, disabled alternate origins, and token access for Worker previews, D1 and R2. Only admit trusted contributors. Preview Worker code can access its own runtime bindings and Development credentials.
3. Inventory existing PR resources, including the manual PR 63 pilot. Retire them with separate approval or account for them in the ledger before activation. Never initialize an empty ledger while previews exist.
4. Create a private control bucket named `notable-preview-control` with no public URL, expiration rule or PR Worker binding. Initialize `state-v1.json` to an empty JSON array only after confirming there are no live resources. Back up this object before maintenance. A missing object stops the controller. Only the serialized workflow may write the ledger.
5. After review and rollout approval, merge to main, enable the switch and test with a same-repository feature PR. Verify authentication, binding isolation, an update, cleanup and promotion before expanding use.

## Operations

The original Access probe occupies one slot as `{"prNumber":1,"status":"probe","createdAt":<epoch milliseconds>}`. The controller never updates, comments on or destroys this reservation. Remove it from the ledger only after separately retiring the probe and verifying its absence. A draft manual pilot uses a paused row with the deployed merge SHA, matching PR head, migration revision and original expiry. Its URL remains available while updates are paused.

An unavailable build keeps its original queue position. On each run, ready builds can use free slots in FIFO order while unavailable builds wait for a later run. A failed retry retains the existing expiry and slot until verified cleanup. Successful deployment or an explicit extension renews the lifetime.

On empty D1, a retry reads each existing R2 object and compares its bytes with the synthetic fixture before writing missing objects. Unknown or changed data prevents publication without a matching Owner. Once D1 contains application data, retries preserve edits and deletions. Investigate mismatches before considering a confirmed reset.

The unprivileged build checks the PR, labels, files, CI and merge parents. Drafts, forks and bots are excluded. Use `preview` to include a documentation-only change. The `skip-preview` label takes precedence and pauses updates to an existing preview.

**Manage private previews** reconciles on build completion, closure, conversion to draft and hourly. A single PR comment tracks the current URL, queue or failure and expiry. Three occupied slots include paused, failed and cleanup-pending resources. The oldest eligible queued PR gets the next verified free slot. A deployment starts a 14-day lifetime. The comment warns during the last 48 hours.

Run the workflow on main with `sync` to reconcile, or supply a PR number and choose `pause`, `resume`, `extend` or `redeploy`. A current successful build is required to deploy. If the artifact expired or main advanced, refresh the PR branch and build again. Migration changes require a reset. Both `reset` and `destroy` require the exact confirmation `pr-N`. These actions delete preview data. Reset requests a fresh deployment. A failed cleanup retains the slot until the Worker preview, bucket and database are confirmed absent.

To freeze all automation, disable the switch and cancel any running controller. This also stops expiry. Restrict Access separately for immediate lockdown. Check the ledger against Cloudflare before resuming. Never remove a reservation just to free capacity.
