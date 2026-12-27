// Deployment mode and hosted configuration contract.
//
// Notable runs in one of two explicit modes:
//   * `self-hosted` (the default only when DEPLOYMENT_MODE is absent) -
//     local email/password auth, invites, admin bootstrap and the full
//     workspace. No hosted domain or hosted secrets are required.
//   * `hosted` - the official hosted deployment. The Worker only accepts
//     requests for its configured HOSTED_DOMAIN and local password/invite
//     authentication is closed (Clerk-backed member auth is layered on top
//     of this contract in later work).
//
// DEPLOYMENT_MODE is never trimmed or lowercased: an explicit blank or
// non-canonical value is invalid. Invalid configuration fails closed: an
// unknown mode or a hosted deployment without a valid HOSTED_DOMAIN never
// falls back to self-hosted behavior.
//
// Exact versioned PR preview hosts get additional isolation requirements:
// Clerk test keys only, robots exclusion, and no destructive scheduled
// cleanup. Production and self-hosted modes never enter those guards.

import {
  isPreviewDomainAliasHostname,
  isPreviewDomainHostname,
  type PreviewTarget,
  previewClerkKeysValid,
  previewTargetFromHost,
} from "./preview";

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
  CLERK_PUBLISHABLE_KEY?: string;
  CLERK_SECRET_KEY?: string;
  CLERK_ISSUER?: string;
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
  /** Full canonical origin for hosted mode; `null` in self-hosted mode. */
  hostedOrigin: string | null;
  /** Parsed hosted target reused by host/origin checks; `null` in self-hosted mode. */
  hostedTarget: ParsedHostedDomain | null;
  /** Exact versioned PR preview target; `null` for production and self-hosted. */
  preview: PreviewTarget | null;
  registrationEnabled: boolean;
  ownerGithubId: string | null;
  limits: DeploymentLimits;
}

export type DeploymentConfigError =
  | "invalid_mode"
  | "missing_hosted_domain"
  | "invalid_hosted_domain"
  | "invalid_preview_host"
  | "preview_requires_test_clerk_keys";

export type DeploymentResolution =
  | { ok: true; config: DeploymentConfig }
  | { ok: false; mode: DeploymentMode | null; reason: DeploymentConfigError; message: string };

export interface PublicDeploymentConfig {
  mode: DeploymentMode;
  hostedDomain: string | null;
  registrationEnabled: boolean;
}

export interface ParsedHostedDomain {
  protocol: "http:" | "https:";
  hostname: string;
  /** Explicit non-default port, or `null` when the scheme default is used. */
  port: string | null;
  /** Resolved port including the scheme default ("443" / "80"). */
  effectivePort: string;
  /** Canonical `scheme://hostname[:port]` origin. */
  origin: string;
  /** Canonical `hostname[:port]` for the public config. */
  canonical: string;
}

const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function defaultPort(protocol: "http:" | "https:"): string {
  return protocol === "https:" ? "443" : "80";
}

function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/, "");
}

function isValidHostname(hostname: string): boolean {
  if (!hostname) return false;
  // Bracketed IPv6 literals are valid hostnames for local loopback only.
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    return /^\[[0-9a-f:.]+\]$/i.test(hostname);
  }
  return hostname.split(".").every((label) => HOST_LABEL.test(label));
}

/**
 * Parses and validates a hosted domain setting.
 *
 * Accepts a bare hostname (`notable.satryaputra.com`, which defaults to
 * HTTPS), `host:port`, or an explicit http(s) origin. `http` is only valid
 * for a loopback host so local development can use an explicit port or a
 * local Vite proxy origin. Rejects credentials, paths, queries, fragments,
 * wildcards and port 0.
 */
