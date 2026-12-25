import { useEffect } from "react";
import { useMe } from "@/data/auth";
import { usePublicConfig } from "@/data/config";
import {
  createTypesForCapabilities,
  hostedMemberRestrictionsApply,
  setHostedMemberFileRestrictions,
} from "@/lib/fileCapabilities";

export function useHostedMemberFileRestrictions(): boolean {
  const me = useMe();
  const config = usePublicConfig();
  const restricted = hostedMemberRestrictionsApply(config.data, me.data);
  useEffect(() => {
    setHostedMemberFileRestrictions(restricted);
  }, [restricted]);
  return restricted;
}

export function useCreateTypes() {
  const restricted = useHostedMemberFileRestrictions();
  return createTypesForCapabilities(restricted);
}
