# Notable Hosted v1 — GitHub sign-in, public profiles and read-only publishing

**Product specification** · Hosted v1 · Scope agreed for implementation planning.

## Problem Statement

People who want to try Notable need an invitation or their own Cloudflare deployment. A creator can send a link to one document, but has no public collection to point readers to. Visitors following a link can encounter editing controls when they only need to read. The operator needs to open registration without turning the free service into an unrestricted file host or losing the original workspace.

Self-hosters still need a complete workspace that runs without a Clerk account. The existing owner's files, attachments, folder hierarchy, working links and admin access must survive the change.

## Solution

On notable.satryaputra.com, use one **Continue with GitHub** flow through Clerk. Claim a permanent username once, work privately in the dashboard and choose exactly who can find each item. The owner's public profile doubles as the home page. Anyone can read published work, and a recipient can open an unlisted link without an account. Only the workspace owner can change the original content.

Self-hosted installations keep local authentication and the full workspace. Both editions use read-only visitor links. The hosted service adds public profiles, publication URLs, account management and limits for regular members.

In this specification, **Owner** means the sole operator of the official hosted deployment. A **creator** owns the content in their own workspace. An ordinary **member** can be a creator. A **reader** may be signed out. The Owner's administrative role does not grant editing rights to another creator's work.

| Access | Who can read | Address | Discovery |
| --- | --- | --- | --- |
| Private | Creator only | /f/:id for the file editor | Private workspace only |
| Share | Anyone with an active link | /share/:token | Unlisted, excluded from indexing |
| Public | Anyone | /:username/:slug | Listed on the hosted profile and eligible for indexing |

## User Stories

### Sign-in and identity

1. As a visitor, I want to try Notable with my GitHub account, so that I can start without an invitation or another password.
2. As a returning member, I want the same sign-in action to reopen my dashboard, so that I never have to pick between registration and login.
3. As a new member, I want my GitHub avatar and username suggested with a live URL preview, so that I can recognize the account and choose my own address.
4. As a new member, I want immediate availability feedback and a clear permanence warning, so that I can choose an available name confidently.
5. As an interrupted registrant, I want to resume username selection after signing in again, so that I can finish without a duplicate account.
6. As a member, I want my Notable address and files to survive a GitHub rename, so that my existing links keep working.
7. As a member on a shared device, I want logout to clear my session and private workspace state, so that the next person cannot see my content.
8. As a self-hoster, I want password login, admin bootstrap, invites and password management to keep working, so that I can run independently of Clerk.

### Workspace and limits

9. As a member, I want the familiar dashboard, Projects and folders, so that I can organize work without learning another application.
10. As a member, I want to create and import Notes, Whiteboards and Diagrams, so that I can bring existing work with me.
11. As a member, I want to paste supported images into my work, so that I can illustrate a note without a separate file host.
12. As a member, I want to see storage, file and folder usage in Settings and an early warning on the dashboard, so that I can plan cleanup.
13. As a member at capacity, I want to keep reading, shrinking and removing content, so that reaching a limit cannot lock me out.
14. As a member, I want to know that Trash consumes space until purge, so that I understand when capacity becomes available.
15. As the hosted Owner, I want to retain HTML sites and generic uploads, so that I can continue using all existing projects.
16. As a self-hoster, I want my existing file types and limits preserved, so that hosted service policies do not constrain my installation.

### Access and publishing

17. As a creator, I want new work to start Private, so that drafts stay visible only to me.
18. As a creator, I want one Share dialog to show effective access, so that I can tell whether an item is Private, shared by link or listed publicly.
19. As a creator, I want to copy, expire, regenerate or stop a Share link, so that I can control access without publishing the item.
20. As a recipient, I want my existing unexpired link to keep working in read-only mode, so that I need no replacement link.
21. As a creator, I want a readable URL generated from the title, so that I can publish without composing an address.
22. As a creator, I want renaming a file to preserve its link and editing the slug to warn me, so that I know which action breaks an old URL.
23. As a creator, I want to see when autosave updates a Public item, so that I know readers can see the latest saved version.
24. As a creator, I want to publish a folder once, so that its current and future contents appear in a navigable collection.
25. As a creator, I want confirmation before a move exposes private work, so that dragging one or many items cannot silently publish them.
26. As a creator, I want to identify inherited access and remove it by moving an item out, so that the parent folder cannot silently keep it available.
27. As a creator, I want making an item Private to withdraw external access, so that saved links cannot continue opening it.
28. As a creator, I want to control downloads and exports, so that I decide when Notable offers reusable copies.
29. As a creator, I want separate Shared and Public collections, so that I can audit unlisted links and published work independently.
30. As a creator, I want public pins and ordering independent of my workspace, so that I can curate my profile without rearranging private work.

