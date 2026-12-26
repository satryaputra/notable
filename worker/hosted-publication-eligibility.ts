// Publication eligibility for hosted files.
//
// Supported document kinds stay publishable for every hosted creator. HTML
// sites and generic files stay Owner-only, including through collections.

import { hostedFileRestrictionsApply } from "./hosted-file-policy";
import type { Env, FileKind } from "./types";

export class PublicationEligibilityError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function isOwnerOnlyPublicationKind(kind: string): boolean {
  return kind === "static-site" || kind === "file";
}

function isCreatorPublicationKind(kind: string): boolean {
  return kind === "notes" || kind === "excalidraw" || kind === "drawio";
}

export function publicFileKindMayBeServed(
  kind: FileKind | string,
  ownerMayPublishOwnerOnlyKinds: boolean,
): boolean {
  return (
    isCreatorPublicationKind(kind) ||
    (isOwnerOnlyPublicationKind(kind) && ownerMayPublishOwnerOnlyKinds)
  );
}

export async function ownerMayPublishKind(
  env: Env,
  owner: string,
  kind: FileKind | string,
): Promise<boolean> {
  if (!isOwnerOnlyPublicationKind(kind)) return publicFileKindMayBeServed(kind, false);
  const allowed = !(await hostedFileRestrictionsApply(env, owner));
  return publicFileKindMayBeServed(kind, allowed);
}

export async function assertOwnerMayPublishFile(
  env: Env,
  owner: string,
  kind: FileKind | string,
): Promise<void> {
  if (kind === "notes" || kind === "excalidraw" || kind === "drawio") return;
  if (kind === "static-site") {
    if (await hostedFileRestrictionsApply(env, owner)) {
      throw new PublicationEligibilityError(403, "HTML sites are not available for hosted members");
    }
    return;
  }
  if (kind === "file") {
    if (await hostedFileRestrictionsApply(env, owner)) {
      throw new PublicationEligibilityError(
        403,
        "generic uploads are not available for hosted members",
      );
    }
    return;
  }
  throw new PublicationEligibilityError(400, "this file kind cannot be published");
}

export async function publishedFileMayBeServed(
  env: Env,
  owner: string,
  kind: FileKind | string,
): Promise<boolean> {
  return ownerMayPublishKind(env, owner, kind);
}
