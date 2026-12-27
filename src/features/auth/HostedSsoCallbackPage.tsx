import { AuthenticateWithRedirectCallback, HandleSSOCallback, useSignUp } from "@clerk/react";
import { useRef } from "react";
import { Navigate, useNavigate, useSearchParams } from "react-router-dom";
import { usePublicConfig } from "@/data/config";
import { AuthShell } from "@/features/auth/AuthShell";
import { safeInternalPath } from "@/lib/hosted-navigation";

type SignUpRecoveryState = {
  readonly id?: string;
  readonly status?: string;
  readonly protectCheck?: unknown;
  readonly verifications?: {
    readonly externalAccount?: {
      readonly status?: string | null;
      readonly error?: unknown;
    };
  };
};

type SignUpRecoveryErrors = {
  readonly global?: readonly unknown[] | null;
};

function isExternalDestination(destination: string): boolean {
  return /^https?:\/\//i.test(destination);
}

function pendingSignUpRecoveryRoute(
  signUp: SignUpRecoveryState | null | undefined,
  errors: SignUpRecoveryErrors | null | undefined,
): string | null {
  if (!signUp) return null;
  if (errors?.global?.length) return null;
  const externalAccount = signUp.verifications?.externalAccount;
  if (externalAccount?.error || externalAccount?.status === "failed") return null;
  if (signUp.protectCheck) return "#/protect-check";
  if (signUp.id && signUp.status === "missing_requirements") return "#/continue";
  return null;
}

function OpenRegistrationSsoCallback({ next }: { next: string }) {
  const navigate = useNavigate();
  const { signUp, errors } = useSignUp();
  const signUpRef = useRef(signUp);
  const errorsRef = useRef(errors);
  signUpRef.current = signUp;
  errorsRef.current = errors;
  const onboardingWithNext = `/onboarding?next=${encodeURIComponent(next)}`;
  const loginWithNext = `/login?next=${encodeURIComponent(next)}`;

  return (
    <AuthShell title="Finishing sign-in" description="Returning from GitHub…">
      <HandleSSOCallback
        navigateToApp={({ decorateUrl }) => {
          const destination = decorateUrl(onboardingWithNext);
          if (isExternalDestination(destination)) {
            window.location.assign(destination);
            return;
          }
          navigate(destination, { replace: true });
        }}
        navigateToSignIn={() => navigate(loginWithNext, { replace: true })}
        navigateToSignUp={() => {
          const recoveryRoute = pendingSignUpRecoveryRoute(signUpRef.current, errorsRef.current);
          navigate(`${loginWithNext}${recoveryRoute ?? ""}`, { replace: true });
        }}
      />
    </AuthShell>
  );
}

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

  if (config.data.registrationEnabled === true) {
    return <OpenRegistrationSsoCallback next={next} />;
  }

  const loginWithNext = `/login?next=${encodeURIComponent(next)}`;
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
