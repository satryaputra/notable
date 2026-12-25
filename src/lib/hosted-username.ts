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

export function normalizeHostedUsername(raw: string): string {
  return raw.trim().toLowerCase();
}

export function hostedUsernameIssue(raw: string): string | null {
  const username = normalizeHostedUsername(raw);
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
