# Using the workspace

[Back to README](../../README.md) · [Architecture](./architecture.md) · [Deployment](./deployment.md) · [Upgrades](./upgrades.md)

## Home and projects

Open recent files and pinned projects, or start a note, whiteboard, diagram or HTML site. Upload files from the header. Projects are top-level folders with an icon, colour, description, status and optional pin. Files created on Home start outside any folder.

## Files hub

`/files` includes All, Starred, Shared links and Trash tabs. Trash has restore, *Delete forever*, *Empty trash* and an automatic purge after 30 days.

Cards and List layouts are available for every collection and remembered per device. Items sort by recently edited, folders first. Multi-select (click, ⌘/Ctrl-click, ⇧-click, rubber band, ⌘A), inline rename, drag-and-drop move (onto folders, breadcrumbs, sidebar projects or All files), and cut/copy/paste are supported. Double-click opens; ⌘/Ctrl-click opens a new tab.

## Navigation and shortcuts

- **Responsive.** Desktop first; on small screens the sidebar becomes a drawer and a bottom bar gives Home, Recents, New, Search and Files.
- **Command palette** (⌘K / Ctrl+K) searches files, projects and commands; the **shortcut sheet** (`?`) lists the key bindings.
- **Undo.** Moves, renames, stars and trashing can be undone with ⌘Z or the toast's *Undo* button.
- On touch devices there is no drag-and-drop; use *Move to…*. Starred items cannot be reordered manually.

## Files you can add

Drop or upload anything: Excalidraw, draw.io, Markdown/text and `.zip`/HTML bundles (Static sites) open in their editors, and every other type is stored as a generic file with an inline viewer (images, PDF, text) and a download. Conflicts keep both copies; an upload tray tracks progress. Duplicate files and whole folders (including R2 blobs, thumbnails and static-site assets).

## Editors

Editors share one header with title, save status, share, an export dialog with the formats that fit the file kind, and a **Present** mode for whiteboards (fullscreen, laser pointer, frames as slides). File kinds:

- **Excalidraw** whiteboards, with client-rendered SVG thumbnails (`exportToSvg` on a debounce) and debounced autosave.
- **draw.io** diagrams (requires `pnpm drawio:assets` before build/deploy).
- **Markdown** via [CodeMirror](https://codemirror.net/) with GFM, Mermaid and TeX previews.
- **Static sites**, served from isolated signed routes (see [Architecture](./architecture.md)).

## Sharing

Share links for individual files or whole folder subtrees are read-only, with optional expiry and downloads, managed from *Files → Shared*. All visitor share links are read-only in both self-hosted and hosted editions; legacy `write` rows are normalized to `read` at runtime and by migration `0005_read_only_shares.sql`.

## Settings and accounts

**Settings** is one page: Profile & password, Appearance (theme, editor fonts), Admin (users and invites, admins only) and About.

Self-hosted uses email + password auth with invitation-only signup (invites can carry a note) and a super-admin bootstrap. The super-admin row is created lazily on the first login attempt matching `SUPER_ADMIN_EMAIL` + `SUPER_ADMIN_PASSWORD`; further accounts come in via single-use invite links generated from *Settings → Admin*.

## Limitations

- **No real-time collaboration.** Single-writer per file; last-write-wins across tabs (with a `version` check that catches the common case).
- **No password recovery flow.** Admins can re-issue an invite; there is no email-bound reset.
- **No touch drag-and-drop** and no manual reordering of starred items (see [Navigation and shortcuts](#navigation-and-shortcuts)).
