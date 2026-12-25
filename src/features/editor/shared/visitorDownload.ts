// Recheck a visitor share's current download permission at action time.
// The open viewer may still show controls from the previous grant state
// after the creator toggles Allow downloads.

import { shares } from "@/lib/api/client";

export async function fetchVisitorAllowDownload(token: string, fileId?: string): Promise<boolean> {
  if (fileId) {
    const loaded = await shares.loadFolderFile(token, fileId);
    return loaded.allowDownload;
  }
  const target = await shares.peek(token);
  return target.type === "folder" ? target.payload.share.allowDownload : target.file.allowDownload;
}
