import type { FileKind } from "@/lib/api/client";
import { CREATE_TYPES } from "./fileKinds";

export interface FileCapabilityInput {
  mode?: "self-hosted" | "hosted" | null;
  isAdmin?: boolean | null;
  capabilities?: { htmlSites?: boolean; genericUploads?: boolean } | null;
}

export function hostedMemberRestrictionsApply(
  config: { mode?: "self-hosted" | "hosted" | null } | null | undefined,
  me: FileCapabilityInput | null | undefined,
): boolean {
  if (me?.capabilities) return me.capabilities.htmlSites === false;
  return config?.mode === "hosted" && me?.isAdmin === false;
}

export function createTypesForCapabilities(restricted: boolean) {
  if (!restricted) return CREATE_TYPES;
  return CREATE_TYPES.filter((item) => item.kind !== "static-site");
}

export const MEMBER_IMPORT_ACCEPT =
  ".md,.markdown,.txt,.excalidraw,.json,.drawio,.xml,text/markdown,application/json,application/xml";

let restrictionsActive = false;

export function setHostedMemberFileRestrictions(value: boolean): void {
  restrictionsActive = value;
}

export function hostedMemberFileRestrictionsActive(): boolean {
  return restrictionsActive;
}

export function restrictedCreateKinds(): FileKind[] {
  return createTypesForCapabilities(restrictionsActive).map((item) => item.kind);
}
