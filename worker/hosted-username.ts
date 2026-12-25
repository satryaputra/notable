// Hosted public username rules. Names are permanent profile addresses,
// never authorization keys. GitHub login is only a suggestion.

export const HOSTED_USERNAME_MIN = 1;
export const HOSTED_USERNAME_MAX = 39;

const USERNAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// First-path application routes plus the protected names named in the
// hosted user flows. A claimed username must not collide with these.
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

export type HostedUsernameValidation =
  | { ok: true; username: string }
  | { ok: false; reason: "invalid" | "reserved"; message: string };

export function normalizeHostedUsername(raw: string): string {
  return raw.trim().toLowerCase();
}

export function validateHostedUsername(raw: string): HostedUsernameValidation {
  const username = normalizeHostedUsername(raw);
  if (
    username.length < HOSTED_USERNAME_MIN ||
    username.length > HOSTED_USERNAME_MAX ||
    !USERNAME_PATTERN.test(username)
  ) {
    return {
      ok: false,
      reason: "invalid",
      message: "Use 1–39 letters, numbers, or single hyphens.",
    };
  }
  if (HOSTED_RESERVED_USERNAMES.has(username)) {
    return { ok: false, reason: "reserved", message: "That username is reserved." };
  }
  return { ok: true, username };
}

export function suggestedHostedUsername(githubLogin: string | null | undefined): string | null {
  if (!githubLogin) return null;
  const parsed = validateHostedUsername(githubLogin);
  return parsed.ok ? parsed.username : normalizeHostedUsername(githubLogin) || null;
}
