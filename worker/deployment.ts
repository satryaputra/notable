// Deployment mode and hosted configuration contract.
//
// Notable runs in one of two explicit modes:
//   * `self-hosted` (default, including when DEPLOYMENT_MODE is omitted) —
//     local email/password auth, invites, admin bootstrap and the full
//     workspace. No hosted domain or hosted secrets are required.
//   * `hosted` — the official hosted deployment. The Worker only accepts
//     requests for its configured HOSTED_DOMAIN and local password/invite
//     authentication is closed (Clerk-backed member auth is layered on top
//     of this contract in later work).
//
// Invalid configuration fails closed: an unknown mode or a hosted deployment
// without a valid HOSTED_DOMAIN never falls back to self-hosted behavior.

export type DeploymentMode = "self-hosted" | "hosted";

export interface DeploymentLimits {
  maxStorageMb: number;
  maxDocumentMb: number;
  maxAttachmentMb: number;
  maxFiles: number;
  maxFolders: number;
}

export const DEFAULT_HOSTED_LIMITS: DeploymentLimits = {
  maxStorageMb: 100,
  maxDocumentMb: 10,
  maxAttachmentMb: 5,
  maxFiles: 500,
  maxFolders: 100,
};

export interface DeploymentEnv {
  DEPLOYMENT_MODE?: string;
  HOSTED_DOMAIN?: string;
  REGISTRATION_ENABLED?: string;
  OWNER_GITHUB_ID?: string;
  MAX_STORAGE_MB?: string;
  MAX_DOCUMENT_MB?: string;
  MAX_ATTACHMENT_MB?: string;
  MAX_FILES?: string;
  MAX_FOLDERS?: string;
}

export interface DeploymentConfig {
  mode: DeploymentMode;
  /** Canonical `hostname[:port]` for hosted mode; `null` in self-hosted mode. */
  hostedDomain: string | null;
  registrationEnabled: boolean;
  ownerGithubId: string | null;
  limits: DeploymentLimits;
}

export type DeploymentConfigError =
  | "invalid_mode"
  | "missing_hosted_domain"
  | "invalid_hosted_domain";

export type DeploymentResolution =
  | { ok: true; config: DeploymentConfig }
  | { ok: false; mode: DeploymentMode | null; reason: DeploymentConfigError; message: string };

export interface PublicDeploymentConfig {
  mode: DeploymentMode;
  hostedDomain: string | null;
  registrationEnabled: boolean;
}

export interface ParsedHostedDomain {
  hostname: string;
  port: string | null;
  canonical: string;
}

const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/**
 * Parses and validates a hosted domain setting. Accepts a bare hostname
 * (`notable.satryaputra.com`), `host:port`, or an http(s) origin. Rejects
 * credentials, paths, queries, fragments and wildcards.
 */
