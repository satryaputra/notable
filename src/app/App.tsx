// Auth-aware shell.
//
// `App` owns exactly two concerns:
//   1) Probe the session (`useMe`) and render a boot splash until it
//      resolves the first time.
//   2) When the session resolves anonymous on a protected route, kick
//      the user to /login with a `next=` redirect so they land back
//      where they were after signing in.
//
// Route definitions and individual pages live in `./routes`.

import { useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";

import { NotableSplash } from "@/components/NotableLogo";
import { useAuthSessionReady, useMe } from "@/data/auth";
import { usePublicConfig } from "@/data/config";
import {
  type DeploymentMode,
  isPublicVisitorPath,
  safeInternalPath,
} from "@/lib/hosted-navigation";
import { AppRoutes } from "./routes";

const PUBLIC_PATHS = ["/login", "/onboarding", "/account-recovery"] as const;
const PUBLIC_PREFIXES = ["/share/", "/invite/", "/login/"] as const;

function isPublicPath(pathname: string, mode: DeploymentMode | undefined): boolean {
  if (PUBLIC_PATHS.includes(pathname as (typeof PUBLIC_PATHS)[number])) return true;
  if (PUBLIC_PREFIXES.some((p) => pathname.startsWith(p))) return true;
  return isPublicVisitorPath(pathname, mode);
}

export default function App() {
  const sessionReady = useAuthSessionReady();
  const me = useMe();
  const config = usePublicConfig();
  const navigate = useNavigate();
  const location = useLocation();
  const visitor = isPublicVisitorPath(location.pathname, config.data?.mode);

  // Anonymous = the probe answered 401 (`data === null`) or failed
  // outright (network / 5xx). Wait until config and hosted Clerk can
  // attach a session token so a premature 401 is not treated as signed out.
  const anonymous = sessionReady && (me.data === null || (me.isError && !me.data));

  // When we know we're anonymous and we're on a protected page, redirect.
  useEffect(() => {
    if (!sessionReady || !anonymous) return;
    if (isPublicPath(location.pathname, config.data?.mode)) return;
    const next = safeInternalPath(location.pathname + location.search, config.data?.mode);
    navigate(`/login?next=${encodeURIComponent(next)}`, {
      replace: true,
    });
  }, [anonymous, config.data?.mode, location.pathname, location.search, navigate, sessionReady]);

  useEffect(() => {
    if (!sessionReady || config.data?.mode !== "hosted" || !me.data) return;
    if (me.data.onboardingComplete !== false) return;
    // OAuth may finish at the public landing page before a member claims a username.
    // Keep explicit public profile and share links accessible during onboarding.
    if (location.pathname === "/onboarding" || (visitor && location.pathname !== "/")) return;
    if (location.pathname === "/login" || location.pathname.startsWith("/login/")) return;
    const next = safeInternalPath(location.pathname + location.search, "hosted");
    navigate(`/onboarding?next=${encodeURIComponent(next)}`, { replace: true });
  }, [
    config.data?.mode,
    location.pathname,
    location.search,
    me.data,
    navigate,
    sessionReady,
    visitor,
  ]);

  // First boot only: render the splash while config, hosted Clerk, and the
  // first session probe are in flight. Public visitor routes stay mounted so
  // share links remain usable even when workspace auth is not ready.
  const bootedRef = useRef(false);
  if (sessionReady && !me.isPending) bootedRef.current = true;
  if (!visitor && (!sessionReady || (me.isPending && !bootedRef.current))) {
    return <NotableSplash />;
  }

  return <AppRoutes />;
}
