// Recheck a visitor share's current download permission at action time.
// The open viewer may still show controls from the previous grant state
// after the creator toggles Allow downloads.
//
// The Worker validates the same token and file membership as a normal read,
// then returns the current permission without opening the file in R2.

import { ApiError } from "@/lib/api/client";

export async function fetchVisitorAllowDownload(token: string, fileId?: string): Promise<boolean> {
  const path = fileId ? `/api/share/${token}/files/${fileId}` : `/api/share/${token}`;
  const resp = await fetch(`${path}?permission=download`, { credentials: "include" });
  if (!resp.ok) throw new ApiError(resp.status, `HTTP ${resp.status}`);
  return resp.headers.get("x-share-allow-download") === "1";
}