export function parseHostedDomain(raw: string | undefined): ParsedHostedDomain | null {
  const value = raw?.trim();
  if (!value || /\s/.test(value)) return null;

  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
  let url: URL;
  try {
    url = new URL(hasScheme ? value : `https://${value}`);
  } catch {
    return null;
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (url.pathname !== "/" && url.pathname !== "") return null;
  if (url.search || url.hash) return null;

  const hostname = normalizeHostname(url.hostname);
  if (!isValidHostname(hostname)) return null;
  // Trailing-dot aliases and explicit ports are never valid for preview hosts.
  if (
    isPreviewDomainAliasHostname(url.hostname) &&
    (url.hostname.toLowerCase().endsWith(".") || url.port !== "")
  ) {
    return null;
  }

  if (url.protocol === "http:" && !LOOPBACK_HOSTS.has(hostname)) return null;

  // URL already drops default ports (http:80 / https:443).
  const port = url.port || null;
  if (port === "0") return null;
  const protocol = url.protocol;

  return {
    protocol,
    hostname,
    port,
    effectivePort: port ?? defaultPort(protocol),
    origin: `${protocol}//${hostname}${port ? `:${port}` : ""}`,
    canonical: port ? `${hostname}:${port}` : hostname,
  };
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function parseRegistrationEnabled(raw: string | undefined): boolean {
  // Only the exact canonical value opens registration.
  return raw === "true";
}

export function resolveDeploymentConfig(env: DeploymentEnv): DeploymentResolution {
  const rawMode = env.DEPLOYMENT_MODE;

  if (rawMode === undefined || rawMode === "self-hosted") {
    return {
      ok: true,
      config: {
        mode: "self-hosted",
        hostedDomain: null,
        hostedOrigin: null,
        hostedTarget: null,
        preview: null,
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
      message: `Unsupported DEPLOYMENT_MODE "${rawMode}"`,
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
      message:
        "HOSTED_DOMAIN must be a hostname or http(s) origin without a path (http is only allowed for localhost)",
    };
  }

  // Any host under the preview domain must be an exact versioned PR host with
  // dedicated Clerk test keys. Anything else fails closed rather than sharing
  // production or Development Clerk credentials with a preview deployment.
  let preview: PreviewTarget | null = null;
  if (isPreviewDomainHostname(parsedDomain.hostname)) {
    preview = previewTargetFromHost(parsedDomain.hostname);
    if (!preview) {
      return {
        ok: false,
        mode: "hosted",
        reason: "invalid_preview_host",
        message:
          "HOSTED_DOMAIN must be an exact https://pr-<positive integer>.notable-preview.satryaputra.com host",
      };
    }
    if (!previewClerkKeysValid(env)) {
      return {
        ok: false,
        mode: "hosted",
        reason: "preview_requires_test_clerk_keys",
        message: "Preview deployments require pk_test_, sk_test_ and a non-production Clerk issuer",
      };
    }
  }

  const ownerGithubId = env.OWNER_GITHUB_ID?.trim() || null;

  return {
    ok: true,
    config: {
      mode: "hosted",
      hostedDomain: parsedDomain.canonical,
      hostedOrigin: parsedDomain.origin,
      hostedTarget: parsedDomain,
      preview,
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
  const match = /^(\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::(\d{1,5}))?$/i.exec(value);
  if (!match) return null;
  const hostname = normalizeHostname(match[1]);
  if (!isValidHostname(hostname)) return null;
  if (match[1].toLowerCase().endsWith(".") && isPreviewDomainHostname(hostname)) return null;
  const port = match[2] ?? null;
  if (port !== null) {
    const n = Number(port);
    if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
  }
  return { hostname, port };
}

function matchesTarget(
  expected: ParsedHostedDomain,
  hostname: string,
  port: string | null,
): boolean {
  if (hostname.toLowerCase().endsWith(".") && isPreviewDomainHostname(hostname.slice(0, -1))) {
    return false;
  }
  if (normalizeHostname(hostname) !== expected.hostname) return false;
  return (port ?? defaultPort(expected.protocol)) === expected.effectivePort;
}

/**
 * Host check enforced by the Worker before routing. Self-hosted deployments
 * accept any host; hosted deployments require the exact configured scheme,
 * hostname, port and Host header.
 */
export function isHostAllowed(
  config: DeploymentConfig,
  url: URL,
  hostHeader?: string | null,
): boolean {
  if (config.mode === "self-hosted") {
    // A preview domain request must never fall through to self-hosted password
    // auth, even when DEPLOYMENT_MODE was omitted or set to "self-hosted".
    if (isPreviewDomainAliasHostname(url.hostname)) return false;
    const headerHost = hostHeader?.trim().replace(/:\d+$/, "") ?? "";
    if (headerHost && isPreviewDomainAliasHostname(headerHost)) return false;
    return true;
  }
  const expected = config.hostedTarget;
  if (!expected) return false;

  if (url.protocol !== expected.protocol) return false;
  if (!matchesTarget(expected, url.hostname, url.port || null)) return false;

  const header = hostHeader?.trim();
  if (!header) return false;
  const parsedHeader = parseHostHeader(header);
  if (!parsedHeader) return false;
  if (!matchesTarget(expected, parsedHeader.hostname, parsedHeader.port)) return false;

  return true;
}

/**
 * Validates a browser Origin header against the configured hosted origin.
 * Hosted API requests may omit Origin (same-origin GETs, server clients,
 * curl) but a supplied Origin must match exactly.
 */
export function isOriginAllowed(
  config: DeploymentConfig,
  originHeader: string | null | undefined,
): boolean {
  if (config.mode === "self-hosted") {
    const value = originHeader?.trim();
    if (value) {
      try {
        if (isPreviewDomainAliasHostname(new URL(value).hostname)) return false;
      } catch {
        // A malformed origin is never a preview domain; self-hosted stays open.
      }
    }
    return true;
  }
  if (originHeader === null || originHeader === undefined || originHeader.trim() === "") {
    return true;
  }
  const expected = config.hostedTarget;
  if (!expected) return false;
  const value = originHeader.trim();
  if (value === "null") return false;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  if (url.pathname !== "/" || url.search || url.hash) return false;
  // Reject non-canonical spellings such as a trailing slash or explicit default port.
  const canonical = `${url.protocol}//${url.host}`;
  if (value.toLowerCase() !== canonical.toLowerCase()) return false;
  if (url.protocol !== expected.protocol) return false;
  return matchesTarget(expected, url.hostname, url.port || null);
}

/** True when local email/password auth, invites and password changes may run. */
export function localAuthAllowed(env: DeploymentEnv): boolean {
  const result = resolveDeploymentConfig(env);
  return result.ok && result.config.mode === "self-hosted";
}
