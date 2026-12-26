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

const HOSTED_APP_PATHS = new Set([
  "account",
  "account-recovery",
  "admin",
  "dashboard",
  "drawio",
  "f",
  "files",
  "folders",
  "inbox",
  "invite",
  "login",
  "onboarding",
  "projects",
  "public-sites",
  "recent",
  "recents",
  "s",
  "settings",
  "share",
  "shares",
  "starred",
  "tags",
  "trash",
  "users",
]);

export function isHostedPublicProfilePath(pathname: string): boolean {
  if (pathname === "/") return true;
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length === 0 || parts.length > 2) return false;
  const first = parts[0] ?? "";
  if (HOSTED_APP_PATHS.has(first) || first.includes(".")) return false;
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(first);
}

export function isPublicVisitorPath(pathname: string, mode?: DeploymentMode): boolean {
  if (pathname.startsWith("/share/")) return true;
  if (pathname.startsWith("/public-sites/")) return true;
  return mode === "hosted" && isHostedPublicProfilePath(pathname);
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
