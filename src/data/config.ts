import { useQuery } from "@tanstack/react-query";
import { ApiError } from "@/lib/api/client";
import { rememberDeploymentMode, workspaceHomePath } from "@/lib/hosted-navigation";

export interface PublicConfig {
  mode: "self-hosted" | "hosted";
  hostedDomain: string | null;
  registrationEnabled: boolean;
  clerkPublishableKey?: string | null;
}

async function fetchConfig(): Promise<PublicConfig> {
  const resp = await fetch("/api/config", { credentials: "include" });
  if (!resp.ok) {
    throw new ApiError(resp.status, "could not load configuration");
  }
  return (await resp.json()) as PublicConfig;
}

export function usePublicConfig() {
  return useQuery({
    queryKey: ["config"],
    queryFn: fetchConfig,
    staleTime: 60_000,
    retry: false,
  });
}

export function useWorkspaceHomePath(): string {
  const config = usePublicConfig();
  rememberDeploymentMode(config.data?.mode);
  return workspaceHomePath(config.data?.mode);
}
