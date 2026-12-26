import type { FileKind } from "@/lib/api/client";

export function canPublishHostedFile(
  kind: FileKind | string | undefined,
  capabilities: { htmlSites?: boolean; genericUploads?: boolean } | null | undefined,
): boolean {
  if (kind === "notes" || kind === "excalidraw" || kind === "drawio") return true;
  if (kind === "static-site") return capabilities?.htmlSites === true;
  if (kind === "file") return capabilities?.genericUploads === true;
  return false;
}
