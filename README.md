# Notable

Notable is a self-hosted workspace for notes, whiteboards, diagrams and HTML sites on your own Cloudflare account. Organize your work in folders and share read-only links to files or whole folder trees, with no servers to babysit or egress fees.

## Quick start

Prerequisites: Node 24 and pnpm 11.26.0 (matching CI). A first local run uses the self-hosted defaults in `wrangler.toml` with local D1/R2 state — no Cloudflare account needed yet.

1. Install dependencies (also installs the repo Git hooks):

   ```bash
   pnpm install
   ```

2. Copy `.dev.vars.example` to `.dev.vars` and set `SUPER_ADMIN_EMAIL`, `SUPER_ADMIN_PASSWORD` and `SESSION_SECRET` (32+ random bytes, e.g. `openssl rand -hex 32`).

3. Wrangler's `[assets]` binding needs `./dist` to exist. On a fresh checkout, create a placeholder (only if missing) or run `pnpm build`:

   ```bash
   node -e "const fs=require('node:fs');fs.mkdirSync('dist',{recursive:true});if(!fs.existsSync('dist/index.html'))fs.writeFileSync('dist/index.html','<!doctype html><title>Notable dev</title>')"
   ```

4. Start the app in two terminals. `pnpm dev:worker` applies local D1 migrations automatically:

   ```bash
   pnpm dev:worker   # wrangler dev on :8888 (also runs local migrations)
   pnpm dev          # vite on :3838
   ```

5. Open `http://localhost:3838` and sign in with the email and password from `.dev.vars`. The first matching login creates the super-admin; invite more people from *Settings → Admin*.

For draw.io assets (`pnpm drawio:assets`), Cloudflare login and storage provisioning, Worker secrets, remote migrations and deploying, see [Deployment](./docs/guides/deployment.md).

## What you can make

- **Notes and whiteboards** — Markdown notes with GFM, Mermaid and TeX previews; [Excalidraw](https://excalidraw.com/) whiteboards with a fullscreen Present mode.
- **Diagrams and HTML sites** — [draw.io](https://www.drawio.com/) diagrams and multi-asset static sites uploaded as a folder or `.zip`.
- **Shared work** — read-only links to a single file or a whole folder subtree, with optional expiry and downloads. You can also upload any other file type to preview or download.

[Notable](./docs/brand/README.md) is a fork of [Inkwell](https://github.com/ThilinaTLM/inkwell). File blobs live in **R2**, the metadata index lives in **D1**, and a single **Worker** serves the React SPA and the API. See [Using the workspace](./docs/guides/workspace.md) for the files hub, editors, keyboard shortcuts and sharing details.

## Guides

- [Using the workspace](./docs/guides/workspace.md) — files, editors, shortcuts, sharing, settings and limitations.
- [Architecture](./docs/guides/architecture.md) — why it exists, how R2, D1 and the Worker fit together, and where the code lives.
- [Deployment](./docs/guides/deployment.md) — production deploy, deployment modes, hosted mode and tests.
- [Upgrades](./docs/guides/upgrades.md) — backups and migrations for existing installs.

## Credits and license

The whiteboard uses [Excalidraw](https://github.com/excalidraw/excalidraw). Its drawing tools, hand-drawn style and file format come from that project. You can support the team through [Excalidraw+](https://plus.excalidraw.com/) or contribute to the open-source project.

Design ideas were also borrowed (with thanks) from
[ExcaliDash](https://github.com/ZimengXiong/ExcaliDash),
[excalidraw-persist](https://github.com/ozencb/excalidraw-persist), and
[excalidraw-full](https://github.com/BetterAndBetterII/excalidraw-full).

Notable is licensed under the [Apache License 2.0](./LICENSE). Excalidraw itself is MIT-licensed by the Excalidraw authors — all credit for the drawing experience belongs to them.
