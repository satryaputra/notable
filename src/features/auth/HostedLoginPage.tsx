import { useAuth, useClerk } from "@clerk/react";
import { useSignIn } from "@clerk/react/legacy";
import { Loading03Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { useMe } from "@/data/auth";
import { usePublicConfig } from "@/data/config";
import { AuthShell } from "@/features/auth/AuthShell";
import { ApiError } from "@/lib/api/client";
import { errorMessage } from "@/lib/errors";
import { safeInternalPath } from "@/lib/hosted-navigation";

export function HostedLoginPage() {
  const { isLoaded, isSignedIn } = useAuth();
  const { isLoaded: signInLoaded, signIn } = useSignIn();
  const clerk = useClerk();
  const me = useMe();
  const config = usePublicConfig();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const next = safeInternalPath(params.get("next"), "hosted");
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
        redirectUrl: `/login?next=${encodeURIComponent(next)}`,
      });
    } catch (error) {
      setErr(errorMessage(error, "could not switch accounts"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthShell
      title="Sign in"
      description="Continue with GitHub to open your Notable workspace."
      footer={
        <p>
          {config.data?.registrationEnabled
            ? "New GitHub accounts can join and choose a username."
            : "Registration is closed. Connected accounts can still sign in."}
        </p>
      }
    >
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
        <Link
          to="/account-recovery"
          className="text-center text-sm text-primary underline underline-offset-4"
        >
          Recover an account pending deletion
        </Link>
      </div>
    </AuthShell>
  );
}
