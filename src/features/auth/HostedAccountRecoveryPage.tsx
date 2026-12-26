import { useAuth } from "@clerk/react";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Navigate, useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { usePublicConfig } from "@/data/config";
import { AuthShell } from "@/features/auth/AuthShell";
import { auth } from "@/lib/api/client";
import { keys } from "@/lib/api/query-keys";
import { errorMessage } from "@/lib/errors";

export function HostedAccountRecoveryPage() {
  const config = usePublicConfig();
  if (config.isPending) return null;
  if (config.data?.mode !== "hosted") return <Navigate to="/" replace />;
  return <HostedAccountRecoveryContent />;
}

function HostedAccountRecoveryContent() {
  const { isLoaded, isSignedIn } = useAuth();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [recovered, setRecovered] = useState(false);

  async function recover() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await auth.recoverDeletion();
      if (result.suspended) {
        setRecovered(true);
        setMessage(
          "Deletion was canceled, but this account is still suspended. Contact the Owner.",
        );
        await queryClient.invalidateQueries({ queryKey: keys.me });
        return;
      }
      await queryClient.invalidateQueries({ queryKey: keys.me });
      navigate("/dashboard", { replace: true });
    } catch (reason) {
      setError(errorMessage(reason, "could not recover this account"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthShell
      title="Recover account"
      description="Sign in with the same verified GitHub identity used by this Notable account."
    >
      <div className="flex flex-col gap-4">
        {message ? (
          <p role="status" className="text-sm text-muted-foreground">
            {message}
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        {isSignedIn ? (
          <Button
            type="button"
            disabled={!isLoaded || busy || recovered}
            onClick={() => void recover()}
          >
            {busy ? "Recovering…" : recovered ? "Deletion canceled" : "Recover account"}
          </Button>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">
              You can recover a pending deletion for 30 days. Recovery is unavailable after
              permanent cleanup starts.
            </p>
            <Button
              type="button"
              disabled={!isLoaded}
              onClick={() => navigate("/login?next=%2Faccount-recovery")}
            >
              Sign in with GitHub
            </Button>
          </>
        )}
      </div>
    </AuthShell>
  );
}
