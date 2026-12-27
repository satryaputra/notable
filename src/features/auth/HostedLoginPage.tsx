import { SignUp, useAuth, useClerk } from "@clerk/react";
import { useSignIn } from "@clerk/react/legacy";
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

function isProtectCheckHash(hash: string): boolean {
  const route = hash.replace(/^#/, "").split("?")[0]?.replace(/\/+$/, "");
  return route === "/protect-check";
}

export function HostedLoginPage() {
  const { isLoaded, isSignedIn } = useAuth();
  const { isLoaded: signInLoaded, signIn } = useSignIn();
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
  const protectCheckRoute = isProtectCheckHash(location.hash);
  const [recoveringSignUp, setRecoveringSignUp] = useState(false);

  useEffect(() => {
    if (!allowSignUp) {
      setRecoveringSignUp(false);
      return;
    }
    if (protectCheckRoute) {
      setRecoveringSignUp(true);
      return;
    }
    if (!location.hash) setRecoveringSignUp(false);
  }, [allowSignUp, location.hash, protectCheckRoute]);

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
    if (!signInLoaded || !signIn || busy) return;
    setBusy(true);
    setErr(null);
    try {
      await signIn.authenticateWithRedirect({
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

  if (allowSignUp && location.hash && (protectCheckRoute || recoveringSignUp)) {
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
          disabled={!isLoaded || busy}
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
