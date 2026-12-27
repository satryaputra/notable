import { ClerkProvider, useAuth, useClerk } from "@clerk/react";
import { useQueryClient } from "@tanstack/react-query";
import {
  createContext,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { NotableSplash } from "@/components/NotableLogo";
import { usePublicConfig } from "@/data/config";
import { keys } from "@/lib/api/query-keys";
import { isPublicVisitorPath } from "@/lib/hosted-navigation";
import { hasSsrLanding } from "./ssrLanding";

const HostedSessionActions = createContext<{ signOut: () => Promise<void> }>({
  signOut: async () => undefined,
});

const HostedClerkReadyContext = createContext(true);

export function useHostedSignOut() {
  return useContext(HostedSessionActions);
}

export function useHostedClerkReady() {
  return useContext(HostedClerkReadyContext);
}

function ClerkAccountBoundary({ children }: { children: ReactNode }) {
  const { userId, isLoaded } = useAuth();
  const clerk = useClerk();
  const qc = useQueryClient();
  const location = useLocation();
  const previous = useRef<string | null | undefined>(undefined);
  const [, setIdentityEpoch] = useState(0);
  const identity = userId ?? null;
  const identityChanged =
    isLoaded && previous.current !== undefined && previous.current !== identity;
  const config = usePublicConfig();
  const visitor = isPublicVisitorPath(location.pathname, config.data?.mode ?? "hosted");
  const actions = useMemo(
    () => ({
      signOut: async () => {
        await clerk.signOut();
      },
    }),
    [clerk],
  );

  useLayoutEffect(() => {
    if (!isLoaded) return;
    if (previous.current === undefined) {
      previous.current = identity;
      void qc.invalidateQueries({ queryKey: keys.me });
      return;
    }
    if (previous.current !== identity) {
      previous.current = identity;
      const config = qc.getQueryData(["config"]);
      qc.clear();
      if (config) qc.setQueryData(["config"], config);
      qc.setQueryData(keys.me, identity ? undefined : null);
      setIdentityEpoch((epoch) => epoch + 1);
    }
  }, [identity, isLoaded, qc]);

  if ((!isLoaded && !visitor) || identityChanged) {
    // Never paint a second splash on top of the server-rendered landing.
    if (hasSsrLanding()) return null;
    return (
      <HostedClerkReadyContext.Provider value={isLoaded}>
        <HostedSessionActions.Provider value={actions}>
          <NotableSplash />
        </HostedSessionActions.Provider>
      </HostedClerkReadyContext.Provider>
    );
  }

  return (
    <HostedClerkReadyContext.Provider value={isLoaded}>
      <HostedSessionActions.Provider value={actions}>{children}</HostedSessionActions.Provider>
    </HostedClerkReadyContext.Provider>
  );
}

export function ClerkHostedProvider({
  publishableKey,
  children,
}: {
  publishableKey: string;
  children: ReactNode;
}) {
  const navigate = useNavigate();
  return (
    <ClerkProvider
      publishableKey={publishableKey}
      signInUrl="/login"
      signUpUrl="/login"
      afterSignOutUrl="/login"
      signInFallbackRedirectUrl="/dashboard"
      signUpFallbackRedirectUrl="/dashboard"
      routerPush={(to) => navigate(to)}
      routerReplace={(to) => navigate(to, { replace: true })}
    >
      <ClerkAccountBoundary>{children}</ClerkAccountBoundary>
    </ClerkProvider>
  );
}
