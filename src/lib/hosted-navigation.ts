export type DeploymentMode = "self-hosted" | "hosted";

let rememberedMode: DeploymentMode | undefined;

export function rememberDeploymentMode(mode: DeploymentMode | undefined): void {
  rememberedMode = mode;
}

export function currentDeploymentMode(): DeploymentMode | undefined {
  return rememberedMode;
}

export function workspaceHomePath(mode: DeploymentMode | undefined): string {
  return mode === "hosted" ? "/dashboard" : "/";
}

export function currentWorkspaceHomePath(): string {
  return workspaceHomePath(rememberedMode);
}

export function isPublicVisitorPath(pathname: string): boolean {
  return pathname.startsWith("/share/");
}

export function defaultSignedInPath(mode: DeploymentMode | undefined): string {
  return workspaceHomePath(mode);
}

function isBlockedHostedPath(pathname: string): boolean {
  return (
    pathname === "/login" ||
    pathname.startsWith("/login/") ||
    pathname.startsWith("/invite/") ||
    pathname === "/onboarding"
  );
}

/** Accept only same-origin relative paths. Anything else falls back. */
export function safeInternalPath(
  raw: string | null | undefined,
  mode: DeploymentMode | undefined,
): string {
  const fallback = defaultSignedInPath(mode);
  if (!raw) return fallback;
  const value = raw.trim();
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) {
    return fallback;
  }
  let url: URL;
  try {
    url = new URL(value, "https://notable.invalid");
  } catch {
    return fallback;
  }
  if (url.origin !== "https://notable.invalid") return fallback;
  if (isBlockedHostedPath(url.pathname) && mode === "hosted") return fallback;
  if (url.pathname === "/login" || url.pathname.startsWith("/invite/")) return fallback;
  if (mode === "hosted" && url.pathname === "/") return fallback;
  return `${url.pathname}${url.search}${url.hash}`;
}