### Reading and discovery

31. As a visitor, I want to see the Owner's actual publications on the home page, so that I can explore the product before signing in.
32. As a reader, I want a profile with an avatar, username and Grid or List view, so that I can browse on desktop or mobile.
33. As a reader, I want a clear empty profile, so that I can distinguish an existing creator from an unavailable address.
34. As a reader, I want folder breadcrumbs and Back to restore the exact folder, so that I can continue where I left off.
35. As a reader, I want a rendered Note with readable code, images and diagrams, so that I can read without using an editor.
36. As a reader, I want to pan, zoom and enter fullscreen on Whiteboards and Diagrams, so that I can inspect large drawings.
37. As a visitor, I want a published HTML site to open directly, so that I can use the site without seeing management controls.
38. As a reader, I want a stable link to an individual item and its author's public profile, so that I can revisit the item and discover related work.
39. As a Share recipient, I want a focused viewer with expiry information, so that I know how long the link works.
40. As a signed-in reader, I want to duplicate eligible Public files privately, so that I can adapt a template without altering the original.
41. As a creator, I want search and link previews for public content only, so that discoverability follows my publication choices.
42. As a creator, I want to preview my profile and jump to its layout controls, so that I can verify what visitors see.

### Operations and account lifecycle

43. As the hosted Owner, I want member activity, usage and publication counts in one place, so that I can operate the free service.
44. As the hosted Owner, I want to suspend an account and hide all its externally available work immediately, so that I can respond to abuse without deleting data.
45. As a member, I want to confirm account deletion and have 30 days to recover, so that a mistake need not destroy my workspace.
46. As a former member, I want my username to stay reserved after deletion, so that another account cannot inherit my public identity.
47. As the existing Owner, I want my verified GitHub identity linked to my original workspace, so that I retain every file, link and privilege.
48. As an operator, I want to keep registration closed while I verify the migration, so that I can stop a faulty rollout before new members join.
49. As a maintainer, I want to run both modes with isolated local data, so that I can test hosted changes without touching production or breaking self-hosting.
50. As an operator, I want a verified backup and a rehearsed recovery procedure, so that I can restore data and access independently of a Worker release.

## Implementation Decisions

The first release keeps one codebase, separates hosted and self-hosted identity, and removes visitor editing from both. Access belongs to the item and its folder hierarchy. Public profiles and unlisted links have different addresses and discovery rules.

- [Architecture](./ARCHITECTURE.md) — Deployment modes, trust boundaries, route contracts and quotas.
- [Data model and access rules](./DATABASE.md) — Identity, visibility transitions, inheritance and retention.
- [User flows](./USER-FLOWS.md) — Onboarding, dashboard, publishing and reading.
- [Implementation plan](./IMPLEMENTATION-PLAN.md) — Four phases, dependencies and exit checks.
- [Migration and recovery](./MIGRATION.md) — Owner linking, backup, release gates and rollback.

## Testing Decisions

Test observable behavior at the Worker HTTP boundary with local D1 and R2. Use Playwright for multi-page browser journeys and Vitest for focused rules. The [acceptance matrix](./TESTING.md) defines the scenarios and required evidence.

## Out of Scope

- Hosted passwords, invitations, alternate identity providers, multiple hosted admins or a self-hosted Clerk dependency.
- Collaborative editing, anonymous writes and per-link edit permissions in either edition.
- Hosted public profiles for self-hosters, username changes, custom domains per user, bios, social links or a separate marketing home page.
- Draft publication versions, a separate Publish changes step, and preserving old URLs after an explicit slug edit.
- Member-hosted HTML sites, arbitrary file hosting, paid plans, team workspaces and guarantees against copying content already displayed in a browser.
- Creating implementation tickets, provisioning infrastructure, changing repository settings, migrating live data or deploying as part of this specification.

## Further Notes

The repository is the source of truth for this specification. GitHub Issues is reserved for future implementation tickets. Keep the seven documents together when changing behavior. Each future ticket should reference its phase and acceptance scenarios.

The visual reference is [Doop page 07 · Notable · Cloudflare D](https://doop.design/c/_aIAomXV7X?page=oNM-DouBgr). The permanent profile banner supersedes the earlier dismissible concept. Read-only visitor links supersede earlier edit permissions in both editions. The pre-existing workspace remains private except for its existing Share grants and items the Owner explicitly publishes.
