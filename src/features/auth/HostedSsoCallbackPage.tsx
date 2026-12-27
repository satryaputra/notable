import { AuthenticateWithRedirectCallback, HandleSSOCallback } from "@clerk/react";
import { Navigate, useNavigate, useSearchParams } from "react-router-dom";
import { usePublicConfig } from "@/data/config";
import { AuthShell } from "@/features/auth/AuthShell";
import { safeInternalPath } from "@/lib/hosted-navigation";

function isExternalDestination(destination: string): boolean {
  return /^https?:\/\//i.test(destination);
}

export function HostedSsoCallbackPage() {
  const config = usePublicConfig();
  const navigate = useNavigate();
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
  const loginWithNext = `/login?next=${encodeURIComponent(next)}`;

  if (allowSignUp) {
    return (
      <AuthShell title="Finishing sign-in" description="Returning from GitHub…">
        <HandleSSOCallback
          navigateToApp={({ decorateUrl }) => {
            const destination = decorateUrl(next);
            if (isExternalDestination(destination)) {
              window.location.assign(destination);
              return;
            }
            navigate(destination, { replace: true });
          }}
          navigateToSignIn={() => navigate(loginWithNext, { replace: true })}
          navigateToSignUp={() => navigate(loginWithNext, { replace: true })}
        />
      </AuthShell>
    );
  }

  return (
    <AuthShell title="Finishing sign-in" description="Returning from GitHub…">
      <AuthenticateWithRedirectCallback
        signInFallbackRedirectUrl={next}
        signInForceRedirectUrl={next}
        signInUrl={loginWithNext}
        signUpFallbackRedirectUrl="/login"
        signUpForceRedirectUrl="/login"
        transferable={false}
      />
    </AuthShell>
  );
}
