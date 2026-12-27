# Architecture

[Back to README](../../README.md) · [Using the workspace](./workspace.md) · [Deployment](./deployment.md) · [Upgrades](./upgrades.md)

## Why this exists

The free Excalidraw web app keeps your drawings in browser local storage — one canvas at a time. Excalidraw+ solves the multi-file problem but is a hosted paid product. Notable keeps multiple drawings and notes in folders on your own Cloudflare account.

## Overview

```
Browser (React + Excalidraw + CodeMirror)
   │
   │  fetch (HttpOnly cookie session)
   ▼
Cloudflare Worker  ──►  R2  file blobs + SVG thumbnails
                   ──►  D1  metadata index (users, folders, files, tags, shares)
```

Key choices:

- **R2 holds the bytes, D1 holds the index.** Listing the dashboard never hits R2 — D1 returns metadata in milliseconds. R2 is only touched on open and save.
- **Static-site files** are multi-asset bundles: the canonical JSON blob is a *manifest* listing every uploaded file, and each asset lives at `static-sites/{id}/{relpath}` in R2. The Worker serves them through a signed `/sites/...` (owner) and `/shared/...` (share-token) routes so uploaded JS cannot read session cookies or call `/api/*` as the owner. See [`worker/services/static-site.ts`](../../worker/services/static-site.ts) and [`worker/routes/render.ts`](../../worker/routes/render.ts).
- **Markdown is stored as source**, not an editor-specific syntax tree. The CodeMirror editor and unified/remark preview support GFM, Mermaid diagrams, KaTeX formulas and highlighted code. Legacy BlockNote blobs are converted in the browser when first opened and remain untouched until the user saves.
- **Optimistic concurrency** via an integer `version` column and `If-Match`.
- **Client-side SVG thumbnails** (`exportToSvg` on a debounce). No server-side rendering required.
- **Static SPA served by the Worker via the `[assets]` binding.** One deploy unit, one URL.
- **Trash is a soft delete.** `files` and `folders` carry `deleted_at` and `trashed_via`. Trashing a folder marks its whole subtree, and every read path filters trashed rows, so share links to trashed items return 404. Restoring puts an item back in its original folder. If that folder is gone, is itself trashed, or the move would exceed the maximum folder depth, the item moves outside any folder. A daily cron (`0 4 * * *`, the `scheduled` handler in `worker/index.ts`) permanently purges items that were trashed more than 30 days ago, cleaning up R2 first.
- **Stars** are a `starred_at` timestamp on files and folders.
- **Bulk item API** for mixed file/folder selections: `POST /api/items/{move,trash,restore,purge,star,duplicate}` (at most 500 refs per request; each request runs as one D1 batch), plus `GET`/`DELETE /api/trash`.
- **Uploads.** Files are classified in the browser. Excalidraw goes through `/api/files/import`; draw.io and Markdown are created and then saved; static sites use the assets/zip endpoints; everything else goes to the raw upload endpoint as a generic file.
- **Front end:** a single command registry (`src/lib/commands/`) drives the keyboard shortcuts, context menus, the command palette and the shortcut sheet. Item operations are implemented once, in `src/features/actions/useItemActions.ts`, with optimistic cache updates and undo. App-wide dialogs are mounted once, in `src/features/dialogs/`. Device-local explorer preferences live in `src/lib/explorerPrefs.ts`.

## Code map

The API surface lives under `/api/*` in [`worker/`](../../worker); the SPA lives in [`src/`](../../src). Routes and schemas are the source of truth — see the code rather than this guide. For hosted-mode trust boundaries and contracts, see [`docs/hosted/ARCHITECTURE.md`](../hosted/ARCHITECTURE.md).
