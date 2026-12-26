import type { WorkspaceUsage } from "@/lib/api/client";

export const STORAGE_WARNING_RATIO = 0.8;

export function storageWarningDue(storageBytes: number, maxStorageBytes: number): boolean {
  if (maxStorageBytes <= 0) return false;
  return storageBytes / maxStorageBytes >= STORAGE_WARNING_RATIO;
}

export function hostedStorageWarning(usage: WorkspaceUsage | undefined): boolean {
  if (!usage?.limits) return false;
  return storageWarningDue(usage.storageBytes, usage.limits.maxStorageBytes);
}
