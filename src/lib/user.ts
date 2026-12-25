// Display helpers for User / AdminUser objects.
//
// Replaces inline copies of the same logic in Topbar.tsx and
// ExplorerHeader.tsx (and Admin.tsx).

import type { User } from "@/lib/api/client";

type Identity = Pick<User, "firstName" | "lastName" | "email"> & {
  username?: string | null;
};

/**
 * Best display name for a user: the permanent Notable username when
 * claimed, otherwise the full name, otherwise email. Never returns an
 * empty string.
 */
export function userDisplayName(u: Identity): string {
  const username = u.username?.trim();
  if (username) return username;
  const full = [u.firstName, u.lastName].filter(Boolean).join(" ");
  return full || u.email;
}

/**
 * 1-2 character avatar initials. Prefers a claimed username, then the
 * name, and falls back to the first email character (uppercased).
 */
export function userInitials(u: Identity): string {
  const username = u.username?.trim();
  if (username) return username.slice(0, 2).toUpperCase();
  const fi = u.firstName?.[0];
  const li = u.lastName?.[0];
  const both = (fi ?? "") + (li ?? "");
  if (both) return both.toUpperCase();
  return (u.email[0] ?? "?").toUpperCase();
}
