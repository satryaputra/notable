// Build-time deployment mode for the SPA.
//
// `pnpm build` (default) produces the self-hosted client and
// `pnpm build:hosted` produces the hosted client. Runtime behavior is
// always driven by the Worker (including GET /api/config); this constant is
// only a safe, non-secret build-time default for UI decisions.
declare const __DEPLOYMENT_MODE__: "self-hosted" | "hosted" | undefined;

export type DeploymentMode = "self-hosted" | "hosted";

export const DEPLOYMENT_MODE: DeploymentMode =
  typeof __DEPLOYMENT_MODE__ === "string" ? __DEPLOYMENT_MODE__ : "self-hosted";

export function isHostedDeployment(): boolean {
  return DEPLOYMENT_MODE === "hosted";
}
