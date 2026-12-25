import { AuthenticateWithRedirectCallback } from "@clerk/react";
import { useSearchParams } from "react-router-dom";
import { AuthShell } from "@/features/auth/AuthShell";
import { safeInternalPath } from "@/lib/hosted-navigation";

export function HostedSsoCallbackPage() {
  const [params] = useSearchParams();
  const next = safeInternalPath(params.get("next"), "hosted");
  return (
    <AuthShell title="Finishing sign-in" description="Returning from GitHub…">
      <AuthenticateWithRedirectCallback
        signInFallbackRedirectUrl={next}
        signInForceRedirectUrl={next}
        signUpFallbackRedirectUrl="/login"
        signUpForceRedirectUrl="/login"
        transferable={false}
      />
    </AuthShell>
  );
}
