// Client-side eligibility and action-time recheck for "Duplicate to my workspace".
// The Worker is authoritative; this helper avoids offering the control for
// unsupported sources and rechecks current download permission before POSTing.

import { ApiError } from "@/lib/api/client";

export const DUPLICATABLE_PUBLIC_KINDS = new Set(["notes", "excalidraw", "drawio"]);

export interface PublicDuplicateSource {
  type: "file" | "folder";
  kind: string;
  allowDownload: boolean;
}

export interface PublicDuplicateMember {
  username?: string | null;
  onboardingComplete?: boolean;
  capabilities?: { htmlSites: boolean; genericUploads: boolean } | null;
}

export interface PublicDuplicateResponse {
  files: Array<{ id: string; name: string }>;
  folders: unknown[];
}

export function isPublicDuplicateSource(item: PublicDuplicateSource | null | undefined): boolean {
  return Boolean(
    item && item.type === "file" && item.allowDownload && DUPLICATABLE_PUBLIC_KINDS.has(item.kind),
  );
}

export function canDuplicatePublicFile(
  item: PublicDuplicateSource | null | undefined,
  me: PublicDuplicateMember | null | undefined,
): boolean {
  return Boolean(
    me && me.onboardingComplete !== false && me.username && isPublicDuplicateSource(item),
  );
}

/** Recheck the live Public item and download permission, then request a
 *  private copy in the signed-in member's workspace. */
export async function duplicatePublicFile(
  username: string,
  slug: string,
): Promise<PublicDuplicateResponse> {
  const base = `/api/public/${encodeURIComponent(username)}/items/${encodeURIComponent(slug)}`;
  const check = await fetch(base, { credentials: "include", cache: "no-store" });
  if (!check.ok) throw new ApiError(404, "This page is unavailable");
  const latest = (await check.json()) as PublicDuplicateSource;
  if (!latest.allowDownload) {
    throw new ApiError(403, "Downloads are disabled for this item");
  }
  if (!isPublicDuplicateSource(latest)) {
    throw new ApiError(403, "This file cannot be duplicated");
  }
  const resp = await fetch(`${base}/duplicate`, {
    method: "POST",
    credentials: "include",
    cache: "no-store",
  });
  if (!resp.ok) {
    const body = (await resp.json().catch(() => null)) as { error?: string } | null;
    throw new ApiError(resp.status, body?.error ?? "Could not duplicate this file");
  }
  return (await resp.json()) as PublicDuplicateResponse;
}
