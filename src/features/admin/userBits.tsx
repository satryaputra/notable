// Shared bits for the Users tab and its details panel.

import type { AdminUser } from "@/lib/api/client";
import { userInitials } from "@/lib/user";

export const SELF_REASON = "You can't change your own role or status, or delete yourself.";

export function Avatar({ user, size = 24 }: { user: AdminUser; size?: number }) {
  const label = user.username ?? user.githubLogin ?? user.email;
  if (user.avatarUrl) {
    return (
      <img
        src={user.avatarUrl}
        alt={`GitHub avatar for ${label}`}
        width={size}
        height={size}
        className="shrink-0 rounded-full object-cover"
      />
    );
  }
  return (
    <span
      aria-hidden
      style={{ width: size, height: size, fontSize: size * 0.4 }}
      className="grid shrink-0 place-items-center rounded-full bg-accent font-semibold text-accent-foreground"
    >
      {userInitials(user)}
    </span>
  );
}
