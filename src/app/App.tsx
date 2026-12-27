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

import { useEffect, useLayoutEffect, useRef } from "react";
import { Navigate, useLocation, useNavigate } from "react-router-dom";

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

  // First boot only: render the splash while config, hosted Clerk, and the
  // first session probe are in flight. Public visitor routes stay mounted so
  // share links and the hosted landing page remain usable even when workspace
  // auth is not ready.
  const bootedRef = useRef(false);
  if (sessionReady && !me.isPending) bootedRef.current = true;
  const hostedRoot = config.data?.mode === "hosted" && location.pathname === "/";
  const splash = !hostedRoot && !visitor && (!sessionReady || (me.isPending && !bootedRef.current));

  // The Worker can deliver a server-rendered landing page alongside the SPA
  // boot scripts. Keep it visible until React's own landing is ready to paint,
  // so config and session waits never show a splash or blank frame.
  const ssrLandingRef = useRef<HTMLElement | null>(
    typeof document === "undefined" ? null : document.getElementById("ssr-landing"),
  );
  useLayoutEffect(() => {
    if (!splash && ssrLandingRef.current) {
      ssrLandingRef.current.remove();
      ssrLandingRef.current = null;
    }
  }, [splash]);
  if (splash) return ssrLandingRef.current ? null : <NotableSplash />;

  if (
    config.data?.mode === "hosted" &&
    me.data?.onboardingComplete === false &&
    (hostedRoot || !visitor) &&
    location.pathname !== "/onboarding" &&
    location.pathname !== "/login" &&
    !location.pathname.startsWith("/login/")
  ) {
    const next = safeInternalPath(location.pathname + location.search, "hosted");
    return <Navigate to={`/onboarding?next=${encodeURIComponent(next)}`} replace />;
  }

  return <AppRoutes />;
}