export function parseHostedDomain(raw: string | undefined): ParsedHostedDomain | null {
  const value = raw?.trim();
  if (!value || /\s/.test(value)) return null;

  let url: URL;
  try {
    url = new URL(value.includes("://") ? value : `http://${value}`);
  } catch {
    return null;
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (url.pathname !== "/" && url.pathname !== "") return null;
  if (url.search || url.hash) return null;

  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!hostname) return null;
  if (!hostname.split(".").every((label) => HOST_LABEL.test(label))) return null;

  // URL already drops default ports (http:80 / https:443).
  const port = url.port || null;
  if (port === "0") return null;

  return {
    hostname,
    port,
    canonical: port ? `${hostname}:${port}` : hostname,
  };
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function parseRegistrationEnabled(raw: string | undefined): boolean {
  return (raw ?? "").trim().toLowerCase() === "true";
}

export function resolveDeploymentConfig(env: DeploymentEnv): DeploymentResolution {
  const rawMode = (env.DEPLOYMENT_MODE ?? "").trim().toLowerCase();

  if (rawMode === "" || rawMode === "self-hosted") {
    return {
      ok: true,
      config: {
        mode: "self-hosted",
        hostedDomain: null,
        registrationEnabled: false,
        ownerGithubId: null,
        limits: { ...DEFAULT_HOSTED_LIMITS },
      },
    };
  }

  if (rawMode !== "hosted") {
    return {
      ok: false,
      mode: null,
      reason: "invalid_mode",
      message: `Unsupported DEPLOYMENT_MODE "${env.DEPLOYMENT_MODE ?? ""}"`,
    };
  }

  const rawDomain = env.HOSTED_DOMAIN?.trim();
  if (!rawDomain) {
    return {
      ok: false,
      mode: "hosted",
      reason: "missing_hosted_domain",
      message: "HOSTED_DOMAIN is required when DEPLOYMENT_MODE=hosted",
    };
  }

  const parsedDomain = parseHostedDomain(rawDomain);
  if (!parsedDomain) {
    return {
      ok: false,
      mode: "hosted",
      reason: "invalid_hosted_domain",
      message: "HOSTED_DOMAIN must be a hostname or http(s) origin without a path",
    };
  }

  const ownerGithubId = env.OWNER_GITHUB_ID?.trim() || null;

  return {
    ok: true,
    config: {
      mode: "hosted",
      hostedDomain: parsedDomain.canonical,
      registrationEnabled: parseRegistrationEnabled(env.REGISTRATION_ENABLED),
      ownerGithubId,
      limits: {
        maxStorageMb: parsePositiveInt(env.MAX_STORAGE_MB, DEFAULT_HOSTED_LIMITS.maxStorageMb),
        maxDocumentMb: parsePositiveInt(env.MAX_DOCUMENT_MB, DEFAULT_HOSTED_LIMITS.maxDocumentMb),
        maxAttachmentMb: parsePositiveInt(
          env.MAX_ATTACHMENT_MB,
          DEFAULT_HOSTED_LIMITS.maxAttachmentMb,
        ),
        maxFiles: parsePositiveInt(env.MAX_FILES, DEFAULT_HOSTED_LIMITS.maxFiles),
        maxFolders: parsePositiveInt(env.MAX_FOLDERS, DEFAULT_HOSTED_LIMITS.maxFolders),
      },
    },
  };
}

/** Returns only the non-secret deployment settings safe to send to the client. */
export function publicDeploymentConfig(config: DeploymentConfig): PublicDeploymentConfig {
  return {
    mode: config.mode,
    hostedDomain: config.mode === "hosted" ? config.hostedDomain : null,
    registrationEnabled: config.mode === "hosted" ? config.registrationEnabled : false,
  };
}

function parseHostHeader(raw: string): { hostname: string; port: string | null } | null {
  const value = raw.trim().toLowerCase();
  if (!value) return null;
  try {
    const url = new URL(`http://${value}`);
    if (url.username || url.password) return null;
    if (url.pathname !== "/" || url.search || url.hash) return null;
    return {
      hostname: url.hostname.replace(/\.$/, ""),
      port: url.port || null,
    };
  } catch {
    return null;
  }
}

function hostMatches(
  expected: ParsedHostedDomain,
  hostname: string,
  port: string | null,
  protocol: "http:" | "https:",
): boolean {
  if (hostname.toLowerCase().replace(/\.$/, "") !== expected.hostname) return false;
  if (!expected.port) return true;
  const effectivePort = port || (protocol === "https:" ? "443" : "80");
  return effectivePort === expected.port;
}

/**
 * Host check enforced by the Worker before routing. Self-hosted deployments
 * accept any host; hosted deployments accept only the configured domain (and
 * require a matching Host header when one is supplied).
 */
export function isHostAllowed(
  config: DeploymentConfig,
  url: URL,
  hostHeader?: string | null,
): boolean {
  if (config.mode === "self-hosted") return true;
  if (!config.hostedDomain) return false;

  const expected = parseHostedDomain(config.hostedDomain);
  if (!expected) return false;

  const protocol = url.protocol === "https:" ? "https:" : "http:";
  if (!hostMatches(expected, url.hostname, url.port || null, protocol)) return false;

  if (hostHeader !== undefined && hostHeader !== null && hostHeader.trim() !== "") {
    const parsedHeader = parseHostHeader(hostHeader);
    if (!parsedHeader) return false;
    if (!hostMatches(expected, parsedHeader.hostname, parsedHeader.port, protocol)) return false;
  }

  return true;
}

/** True when local email/password auth, invites and password changes may run. */
export function localAuthAllowed(env: DeploymentEnv): boolean {
  const result = resolveDeploymentConfig(env);
  return result.ok && result.config.mode === "self-hosted";
}
