import type { WorkspaceUsage } from "@/lib/api/client";
import { fmtBytes } from "@/lib/format";
import { Row, SettingsCard } from "../SettingsCard";

function meter(used: number, max: number | undefined): string {
  return max === undefined ? String(used) : `${used} of ${max}`;
}

export function UsageSection({ usage }: { usage: WorkspaceUsage }) {
  const storageLabel = usage.limits
    ? `${fmtBytes(usage.storageBytes)} of ${fmtBytes(usage.limits.maxStorageBytes)}`
    : fmtBytes(usage.storageBytes);
  const storageRatio = usage.limits
    ? Math.min(1, usage.storageBytes / Math.max(1, usage.limits.maxStorageBytes))
    : 0;

  return (
    <SettingsCard
      id="usage"
      title="Usage"
      description="Storage, files and folders in this workspace, including Trash."
    >
      <Row label="Storage" help={storageLabel}>
        <div className="h-2 w-full max-w-sm overflow-hidden rounded-full bg-muted">
          <div
            className="h-full rounded-full bg-primary"
            style={{ width: `${Math.round(storageRatio * 100)}%` }}
          />
        </div>
      </Row>
      <Row label="Files">
        <span className="text-[13px]">{meter(usage.fileCount, usage.limits?.maxFiles)} files</span>
      </Row>
      <Row label="Folders">
        <span className="text-[13px]">
          {meter(usage.folderCount, usage.limits?.maxFolders)} folders
        </span>
      </Row>
      <p className="border-t border-border pt-3 text-[13px] text-muted-foreground">
        Trash uses space until items are purged. Restore keeps the same usage; purge frees it.
      </p>
    </SettingsCard>
  );
}
