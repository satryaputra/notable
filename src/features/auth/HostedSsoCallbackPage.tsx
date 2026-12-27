import { AuthenticateWithRedirectCallback } from "@clerk/react";
import { Navigate, useSearchParams } from "react-router-dom";
import { usePublicConfig } from "@/data/config";
import { AuthShell } from "@/features/auth/AuthShell";
import { safeInternalPath } from "@/lib/hosted-navigation";

export function HostedSsoCallbackPage() {
  const config = usePublicConfig();
  const [params] = useSearchParams();
  const next = safeInternalPath(params.get("next"), "hosted");

  if (config.isPending) {
    return (
      <AuthShell title="Finishing sign-in" description="Loading sign-in options…">
        <p className="text-sm text-muted-foreground">Loading configuration…</p>
      </AuthShell>
    );
  }

  if (config.data?.mode !== "hosted" || !config.data.clerkPublishableKey) {
    return <Navigate to="/login" replace />;
  }

  const allowSignUp = config.data.registrationEnabled === true;
  const afterSignUp = allowSignUp ? `/onboarding?next=${encodeURIComponent(next)}` : "/login";

  return (
    <AuthShell title="Finishing sign-in" description="Returning from GitHub…">
      <AuthenticateWithRedirectCallback
        signInFallbackRedirectUrl={next}
        signInForceRedirectUrl={next}
        signUpFallbackRedirectUrl={afterSignUp}
        signUpForceRedirectUrl={afterSignUp}
        transferable={allowSignUp}
      />
    </AuthShell>
  );
}
