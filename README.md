# Notable

[Notable](./docs/brand/README.md) is a fork of [Inkwell](https://github.com/ThilinaTLM/inkwell).

Notable is a self-hosted workspace for notes, HTML sites, [Excalidraw](https://excalidraw.com/) and
[draw.io](https://www.drawio.com/) diagrams, built to run entirely on
Cloudflare. File blobs live in **R2**, the metadata index lives in **D1**,
and a single **Worker** serves both the React SPA and the API. No servers
to babysit, no egress fees.

> The whiteboard uses [Excalidraw](https://github.com/excalidraw/excalidraw).
> Its drawing tools, hand-drawn style and file format come from that project.
> You can support the team through [Excalidraw+](https://plus.excalidraw.com/)
> or contribute to the open-source project.
>
> Design ideas were also borrowed (with thanks) from
> [ExcaliDash](https://github.com/ZimengXiong/ExcaliDash),
> [excalidraw-persist](https://github.com/ozencb/excalidraw-persist), and
> [excalidraw-full](https://github.com/BetterAndBetterII/excalidraw-full).

## Why this exists

The free Excalidraw web app keeps your drawings in browser local storage —
one canvas at a time. Excalidraw+ solves the multi-file problem but is a
hosted paid product. Notable keeps multiple drawings and notes in folders on your own Cloudflare account.

## Features

- **Home and projects.** Open recent files and pinned projects, or start
  a note, whiteboard, diagram or HTML site. Upload files from the header.
  Projects are top-level folders with an icon, colour, description, status
  and optional pin. Files created on Home start outside any folder.
- **Files hub** (`/files`) includes All, Starred,
  Shared links and Trash tabs. Trash has restore, *Delete forever*, *Empty
  trash* and an automatic purge after 30 days.
- **Cards and List layouts** for every collection, remembered per device.
  Items are sorted by recently edited, folders first. Multi-select (click,
  ⌘/Ctrl-click, ⇧-click, rubber band, ⌘A), inline rename, drag-and-drop
  move (onto folders, breadcrumbs, sidebar projects or All files) and
  cut/copy/paste. Double-click opens; ⌘/Ctrl-click opens a new tab.
- **Responsive.** Desktop first; on small screens the sidebar becomes a
  drawer and a bottom bar gives Home, Recents, New, Search and Files.
- **Command palette** (⌘K / Ctrl+K) searches files, projects and commands;
  the **shortcut sheet** (`?`) lists the key bindings. Moves, renames,
  stars and trashing can be undone (⌘Z or the toast's *Undo* button).
- **Any file, not just diagrams.** Drop or upload anything: Excalidraw,
  draw.io, Markdown/text and `.zip`/HTML bundles (Static sites) open in
  their editors, and every other type is stored as a generic file with an
  inline viewer (images, PDF, text) and a download. Conflicts keep both
  copies; an upload tray tracks progress.
- **Editors** share one header with title, save status, share, an export
  dialog with the formats that fit the file kind, and a **Present** mode
  for whiteboards (fullscreen, laser pointer, frames as slides).
  Kinds: Excalidraw, draw.io, **Markdown** via [CodeMirror](https://codemirror.net/)
  with GFM, Mermaid and TeX previews, and **Static sites**.
- **Share links** for individual files or whole folder subtrees, read-only,
  with optional expiry and downloads, managed from *Files → Shared*.
- **Settings** is one page: Profile & password, Appearance (theme,
  editor fonts), Admin (users and invites, admins only) and About.
- **Email + password auth**, invitation-only signup (invites can carry a
  note), super-admin bootstrap
- Client-rendered SVG thumbnails, debounced autosave, optimistic concurrency
- Duplicate files and whole folders (including R2 blobs, thumbnails and
  static-site assets)

## Architecture

```
Browser (React + Excalidraw + CodeMirror)
   │
   │  fetch (HttpOnly cookie session)
   ▼
Cloudflare Worker  ──►  R2  file blobs + SVG thumbnails
                   ──►  D1  metadata index (users, folders, files, tags, shares)
```

Key choices:

- **R2 holds the bytes, D1 holds the index.** Listing the dashboard never
  hits R2 — D1 returns metadata in milliseconds. R2 is only touched on open
  and save.
- **Static-site files** are multi-asset bundles: the canonical JSON blob
  is a *manifest* listing every uploaded file, and each asset lives at
  `static-sites/{id}/{relpath}` in R2. The Worker serves them through a
  signed `/sites/...` (owner) and `/shared/...` (share-token) routes so uploaded JS
  cannot read session cookies or call `/api/*` as the owner. See
  [`worker/services/static-site.ts`](./worker/services/static-site.ts)
  and [`worker/routes/render.ts`](./worker/routes/render.ts).
- **Markdown is stored as source**, not an editor-specific syntax tree. The
  CodeMirror editor and unified/remark preview support GFM, Mermaid diagrams,
  KaTeX formulas and highlighted code. Legacy BlockNote blobs are converted in
  the browser when first opened and remain untouched until the user saves.
- **Optimistic concurrency** via an integer `version` column and `If-Match`.
- **Client-side SVG thumbnails** (`exportToSvg` on a debounce). No
  server-side rendering required.
- **Static SPA served by the Worker via the `[assets]` binding.** One
  deploy unit, one URL.
- **Trash is a soft delete.** `files` and `folders` carry `deleted_at` and
  `trashed_via`. Trashing a folder marks its whole subtree, and every read
  path filters trashed rows, so share links to trashed items return 404.
  Restoring puts an item back in its original folder. If that folder is
  gone, is itself trashed, or the move would exceed the maximum folder
  depth, the item moves outside any folder. A daily cron (`0 4 * * *`, the
  `scheduled` handler in `worker/index.ts`) permanently purges items that
  were trashed more than 30 days ago, cleaning up R2 first.
- **Stars** are a `starred_at` timestamp on files and folders.
- **Bulk item API** for mixed file/folder selections:
  `POST /api/items/{move,trash,restore,purge,star,duplicate}` (at most 500
  refs per request; each request runs as one D1 batch), plus
  `GET`/`DELETE /api/trash`.
- **Uploads.** Files are classified in the browser. Excalidraw goes through
  `/api/files/import`; draw.io and Markdown are created and then saved;
  static sites use the assets/zip endpoints; everything else goes to the raw
  upload endpoint as a generic file.
- **Front end:** a single command registry (`src/lib/commands/`) drives the
  keyboard shortcuts, context menus, the command palette and the shortcut
  sheet. Item operations are implemented once, in
  `src/features/actions/useItemActions.ts`, with optimistic cache updates
  and undo. App-wide dialogs are mounted once, in `src/features/dialogs/`.
  Device-local explorer preferences live in `src/lib/explorerPrefs.ts`.

The API surface lives under `/api/*` in [`worker/`](./worker); the SPA
lives in [`src/`](./src). Routes and schemas are the source of truth — see
the code rather than this README.

## Quick start

Prerequisites: Node 20+, pnpm, a Cloudflare account, and
[wrangler](https://developers.cloudflare.com/workers/wrangler/install-and-update/).

```bash
pnpm install                     # also installs the repo Git hooks
pnpm drawio:assets               # optional but required for draw.io files
wrangler login

# 1. Provision your own storage
wrangler r2 bucket create notable-self-hosted
wrangler d1 create notable-self-hosted   # paste the printed database_id into wrangler.toml

# 2. Apply migrations
pnpm db:migrate:local              # local dev
pnpm db:migrate:remote             # production

# 3. Set secrets (production)
wrangler secret put SUPER_ADMIN_EMAIL
wrangler secret put SUPER_ADMIN_PASSWORD
wrangler secret put SESSION_SECRET   # 32+ random bytes; e.g. `openssl rand -hex 32`

# 4. Develop (two terminals)
pnpm dev:worker                    # wrangler dev on :8888
pnpm dev                           # vite on :3838

# 5. Deploy
pnpm drawio:assets               # ensure ./public/drawio exists before building
pnpm deploy
```

For local dev, copy `.dev.vars.example` to `.dev.vars` and adjust. The
super-admin row is created lazily on the first login attempt that matches
`SUPER_ADMIN_EMAIL` + `SUPER_ADMIN_PASSWORD`. Further accounts come in via
single-use invite links generated from *Settings → Admin*.

## Deployment modes

Notable runs in one of two explicit modes from the same checkout. When
`DEPLOYMENT_MODE` is absent it defaults to `self-hosted`. An explicit blank or
non-canonical value (for example `""`, `"TRUE"` or `" hosted "`) is rejected
and fails closed.

| Setting | Default / contract |
| --- | --- |
| `DEPLOYMENT_MODE` | Absent defaults to `self-hosted`. Only exact `self-hosted` or `hosted` are accepted; anything else fails closed with `503`. |
| `HOSTED_DOMAIN` | Required in hosted mode: a hostname (defaults to `https://`) or an explicit origin. `http://` is allowed only for loopback (`localhost`, `127.0.0.1`, `[::1]`). An explicit port is optional and recommended for local development. The Worker validates the request scheme, hostname, port and `Host` header exactly, and rejects a supplied mismatched browser `Origin` on `/api/*`. |
| `REGISTRATION_ENABLED` | `false` by default; only the exact value `true` opens hosted registration. Keep it closed until hosted release checks pass. |
| `OWNER_GITHUB_ID` | Stable GitHub numeric user ID of the sole hosted Owner. Never exposed to the client. |
| `CLERK_PUBLISHABLE_KEY` | Hosted only. Safe to expose to the browser through `GET /api/config`. |
| `CLERK_SECRET_KEY` | Hosted Worker secret. Never expose it to the client. |
| `CLERK_JWT_KEY` | Hosted Clerk PEM public key used to verify session JWTs. Escape newlines as `\n`. |
| `CLERK_ISSUER` | Expected Clerk token issuer for the hosted instance. |
| `CLERK_API_URL` | Optional Clerk Backend API origin. Tests point this at a local mock; leave unset in real environments. |
| `MAX_STORAGE_MB` / `MAX_DOCUMENT_MB` / `MAX_ATTACHMENT_MB` / `MAX_FILES` / `MAX_FOLDERS` | Hosted member limits default to `100` / `10` / `5` / `500` / `100`. Storage includes note attachments, copies and Trash until purge. Settings shows storage, file and folder counts, and the dashboard warns at 80% storage. The Owner and self-hosted users retain the existing safety caps. |

All visitor share links are read-only in both editions. Legacy `write` rows
are normalized to read at runtime and by migration `0005_read_only_shares.sql`;
token-based writes are rejected by the Worker. Owner-editing in the workspace
is unchanged.

### Self-hosted (default)

- `wrangler.toml` contains only self-hosted defaults. It has no official hosted
  domain, no official storage bindings and no secrets. Replace the placeholder
  D1 `database_id` and resource names with your own before deploying.
- Existing production deployments use the explicit `wrangler.production.toml`
  (the original self-hosted bindings and `notable.satryaputra.com` custom
  domain, pinned to `DEPLOYMENT_MODE = "self-hosted"`). `pnpm deploy:production`
  uses that config, never the placeholder values in `wrangler.toml`.
- Admin bootstrap, invitations, password changes, Home and all file types work
  without Clerk credentials or network calls.
- `GET /api/config` publishes only safe client configuration:
  `{ "mode": "self-hosted", "hostedDomain": null, "registrationEnabled": false }`.

### Hosted rollout on the existing production site

The plan is to open `notable.satryaputra.com` to new members through GitHub
sign-in with Clerk. The existing Worker, domain, D1 database and R2 bucket
stay in place. Only development and migration rehearsals use isolated resources.

This checkout implements [hosted GitHub sign-in](https://github.com/satryaputra/notable/issues/18)
and [Owner identity linking](https://github.com/satryaputra/notable/issues/19)
against isolated local data. The live production site still uses local login
because the hosted production switch is pending. Switching production now would
lock the Owner out.

Before opening registration:

1. Back up production D1 and R2, including object metadata. Test the restore
   in isolation and compare it with the original inventory.
2. Keep registration closed while linking the verified GitHub identity through
   Clerk to the **existing D1 user ID**. Preserve ownership, file and folder IDs,
   R2 keys, attachments, Trash and active share URLs.
3. Verify the Owner can sign in and access the original private workspace.
   Compare the inventory again and confirm a test member has a separate
   workspace with no access to private Owner data.
4. After Owner acceptance, enable registration and verify that a new member
   can join through GitHub without an invitation.

### Current hosted behavior

- `wrangler.hosted.toml` is a local-development config. It sets
  `DEPLOYMENT_MODE = "hosted"`, `HOSTED_DOMAIN = "http://localhost:5113"` and
  `REGISTRATION_ENABLED = "false"`, with placeholder local D1/R2 bindings. It
  declares no route or custom domain and references no production Worker,
  database, bucket or domain. `pnpm deploy:hosted` is a guard that exits with an
  error, and there are no remote hosted migration scripts. Hosted production
  deploys use `wrangler.hosted.production.toml` through a manual, main-only
  release workflow (`.github/workflows/deploy.yml`); there is no automatic push.
- The Worker enforces `HOSTED_DOMAIN` before routing, including the SPA and its
  assets. Wrong scheme, host, port or `Host` receives `403`, and a mismatched
  `Origin` on hosted `/api/*` receives `403`. Missing/invalid hosted config
  returns `503` instead of falling back to self-hosted behavior.
- Hosted mode authenticates with a Clerk session (`__session` cookie or
  `Authorization: Bearer`). The Worker verifies the session JWT with
  `@clerk/backend` (`jwtKey`, `issuer`, `authorizedParties`), loads the Clerk
  user, and requires a verified GitHub external account. It then resolves the
  stable GitHub provider ID onto a D1 `hosted_identities` row. Legacy
  `inkwell_session` cookies, password login, invite peek/acceptance and
  password changes are rejected. There is no local fallback.
- Unlinked GitHub identities cannot create a workspace while
  `REGISTRATION_ENABLED` is not `true`. A GitHub handle change updates only
  the stored login attribute; ownership stays on `user_id` / `github_id`.
- Successful hosted sign-in opens `/dashboard` or a validated internal
  destination. Home links, commands and fallbacks use `/dashboard` in hosted
  mode. Logout and account switching clear Clerk and the private query cache.
- `GET /api/config` in hosted mode adds `clerkPublishableKey` and never
  includes secrets, raw env or bindings. Self-hosted config is unchanged and
  does not load Clerk.

### Hosted GitHub callback (real development instance)

Deterministic tests mint local JWTs and mock the Clerk Backend API. Exercise
the real GitHub redirect separately:

1. Create a Clerk development instance. Enable GitHub as the only sign-in
   method. Disable email/password and other social providers. Keep sign-up
   restricted if the dashboard allows it; Notable still refuses unlinked
   identities while registration is closed.
2. Add GitHub OAuth credentials in Clerk. Copy the Clerk **Authorization
   Callback URL** into the GitHub OAuth app.
3. In Clerk, set allowed origins and redirect URLs to
   `http://localhost:5113`, including `/login` and `/login/sso-callback`.
4. Use `.dev.vars.hosted.example` as a guide for the Git-ignored
   `.dev.vars.hosted` file. Set `CLERK_ISSUER` to the instance Frontend API
   URL and `CLERK_JWT_KEY` to the PEM public key. Set `OWNER_GITHUB_ID` to
   the verified numeric GitHub account ID used in step 6. The CLI flag
   `--owner-github-id` applies only to the linking command. Restart
   `pnpm dev:hosted` after changing the Worker settings.
5. Apply all migrations with `pnpm db:migrate:hosted:local`. Use an isolated
   local workspace with exactly one existing admin for the rehearsal.
6. Link the existing Owner locally, with registration closed, using the
   configured GitHub numeric ID and Clerk subject. Do not match by email,
   username or first login:

   ```bash
   pnpm hosted:link-owner -- --local --persist-to .wrangler/hosted \
     --clerk-user-id user_xxx --github-id 123456 --owner-github-id 123456 \
     --github-login satryaputra
   ```

   Replace `user_xxx` and both occurrences of `123456` with the Clerk subject
   and verified numeric GitHub ID for the same account. The command is
   idempotent for the same triple, reserves the public name
   `satryaputra` to the original user ID, and refuses `--remote`.
7. Open `http://localhost:5113/login`, choose **Continue with GitHub**, and
   confirm the return lands on `/dashboard` or the original internal path.
   Canceling the GitHub screen must return to a usable `/login` page.

`linkHostedOwnerIdentity` binds the configured verified GitHub ID and Clerk
subject to the existing sole-admin user ID. It fails closed on
`owner_mismatch`, `ambiguous_owner`, `collision`, `registration_open` or a
missing user, and is idempotent for the same triple.
- Build the hosted client with `pnpm build:hosted` (writes `./dist-hosted`). CI
  builds both client variants but never deploys the hosted one. Registration
  stays closed until release checks pass.

### Isolated hosted local development

```bash
pnpm dev:hosted
```

Starts the hosted Worker on `http://localhost:8813` and Vite on
`http://localhost:5113` in one command. It applies migrations to disposable
D1/R2 storage under `.wrangler/hosted` (separate from normal local dev's
`.wrangler/state` and from production) and loads the Git-ignored `.dev.vars.hosted`
with `--env-file`. If absent, it uses `.dev.vars.hosted.example`. Local hosted mode uses
`HOSTED_DOMAIN=http://localhost:5113` (the Vite origin, forwarded with the
browser's Host header) and keeps registration closed. Add Clerk development
keys only to `.dev.vars.hosted` before exercising a real GitHub callback. Hosted Vite deliberately
ignores `WORKER_ORIGIN`, so your normal self-hosted override cannot point it at
the default local Worker or data. Normal `pnpm dev` / `pnpm dev:worker` (ports
`3838` / `8888`) remain unchanged.

You can also manage the isolated hosted local data explicitly with
`pnpm db:migrate:hosted:local` and `pnpm db:migrations:list:hosted:local`, and
run only the web client with `pnpm dev:hosted:web`.

Draw.io support uses a pinned first-party static asset snapshot under
`public/drawio/`. That directory is intentionally git-ignored because the
upstream webapp is large; regenerate it with `pnpm drawio:assets` before a
build or deploy that needs draw.io editing.

See [`package.json`](./package.json) for the full script list.

### Tests

```bash
pnpm test     # Node harness checks, then Vitest unit and Worker integration tests
pnpm smoke    # Playwright end-to-end smoke against a running `pnpm dev` + `pnpm dev:worker`

# Self-contained read-only sharing acceptance (isolated temp build/Worker/data,
# HTTP + Playwright, both deployment modes; screenshots in an OS temp dir):
node scripts/acceptance-14-read-only-sharing.mjs
node scripts/acceptance-14-read-only-sharing.mjs --http-only

# Self-contained shared-folder navigation journey (desktop + mobile, Grid + List,
# header Back + browser Back; isolated temp build/Worker/data):
node scripts/journey-shared-folder-navigation.mjs

# Hosted and self-hosted Settings journeys (identity, sign-out, account switch):
node scripts/acceptance-23-hosted-account-settings.mjs

# Hosted username onboarding and member create/import journeys:
node scripts/acceptance-20-21-onboarding-and-imports.mjs
```

`pnpm test` includes Worker HTTP acceptance tests for deployment modes
(`worker/deployment.http.test.ts`) and the pre-0005 upgrade rehearsal
(`worker/share-upgrade.http.test.ts`) that run the Worker against disposable
local D1 and R2 bindings. `pnpm build` and `pnpm build:hosted` build the two
client variants.

Both share scripts create their own temp build, D1/R2 state, generated env
file with synthetic credentials and local Worker, and clean up only their own
temp state and processes. They never read the root `.dev.vars` or contact a
remote URL. Optional `ACCEPTANCE_14_SHOTS` / `JOURNEY_SHOTS` select an output
directory that is preserved (never deleted); otherwise a fresh OS temp child
directory is created and printed.

`pnpm smoke` walks the redesigned UI (Home, creation, Recents, projects,
folder pages, Files hub, Settings → Admin, uploads) and logs in with `SMOKE_EMAIL` / `SMOKE_PASSWORD` (falling back to
the super-admin credentials in `.dev.vars`). It targets `SMOKE_BASE_URL`,
which defaults to `http://localhost:3838`. It creates its own fixtures and
purges them afterwards; the invite check needs an admin account. On the
first run, install the browser with `pnpm exec playwright install chromium`.

## Upgrading to the redesign (migration 0003)

Migration `drizzle/0003_trash_stars.sql` adds `deleted_at`, `trashed_via`
and `starred_at` to `files` and `folders` and `note` to `invites`, plus
their indexes. It only adds columns, but back up production before applying
it:

```bash
pnpm db:migrate:local                                   # try it locally first
wrangler d1 export DB --remote --output backup-$(date +%F).sql
pnpm db:migrate:remote
pnpm deploy                                             # new Worker needs the new columns
```

Apply the migration **before** deploying the new Worker. The old Worker
ignores the new columns, but the new one requires them. The deploy also
registers the daily purge cron from `wrangler.toml`.

**Behaviour change:** deleting a folder used to delete the folder and move
its children up to the parent. Now the **whole subtree goes to Trash**, and
it can be restored for 30 days. `DELETE /api/files/:id` and
`DELETE /api/folders/:id` also move items to Trash rather than deleting them
permanently.

## Upgrading to read-only shares (migration 0005)

Migration `drizzle/0005_read_only_shares.sql` normalizes legacy `write` share
grants to `read` while preserving token URLs, targets, ownership, labels,
expiry, revocation and download settings. The Worker also enforces read-only
at runtime, so an unmigrated legacy row can never write.

Existing self-hosted installs must keep their existing D1/R2 bindings and
secrets while upgrading: retain your current `database_id`, `bucket_name`,
route and Worker secrets in your deployment config (the live production config
is `wrangler.production.toml`); do **not** replace them with the placeholder
values in `wrangler.toml`. Back up D1, then apply migrations before deploying
the new Worker:

```bash
pnpm db:migrations:list:production:remote
pnpm db:migrate:production:remote
pnpm deploy:production
```

## Costs

For a personal instance (hundreds of files, infrequent saves), expected
monthly cost is **$0** — Workers, R2, and D1 free tiers cover it
comfortably, and R2 has no egress fees.

## Limitations

- **No real-time collaboration.** Single-writer per file; last-write-wins
  across tabs (with a `version` check that catches the common case).
- **No password recovery flow.** Admins can re-issue an invite; there is
  no email-bound reset.
- **No touch drag-and-drop.** On touch devices, use the *Move to…* action.
  Starred items can't be reordered manually.

## License

Notable is licensed under the [Apache License 2.0](./LICENSE). Excalidraw
itself is MIT-licensed by the Excalidraw authors — all credit for the
drawing experience belongs to them.
