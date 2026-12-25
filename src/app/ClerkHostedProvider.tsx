import { ClerkProvider, useAuth, useClerk } from "@clerk/react";
import { useQueryClient } from "@tanstack/react-query";
import { createContext, type ReactNode, useContext, useEffect, useMemo, useRef } from "react";
import { useNavigate } from "react-router-dom";
import { keys } from "@/lib/api/query-keys";

const HostedSessionActions = createContext<{ signOut: () => Promise<void> }>({
  signOut: async () => undefined,
});

export function useHostedSignOut() {
  return useContext(HostedSessionActions);
}

function ClerkAccountBoundary({ children }: { children: ReactNode }) {
  const { userId, isLoaded } = useAuth();
  const clerk = useClerk();
  const qc = useQueryClient();
  const previous = useRef<string | null | undefined>(undefined);
  const actions = useMemo(
    () => ({
      signOut: async () => {
        await clerk.signOut();
      },
    }),
    [clerk],
  );

  useEffect(() => {
    if (!isLoaded) return;
    if (previous.current === undefined) {
      previous.current = userId ?? null;
      return;
    }
    if (previous.current !== (userId ?? null)) {
      previous.current = userId ?? null;
      const config = qc.getQueryData(["config"]);
      qc.clear();
      if (config) qc.setQueryData(["config"], config);
      qc.setQueryData(keys.me, userId ? undefined : null);
    }
  }, [isLoaded, qc, userId]);

  return <HostedSessionActions.Provider value={actions}>{children}</HostedSessionActions.Provider>;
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
      signUpFallbackRedirectUrl="/login"
      routerPush={(to) => navigate(to)}
      routerReplace={(to) => navigate(to, { replace: true })}
    >
      <ClerkAccountBoundary>{children}</ClerkAccountBoundary>
    </ClerkProvider>
  );
}
