// Preview deployment identity for hosted PR builds.
//
// Only an exact `https://pr-<positive integer>.notable-preview.satryaputra.com`
// origin combined with an explicit 40-hex `VITE_PREVIEW_SHA` identifies a
// preview build. Production and local origins never carry preview chrome, and
// an invalid or missing SHA fails closed (no preview identity at all).

export const PREVIEW_DOMAIN = "notable-preview.satryaputra.com";

const PREVIEW_HOST = /^pr-([1-9]\d*)\.notable-preview\.satryaputra\.com$/;
const SHA_HEX = /^[0-9a-f]{40}$/i;
const EXISTING_PR_TITLE = /^\[PR #\d+\]\s*/;

export interface PreviewIdentity {
  prNumber: number;
  /** Lowercased 40-character commit SHA. */
  sha: string;
  /** First seven hex characters, matching git's short SHA. */
  shortSha: string;
  pullRequestUrl: string;
  titlePrefix: string;
  badgeText: string;
}

export function resolvePreviewIdentity(
  origin: string,
  rawSha: string | undefined,
): PreviewIdentity | null {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.port !== "" || url.origin !== origin) return null;
  const match = PREVIEW_HOST.exec(url.hostname);
  if (!match) return null;
  const sha = rawSha ?? "";
  if (!SHA_HEX.test(sha)) return null;

  const lowerSha = sha.toLowerCase();
  const prNumber = Number(match[1]);
  if (!Number.isSafeInteger(prNumber)) return null;
  return {
    prNumber,
    sha: lowerSha,
    shortSha: lowerSha.slice(0, 7),
    pullRequestUrl: `https://github.com/satryaputra/notable/pull/${prNumber}`,
    titlePrefix: `[PR #${prNumber}] `,
    badgeText: `Preview · PR #${prNumber} · ${lowerSha.slice(0, 7)}`,
  };
}

/** Idempotent: replaces any stale `[PR #N]` tag instead of stacking prefixes. */
export function prefixPreviewTitle(title: string, identity: PreviewIdentity): string {
  const base = title.trim().replace(EXISTING_PR_TITLE, "") || "Notable";
  return `${identity.titlePrefix}${base}`;
}
