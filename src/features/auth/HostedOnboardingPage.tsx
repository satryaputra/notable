import { Loading03Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useMemo, useState } from "react";
import { Navigate, useNavigate, useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useMe } from "@/data/auth";
import { usePublicConfig } from "@/data/config";
import { AuthShell } from "@/features/auth/AuthShell";
import { ApiError, usernames } from "@/lib/api/client";
import { keys } from "@/lib/api/query-keys";
import { errorMessage } from "@/lib/errors";
import { safeInternalPath } from "@/lib/hosted-navigation";
import { hostedUsernameIssue, normalizeHostedUsername } from "@/lib/hosted-username";

export function HostedOnboardingPage() {
  const config = usePublicConfig();
  const me = useMe();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [params] = useSearchParams();
  const next = safeInternalPath(params.get("next"), "hosted");
  const [username, setUsername] = useState("");
  const [availability, setAvailability] = useState<string | null>(null);
  const [available, setAvailable] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [seeded, setSeeded] = useState(false);

  useEffect(() => {
    if (seeded || !me.data) return;
    setUsername((current) => current || me.data?.suggestedUsername || me.data?.githubLogin || "");
    setSeeded(true);
  }, [me.data, seeded]);

  const normalized = normalizeHostedUsername(username);
  const previewHost = config.data?.hostedDomain || "notable.satryaputra.com";
  const localIssue = useMemo(() => (username ? hostedUsernameIssue(username) : null), [username]);

  useEffect(() => {
    if (!username) {
      setAvailability(null);
      setAvailable(false);
      return;
    }
    if (localIssue) {
      setAvailability(localIssue);
      setAvailable(false);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void usernames
        .availability(normalized)
        .then((result) => {
          if (cancelled) return;
          if (result.available) {
            setAvailability("This username is available.");
            setAvailable(true);
            return;
          }
          setAvailable(false);
          if (result.reason === "taken") setAvailability("That username is taken.");
          else if (result.reason === "retired") setAvailability("That username is retired.");
          else if (result.reason === "reserved") setAvailability("That username is reserved.");
          else setAvailability("Use 1–39 letters, numbers, or single hyphens.");
        })
        .catch((error: unknown) => {
          if (cancelled) return;
          setAvailable(false);
          setAvailability(errorMessage(error, "Could not check that username."));
        });
    }, 200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [localIssue, normalized, username]);

  if (config.data?.mode === "self-hosted") return <Navigate to="/" replace />;
  if (me.data === null) return <Navigate to="/login" replace />;
  if (me.data?.onboardingComplete) return <Navigate to={next} replace />;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setErr(null);
    try {
      await usernames.claim(username);
      await qc.invalidateQueries({ queryKey: keys.me });
      navigate(next, { replace: true });
    } catch (error) {
      const message =
        error instanceof ApiError
          ? error.message
          : errorMessage(error, "Could not save that username.");
      setErr(message);
    } finally {
      setBusy(false);
    }
  }

  const avatar = me.data?.avatarUrl;
  const fallback = (me.data?.suggestedUsername || me.data?.firstName || "?")
    .slice(0, 1)
    .toUpperCase();

  return (
    <AuthShell
      title="Choose your username"
      description="This becomes your permanent public address on Notable."
    >
      <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-5">
        <div className="flex items-center gap-3">
          {avatar ? (
            <img src={avatar} alt="GitHub avatar" className="size-10 rounded-full object-cover" />
          ) : (
            <span className="flex size-10 items-center justify-center rounded-full bg-secondary text-sm font-medium">
              {fallback}
            </span>
          )}
          <p className="text-sm text-muted-foreground">Signed in with GitHub</p>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="username">Username</Label>
          <Input
            id="username"
            name="username"
            className="h-11"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={username}
            onChange={(event) => {
              setUsername(event.target.value);
              if (err) setErr(null);
            }}
            aria-invalid={Boolean(err || localIssue)}
          />
          <p className="text-sm text-muted-foreground">{`${previewHost}/${normalized || "username"}`}</p>
          {availability ? (
            <p className={available ? "text-sm text-muted-foreground" : "text-sm text-destructive"}>
              {availability}
            </p>
          ) : null}
        </div>
        <p className="text-sm text-muted-foreground">
          Usernames are permanent. You cannot change this address later.
        </p>
        {err ? (
          <p role="alert" className="text-sm text-destructive">
            {err}
          </p>
        ) : null}
        <Button
          type="submit"
          size="lg"
          className="h-11 w-full rounded-lg text-[15px]"
          disabled={busy}
        >
          {busy ? (
            <HugeiconsIcon icon={Loading03Icon} strokeWidth={2} className="animate-spin" />
          ) : null}
          Continue to dashboard
        </Button>
      </form>
    </AuthShell>
  );
}
