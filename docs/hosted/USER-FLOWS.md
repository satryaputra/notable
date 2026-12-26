# Notable Hosted v1 — User flows

[Product specification](./PRD.md)

## First visit and sign-in

1. The hosted root and /satryaputra both show the Owner's public profile, even after sign-in. Use the same content and layout for all profiles. The top-right action is **Sign in** for guests and **Dashboard** for members.
2. **Sign in** and **Try free** use the same GitHub OAuth flow through Clerk. A returning member goes to the dashboard or a validated internal destination. A canceled login must leave the public page usable. Closing registration must not create an empty workspace.
3. An incomplete account enters one mandatory step, **Choose your username**. Show the GitHub avatar, an editable GitHub username suggestion, live availability, the full address preview, a permanence warning and **Continue to dashboard**.
4. Normalize to lowercase. Accept 1–39 ASCII letters, digits or hyphens. Reject leading, trailing and consecutive hyphens, whitespace, reserved and previously claimed names. Reserve all route prefixes plus admin, notable and satryaputra. Only the verified Owner gets the reserved Owner name.
5. Recheck uniqueness when saving, including concurrent claims. Show a recoverable conflict without losing the input. An interrupted signup resumes here. Incomplete users can still browse public pages.
6. The migrated Owner signs in to the original workspace with the reserved username. There is no public first-user admin bootstrap.

## Dashboard and administration

- Preserve Home, Projects, folders, recent work and the existing editor experience. Offer Note, Whiteboard and Diagram actions and supported imports for regular members. Keep the full toolset for the hosted Owner and self-hosters.
- Use the GitHub avatar and add **View public profile** and **Copy profile link** to the hosted user menu. Open the profile preview in a new tab. Only its owner sees **Edit profile layout**, which returns to the Public tab.
- Keep Files ordered as **All files**, **Starred**, **Shared**, **Public**, **Trash** in hosted mode. All files includes all live items regardless of access. Shared lists active token shares. Public lists publications and provides public pinning and manual ordering. Keep private workspace pins and sorting independent.
- Private items have no badge. A link marks Share and a globe marks Public. Indicate inherited access with an accessible explanation identifying the granting folder. Show Public status in the editor while autosaving.
- Hosted Settings displays storage, file count and folder count. Show a dashboard warning at 80% storage and explain how to reclaim space. Replace password management with hosted account controls, including explicit deletion confirmation, immediate access withdrawal, and the recovery deadline. Provide `/account-recovery` so the same verified GitHub identity can recover through the exact 30-day deadline; recovery does not lift a separate suspension.
- Only the hosted Owner sees administration. Show avatar, username, usage, files, publication count, last login, aggregate storage and actions to suspend, restore or request deletion of a member. Confirm Owner-managed deletion separately from the legacy immediate-delete route. Do not offer hosted invites or promotion to admin. Keep self-hosted admin and invites unchanged.

## Changing visibility

Open **Share** from the editor or an item's context menu. Show the effective access level and consequences before committing a change.

| Choice | User-facing behavior |
| --- | --- |
| Private | Only the creator has access. Explain which grants will be removed and flag inherited access. |
| Share | Anyone with the token can view. Offer Copy link, Regenerate link, Expiration, Allow downloads and Stop sharing. Keep older active links manageable during migration. |
| Public | Anyone can read the item and find it on the profile. Offer URL preview, editable slug, Copy link, View public page and Allow downloads. |

Downloads default on for new grants. A visitor cannot edit even when downloads are allowed. The owner edits in the workspace. Autosave publishes the latest successfully saved content without a separate publish step. Confirm affected items before publishing a folder or moving private content into one, including bulk actions. Explain that future children inherit access and public content may appear in search engines.

## Profile and folder navigation

Use [Doop page 07 · Notable · Cloudflare D](https://doop.design/c/_aIAomXV7X?page=oNM-DouBgr) and its [Grid](https://doop.design/c/_aIAomXV7X?frame=iRakp8LJTb) and [List](https://doop.design/c/_aIAomXV7X?frame=8hSnJc3buG) frames as the desktop references. Preserve the brand header, Cloudflare architecture illustration and footer credit. Adapt both layouts for narrow screens.

- Show the promotional banner on every public profile, including the home page, for guests and signed-in users. It has no dismiss action. Keep Try free, Self hosted and View architecture. Send authenticated users to their workspace instead of starting OAuth again.
- Show the GitHub avatar and username above the collection. For an existing profile without publications, show “No public files yet.” Keep the public identity minimal.
- Show only the highest visible roots. Display public pins and manual order first. Otherwise put folders first, then files by most recent modification. Show previews, type and modification time in Grid, and name, modification time and size or item count in List.
- Open items in the same tab. Keep the selected view, folder context and browser history through navigation. Breadcrumbs contain visible ancestors only. Back from a nested file restores the exact originating folder, including for Share links. A direct token must not disclose private parent folders.
- Use flat slug addresses even inside nested folders. Direct entry must work on reload. Missing or inaccessible pages return the same unavailable state.

## Reading and copying

| Content | Visitor experience |
| --- | --- |
| Note | Article-style Markdown with readable code, images and diagrams. Start in rendered reading mode regardless of the owner's editor preferences. |
| Whiteboard and Diagram | Interactive pan, zoom and fullscreen without mutation tools or persistence. |
| HTML site | Open the isolated site directly without Notable's editor, header or file manager. |
| Folder | Read-only Grid or List with breadcrumbs and folder navigation. |
| Eligible existing generic files | Preserve preview behavior for the Owner's content and supported self-hosted shares. |

- Public file headers show Notable, linked author avatar and username, Copy link, permitted download or export actions, eligible duplication and Sign in or Dashboard. Keep promotional banners off individual files, nested folders and the workspace.
- A Share viewer shows attribution and expiry when set, without a profile link, public listing, duplication, indexing or rich previews. Reuse the same read-only content renderers.
- Enforce Allow downloads across controls, keyboard shortcuts, exports, original downloads, folder archives and copy actions. It governs the actions Notable offers. Content already rendered in a browser can still be copied.
- **Duplicate to my workspace** requires a signed-in member, an eligible Public file, current download permission and enough capacity. Copy the content and its attachments to a private destination, rewrite attachment references and leave ownership, grants and publication metadata behind.
