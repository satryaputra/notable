// Sidebar footer account control: avatar + name, menu with theme toggle
// and sign out.

import {
  ArrowDown01Icon,
  Copy01Icon,
  LinkSquare02Icon,
  Logout03Icon,
  Moon02Icon,
  Settings02Icon,
  Sun03Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { useHostedSignOut } from "@/app/ClerkHostedProvider";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useLogout, useMe } from "@/data/auth";
import { usePublicConfig } from "@/data/config";
import type { User } from "@/lib/api/client";
import { useTheme } from "@/lib/theme";
import { userDisplayName } from "@/lib/user";

export function SidebarUserMenu({ user, onNavigate }: { user: User; onNavigate?: () => void }) {
  const navigate = useNavigate();
  const logout = useLogout();
  const hostedSignOut = useHostedSignOut();
  const { resolved, toggle } = useTheme();
  const name = userDisplayName(user);
  const me = useMe();
  const config = usePublicConfig();
  const username = me.data?.username ?? null;
  const profilePath = username ? `/${username}` : null;
  const hostedProfile = config.data?.mode === "hosted" && Boolean(profilePath);

  async function signOut() {
    let clerkSignOutFailed = false;
    let serverLogoutFailed = false;
    try {
      await hostedSignOut.signOut();
    } catch {
      clerkSignOutFailed = true;
    }
    try {
      await logout.mutateAsync();
    } catch {
      serverLogoutFailed = true;
    }
    if (clerkSignOutFailed || serverLogoutFailed) {
      toast.error("Sign-out failed. Your session may still be active. Please try again.");
    } else {
      toast.success("Signed out.");
    }
    navigate(clerkSignOutFailed ? "/login?signOutFailed=1" : "/login", { replace: true });
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={`Account menu for ${name}`}
        className="flex h-11 min-w-0 flex-1 items-center gap-2.5 rounded-lg px-1.5 text-left outline-none transition-colors hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring/40 aria-expanded:bg-sidebar-accent"
      >
        <AccountAvatar user={user} />
        <span className="min-w-0 truncate text-sm font-medium text-foreground">{name}</span>
        <HugeiconsIcon
          icon={ArrowDown01Icon}
          className="ml-auto size-4 shrink-0 text-muted-foreground"
          strokeWidth={1.8}
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" sideOffset={6} className="min-w-56">
        <DropdownMenuLabel>
          <div className="flex flex-col gap-0.5">
            <span className="truncate text-sm font-medium text-foreground">{name}</span>
            {user.username ? null : (
              <span className="truncate text-[0.6875rem] text-muted-foreground">{user.email}</span>
            )}
          </div>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        {hostedProfile && profilePath ? (
          <>
            <DropdownMenuItem
              onClick={() => {
                onNavigate?.();
                window.open(profilePath, "_blank", "noopener,noreferrer");
              }}
            >
              <HugeiconsIcon icon={LinkSquare02Icon} strokeWidth={2} />
              View public profile
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => {
                onNavigate?.();
                void navigator.clipboard.writeText(`${window.location.origin}${profilePath}`);
              }}
            >
              <HugeiconsIcon icon={Copy01Icon} strokeWidth={2} />
              Copy profile link
            </DropdownMenuItem>
          </>
        ) : null}
        <DropdownMenuItem
          onClick={() => {
            onNavigate?.();
            navigate("/settings");
          }}
        >
          <HugeiconsIcon icon={Settings02Icon} strokeWidth={2} />
          Settings
        </DropdownMenuItem>
        <DropdownMenuItem onClick={toggle}>
          <HugeiconsIcon icon={resolved === "dark" ? Sun03Icon : Moon02Icon} strokeWidth={2} />
          {resolved === "dark" ? "Switch to light theme" : "Switch to dark theme"}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onClick={() => void signOut()}>
          <HugeiconsIcon icon={Logout03Icon} strokeWidth={2} />
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function AccountAvatar({ user }: { user: User }) {
  if (user.avatarUrl) {
    return (
      <img
        src={user.avatarUrl}
        alt="GitHub avatar"
        className="size-7 shrink-0 rounded-full object-cover"
      />
    );
  }
  const id = user.id;
  const colours = ["#7850c4", "#b188eb", "#dabafa", "#ffdaac"];
  const paths = colours.map(() => "");
  for (let i = 0; i < 256; i++) {
    const x = i % 16;
    const y = Math.floor(i / 16);
    const shade = Math.floor(
      (x - y + 16) / 7 + ((i * 37 + id.charCodeAt(i % id.length)) % 13) / 12 - 0.7,
    );
    paths[Math.max(0, Math.min(3, shade))] += `M${x} ${y}h1v1h-1z`;
  }
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      shapeRendering="crispEdges"
      className="size-7 shrink-0 rounded-full"
    >
      {colours.map((color, i) => (
        <path key={color} fill={color} d={paths[i]} />
      ))}
    </svg>
  );
}
