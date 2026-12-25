# Notable Hosted v1 — Implementation plan

[Product specification](./PRD.md)

## Coverage for future tickets

Use the story numbers in the [PRD](./PRD.md) and scenario IDs in the [acceptance matrix](./TESTING.md). A scenario may cover work across phases.

| Phase | User stories | Acceptance scenarios |
| --- | --- | --- |
| 1. Foundation | 1–2, 6–8, 20, 49 | T01–T04, T06, T09, T15 |
| 2. Workspace and accounts | 3–5, 9–16, 43–46 | T03–T08, T17 |
| 3. Publishing | 17–42 | T09–T16 |
| 4. Migration and release | 47–50 | T01–T18, including the [recovery rehearsal](./MIGRATION.md) |

## Phase 1 — Foundation

**Goal** — Run either edition safely from the same source and rehearse the identity transition without writing to production.

- [ ] Separate default self-hosted configuration from the official hosted deployment. Retain the standard local development workflow and add the planned pnpm dev:hosted workflow with isolated test data.
- [ ] Add compatible D1 structures for hosted identity and claims. Protect the Owner mapping and the route namespace.
- [ ] Add Clerk GitHub OAuth, Worker session verification and capability checks. Prove the self-hosted build runs without Clerk credentials.
- [ ] Deliver the read-only visitor policy to both editions. Preserve existing tokens and expiry, reject writes and cover downloads, keyboard export and nested navigation.

**Exit check** — A self-hosted admin can invite and authenticate a member. A hosted test user can authenticate only through GitHub. The previous deployment can still read the migrated schema. No live service has been switched.

## Phase 2 — Workspace and accounts

**Goal** — Support complete hosted account journeys with enforced resource limits.

- [ ] Implement username selection, interruption recovery, dashboard routing, public profile links and logout.
- [ ] Enforce supported file types, document sizes, image validation, usage accounting and quotas on every write path. Expose usage and warnings.
- [ ] Add sole-Owner administration, suspension, confirmed account deletion, the recovery window and retryable cleanup.
- [ ] Verify cross-account isolation with regular members, the Owner and direct API requests.

**Exit check** — Concurrent claims cannot duplicate a name. Concurrent uploads cannot exceed quotas. A suspended member loses all access while the original workspace stays intact.

## Phase 3 — Publishing

**Goal** — Ship a complete guest experience and predictable access changes.

- [ ] Add the Share dialog, transition rules, folder inheritance, bulk confirmation, slug claims, live publication and private duplication.
- [ ] Build the Public collection, independent pins and ordering, profile preview and two profile layouts.
- [ ] Add public readers, folder navigation, SSR, metadata, isolated site rendering and unavailable pages.
- [ ] Check anonymous, signed-in and creator views on desktop and mobile. Test direct entry and navigation after revocation against warmed caches.

**Exit check** — The full journey from private creation through sharing, publication and withdrawal passes. Profile visitors never see private ancestors or unlisted work. No legacy token permits a mutation.

## Phase 4 — Owner migration and release

**Goal** — Preserve the original workspace and prove hosted behavior before opening registration.

- [ ] Pass format, lint, type, unit, Worker integration, browser smoke and production build checks for both modes. Rehearse migration and rollback on disposable data.
- [ ] Verify backups, deploy compatible changes with registration closed and link the verified Owner to the existing internal identity.
- [ ] Compare inventories, test old links and open representative live content. Confirm both public home addresses show only intentionally published content.
- [ ] Open registration only after the migration checklist passes. Verify a new account is a regular member with a private, empty workspace. Monitor sign-in, quota failures, storage, cleanup and public request errors.

**Exit check** — Owner sign-off on data continuity, registration behavior and both deployment modes. Record verification evidence without credentials, real tokens or private content.

## Delivery boundaries

These phases describe implementation order. Do not merge incomplete changes into the automatically deployed production branch without isolating them behind safe configuration. Keep the registration switch closed until release checks pass. Track future implementation work as separate GitHub tickets referencing the relevant phase and acceptance checks. This specification does not create tickets or authorize deployment.
