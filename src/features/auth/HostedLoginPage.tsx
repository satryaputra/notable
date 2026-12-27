import { SignUp, useAuth, useClerk, useSignIn as useCoreSignIn } from "@clerk/react";
import { useSignIn as useLegacySignIn } from "@clerk/react/legacy";
import { Loading03Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { GitHubLogo } from "@/components/icons/GitHubLogo";
import { Button } from "@/components/ui/button";
import { useMe } from "@/data/auth";
import { usePublicConfig } from "@/data/config";
import { AuthShell } from "@/features/auth/AuthShell";
import { ApiError } from "@/lib/api/client";
import { errorMessage } from "@/lib/errors";
import { safeInternalPath } from "@/lib/hosted-navigation";

function isSignUpRecoveryHash(hash: string): boolean {
  const route = hash.replace(/^#/, "").split("?")[0]?.replace(/\/+$/, "") ?? "";
  if (!route.startsWith("/")) return false;
  return (
    route === "/protect-check" ||
    route === "/continue" ||
    route.startsWith("/continue/") ||
    route === "/verify-email-address" ||
    route === "/verify-phone-number" ||
    route === "/enterprise-connections"
  );
}

export function HostedLoginPage() {
  const { isLoaded, isSignedIn } = useAuth();
  const { isLoaded: legacySignInLoaded, signIn: legacySignIn } = useLegacySignIn();
  const { signIn: coreSignIn } = useCoreSignIn();
  const clerk = useClerk();
  const me = useMe();
  const config = usePublicConfig();
  const navigate = useNavigate();
  const location = useLocation();
  const [params] = useSearchParams();
  const next = safeInternalPath(params.get("next"), "hosted");
  const loginWithNext = `/login?next=${encodeURIComponent(next)}`;
  const allowSignUp = config.data?.registrationEnabled === true;
  const afterSignUp = `/onboarding?next=${encodeURIComponent(next)}`;
  const signOutFailed = params.get("signOutFailed") === "1";
  const canceled = params.get("canceled") === "1" || params.get("error") === "access_denied";
  const [err, setErr] = useState<string | null>(
    signOutFailed
      ? "Your session may still be active. Try signing out again."
      : canceled
        ? "GitHub sign-in was canceled. You can try again."
        : null,
  );
  const [busy, setBusy] = useState(false);
  const recoveryRoute = isSignUpRecoveryHash(location.hash);
  const signInReady = allowSignUp
    ? Boolean(coreSignIn?.sso)
    : Boolean(legacySignInLoaded && legacySignIn);
  const [recoveringSignUp, setRecoveringSignUp] = useState(false);

  useEffect(() => {
    if (!allowSignUp) {
      setRecoveringSignUp(false);
      return;
    }
    if (recoveryRoute) {
      setRecoveringSignUp(true);
      return;
    }
    if (!location.hash) setRecoveringSignUp(false);
  }, [allowSignUp, location.hash, recoveryRoute]);

  useEffect(() => {
    if (!isLoaded || !isSignedIn || signOutFailed) return;
    if (me.data) {
      if (me.data.onboardingComplete === false) {
        navigate(`/onboarding?next=${encodeURIComponent(next)}`, { replace: true });
        return;
      }
      navigate(next, { replace: true });
      return;
    }
    if (me.data === null && !me.isPending) {
      setErr(
        (current) => current ?? "This GitHub account is not connected to a Notable workspace yet.",
      );
    }
    if (me.isError) {
      const status = me.error instanceof ApiError ? me.error.status : 0;
      setErr(
        (current) =>
          current ??
          (status === 403
            ? "Registration is closed. This GitHub account is not connected to a workspace."
            : "Could not open this workspace. Sign in again or use a different GitHub account."),
      );
    }
  }, [
    isLoaded,
    isSignedIn,
    me.data,
    me.error,
    me.isError,
    me.isPending,
    navigate,
    next,
    signOutFailed,
  ]);

  async function startGithub() {
    if (busy) return;
    if (allowSignUp) {
      if (!coreSignIn?.sso) return;
      setBusy(true);
      setErr(null);
      try {
        const { error } = await coreSignIn.sso({
          strategy: "oauth_github",
          redirectCallbackUrl: `/login/sso-callback?next=${encodeURIComponent(next)}`,
          redirectUrl: afterSignUp,
        });
        if (error) {
          setErr(errorMessage(error, "could not start GitHub sign-in"));
          setBusy(false);
        }
      } catch (error) {
        setErr(errorMessage(error, "could not start GitHub sign-in"));
        setBusy(false);
      }
      return;
    }
    if (!legacySignInLoaded || !legacySignIn) return;
    setBusy(true);
    setErr(null);
    try {
      await legacySignIn.authenticateWithRedirect({
        strategy: "oauth_github",
        redirectUrl: `/login/sso-callback?next=${encodeURIComponent(next)}`,
        redirectUrlComplete: next,
      });
    } catch (error) {
      setErr(errorMessage(error, "could not start GitHub sign-in"));
      setBusy(false);
    }
  }

  async function switchAccount() {
    setBusy(true);
    try {
      await clerk.signOut({
        redirectUrl: loginWithNext,
      });
    } catch (error) {
      setErr(errorMessage(error, "could not switch accounts"));
    } finally {
      setBusy(false);
    }
  }

  if (allowSignUp && location.hash && (recoveryRoute || recoveringSignUp)) {
    return (
      <AuthShell
        title="Verify your sign-up"
        description="Complete the security check to finish creating your Notable account."
      >
        <SignUp
          routing="hash"
          forceRedirectUrl={afterSignUp}
          fallbackRedirectUrl={afterSignUp}
          signInForceRedirectUrl={next}
          signInFallbackRedirectUrl={next}
          signInUrl={loginWithNext}
        />
      </AuthShell>
    );
  }

  return (
    <AuthShell title="Sign in" description="Continue with GitHub to open your Notable workspace.">
      <div className="flex flex-col gap-4">
        {err ? (
          <p role="alert" className="text-sm text-destructive">
            {err}
          </p>
        ) : null}
        <Button
          type="button"
          size="lg"
          className="h-11 w-full rounded-lg text-[15px]"
          disabled={!isLoaded || !signInReady || busy}
          onClick={() => void startGithub()}
        >
          {busy ? (
            <HugeiconsIcon icon={Loading03Icon} strokeWidth={2} className="animate-spin" />
          ) : null}
          <GitHubLogo className="size-[18px]" />
          {busy ? "Continuing…" : "Continue with GitHub"}
        </Button>
        {isSignedIn ? (
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => void switchAccount()}
          >
            {signOutFailed ? "Retry sign out" : "Use a different GitHub account"}
          </Button>
        ) : null}
      </div>
    </AuthShell>
  );
}
