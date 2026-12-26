// Hosted public slug dispatch. Kind-specific viewers plug in here so
// concurrent tickets can add Whiteboard, Diagram and folder rendering
// without rewriting the Worker entry.

import { loadPublicPublishedItem, type PublicProfileView } from "./hosted-profile";
import { renderPublicItemHtml, renderUnavailableHtml } from "./hosted-profile-html";
import { mintPublicSiteLocation } from "./hosted-public-sites";
import type { Env } from "./types";

export async function serveHostedPublicSlug(opts: {
  req: Request;
  env: Env;
  username: string;
  slug: string;
  origin: string;
  view?: PublicProfileView;
  html: (req: Request, env: Env, body: string, status?: number) => Promise<Response>;
}): Promise<Response> {
  const item = await loadPublicPublishedItem(opts.env, opts.username, opts.slug);
  if (!item) return opts.html(opts.req, opts.env, renderUnavailableHtml(opts.origin), 404);
  if (item.kind === "static-site" && item.fileId) {
    const location = await mintPublicSiteLocation(opts.env, item.username, item.slug, item.fileId);
    if (!location) return opts.html(opts.req, opts.env, renderUnavailableHtml(opts.origin), 404);
    return new Response(null, {
      status: 302,
      headers: {
        location,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  }
  return opts.html(
    opts.req,
    opts.env,
    renderPublicItemHtml({ item, origin: opts.origin, view: opts.view }),
  );
}
