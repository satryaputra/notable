// Recheck a visitor share's current download permission at action time.
// The open viewer may still show controls from the previous grant state
// after the creator toggles Allow downloads.
//
// Permission lives on `x-share-allow-download`. The same authorized GET
// still runs (token, expiry, revocation, nested-file membership); the body
// is discarded so a large file is not transferred again just to recheck.

import { ApiError } from "@/lib/api/client";

async function discardResponseBody(resp: Response): Promise<void> {
  try {
    await resp.body?.cancel();
  } catch {
    /* Body may already be closed or unused. */
  }
}

export async function fetchVisitorAllowDownload(token: string, fileId?: string): Promise<boolean> {
  const path = fileId ? `/api/share/${token}/files/${fileId}` : `/api/share/${token}`;
  const resp = await fetch(path, { credentials: "include" });
  const allowed = resp.headers.get("x-share-allow-download") === "1";
  await discardResponseBody(resp);
  if (!resp.ok) throw new ApiError(resp.status, `HTTP ${resp.status}`);
  return allowed;
}
