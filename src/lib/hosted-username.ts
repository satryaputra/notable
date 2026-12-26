// Client-side hosted username rules. The Worker rechecks every claim.

export const HOSTED_USERNAME_MIN = 1;
export const HOSTED_USERNAME_MAX = 39;

const USERNAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const HOSTED_RESERVED_USERNAMES = new Set([
  "account",
  "admin",
  "api",
  "assets",
  "dashboard",
  "drawio",
  "f",
  "favicon",
  "files",
  "folders",
  "inbox",
  "invite",
  "login",
  "notable",
  "onboarding",
  "projects",
  "public-sites",
  "recent",
  "recents",
  "s",
  "satryaputra",
  "settings",
  "share",
  "shared",
  "shares",
  "sites",
  "starred",
  "tags",
  "trash",
  "users",
]);

function isAscii(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) > 127) return false;
  }
  return true;
}

export function normalizeHostedUsername(raw: string): string {
  const trimmed = raw.trim();
  // ASCII-only lowercasing: Unicode case-folding would turn U+212A into k.
  if (!isAscii(trimmed)) return trimmed;
  return trimmed.toLowerCase();
}

export function hostedUsernameIssue(raw: string): string | null {
  const trimmed = raw.trim();
  if (!isAscii(trimmed)) return "Use 1–39 letters, numbers, or single hyphens.";
  const username = trimmed.toLowerCase();
  if (
    username.length < HOSTED_USERNAME_MIN ||
    username.length > HOSTED_USERNAME_MAX ||
    !USERNAME_PATTERN.test(username)
  ) {
    return "Use 1–39 letters, numbers, or single hyphens.";
  }
  if (HOSTED_RESERVED_USERNAMES.has(username)) return "That username is reserved.";
  return null;
}
