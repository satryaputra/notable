# Notable Hosted v1 — Architecture

[Product specification](./PRD.md)

## Deployment and trust boundaries

Use one React application and one Cloudflare Worker serving assets, Hono routes and scheduled maintenance. D1 holds identities, ownership, access rules and indexes. R2 holds document bodies, thumbnails, note attachments, uploaded files and site assets. Clerk authenticates hosted members. Notable authorizes every operation.

| Setting | Contract |
| --- | --- |
| DEPLOYMENT_MODE | Default self-hosted. Explicit hosted mode for the official deployment and isolated local testing. |
| HOSTED_DOMAIN | notable.satryaputra.com in production. Validate the configured origin and host on the Worker. |
| OWNER_GITHUB_ID | Verified GitHub account ID provisioned for the sole hosted Owner. |
| REGISTRATION_ENABLED | Initially false. Gate creation of new hosted accounts without locking out the provisioned Owner or existing members. |
| MAX_STORAGE_MB | 100 MB total per regular hosted member. |
| MAX_DOCUMENT_MB | 10 MB per document for regular hosted members. |
| MAX_ATTACHMENT_MB | 5 MB per image for regular hosted members. |
| MAX_FILES | 500 files per regular hosted member. |
| MAX_FOLDERS | 100 folders per regular hosted member. |

- Keep deployment-specific routes, bindings and Clerk configuration out of the default self-hosted setup. Self-hosting must start with no Clerk keys or requests to Clerk. Keep email/password login, invitations, admin bootstrap, password changes, existing workspace routes and file capabilities. Apply read-only sharing in both modes.
- Production hosted mode accepts only GitHub through Clerk. Configure GitHub OAuth credentials and callback URLs for the production Clerk instance. Disable alternative sign-in methods. Expose only the publishable key to the client. Store sensitive values as Worker secrets. Keep the independent signing secret for preview URLs.
- In hosted mode reject legacy local sessions, password login, password changes and invitation acceptance at the API. Missing or invalid configuration must close protected access. Never silently switch the official host to local auth.
- Verify the intended Clerk session, issuer and allowed origin at the Worker, including direct browser requests for protected assets. Resolve the internal user, onboarding status, account state, ownership and role on each protected request. Clear private query caches on logout or account switch. Do not trust client role flags, a username, email matching or first-login order for privileges.
- Use one session response for the workspace, including identity, mode, capabilities, onboarding status and usage. Public readers must work without a session. Allow blocked accounts only the narrowly scoped actions needed for logout or authorized recovery.
- Restrict provisioning before launch at the application boundary even if OAuth completes. The registration switch must not block existing logins. Use isolated Clerk development settings, local D1 and local R2 for the hosted development command.

## Browser and HTTP contracts

| Address | Required behavior |
| --- | --- |
| / | Hosted public profile of the configured Owner, including for signed-in visitors. Self-hosted keeps the existing Home route. |
| /satryaputra | Same public content as the hosted root, resolved through the permanent Owner identity. Use one canonical URL for both. |
| /login and /onboarding | One hosted GitHub action, then the username step for incomplete accounts. Preserve safe internal return destinations. |
| /dashboard | Hosted private Home and destination after normal sign-in. Update Home navigation, commands, drag targets and fallbacks consistently. |
| /f/:id | Authenticated workspace editor. Authorization follows ownership. |
| /share/:token | Anonymous read-only access to an active file or folder share. Preserve existing nested token URLs. |
| /:username and /:username/:slug | Hosted profile and stable public file or folder URL. Match application, API, preview and asset routes first. |

- Render the hosted home, profiles and public Notes as HTML in the Worker. Send meaningful server-rendered metadata for Whiteboards and Diagrams and hydrate their interactive viewers. Keep the dashboard, editors and Share views client-rendered. Use canonical URLs, titles, descriptions and Open Graph previews for public content. Keep Share pages out of search indexes and omit rich previews for them.
- Public responses expose only the permitted projection of the author, item and visible ancestors. Omit private folder names, account email, share tokens, internal tags and admin data. Missing, withdrawn, suspended and inaccessible public addresses return the same 404 and “This page is unavailable”.
- Resolve effective access before returning documents, folder contents, previews, thumbnails, images, downloads or copies. Prevent stale caches from serving withdrawn content. Keep personalized controls out of shared HTML caches. Recheck access for site assets while preserving the existing isolated, signed site-rendering boundary.
- Enforce read-only visitor access on the server for every token route, including legacy sessions and direct requests to create, update, upload attachments or trash items. Owner actions require a separate authenticated workspace request.

## Capabilities and resource accounting

| Capability | Hosted member | Hosted Owner | Self-hosted |
| --- | --- | --- | --- |
| Notes, Whiteboards, Diagrams, Projects and folders | Yes | Yes | Yes |
| HTML sites and standalone generic uploads | No | Yes | Yes |
| Public profile, publication and hosted onboarding | Yes | Owner prelinked | No |
| New hosted storage and count limits | Apply | Exempt | Exempt |
| Administration | No | Sole admin | Existing local roles |

- Validate supported Markdown, Excalidraw and draw.io imports by content as well as type. Restrict regular members to PNG, JPEG and WebP image attachments with validated bytes. Keep images embedded in supported document formats within the relevant limits. Enforce the same rules on create, save, import, asset upload, duplicate, nested copies and every other write path.
- Count documents, attachments and retained Trash against usage. Include copied content in the recipient's quota. Count file and folder records once, regardless of visibility. Show storage, file and folder counts in Settings and a dashboard warning at 80% storage. At capacity allow reads, deletes and edits that do not increase the exhausted resource.
- Enforce limits on committed usage plus concurrent reservations. Account for replacements by their size difference. Release reservations on failure and reclaim capacity only after successful cleanup. Never leave a partial published copy or an untracked upload after a failure.
- Apply request throttling to public registration, name checks and expensive writes. Keep existing technical payload limits for exempt deployments. No service secrets, real account identifiers or backup contents belong in examples or logs.
